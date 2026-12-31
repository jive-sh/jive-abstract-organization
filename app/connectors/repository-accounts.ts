import {
  defineTable,
  internalMutationGeneric,
  makeFunctionReference,
  mutationGeneric,
  type DataModelFromSchemaDefinition,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type GenericDatabaseWriter,
  type GenericDataModel,
  type MutationBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Result, Schema } from "effect";
import { pipelineIdentitiesOf, type PipelineJob } from "../ci-gate/claims";
import { sourceRepositoryOf } from "../dependencies/source-repository";
import type { sessionSyncTables } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings, type teamTables } from "../teams/index";
import { callerOfCall } from "./caller";
import { findComponentFunction, type ComponentFunction } from "./component-function";
import { AttachedConnections } from "./connection-answers";
import type { InstalledConnector, InventoryReader } from "./inventory";

const repository = v.object({ id: v.string(), name: v.string() });
const connectorAccount = v.object({ mount: v.string(), repositoryId: v.string(), connection: v.string() });
export const repositoryAccountTables = {
  automationRepositories: defineTable(repository).index("by_repository_id", ["id"]),
  repositoryConnectorAccounts: defineTable(connectorAccount)
    .index("by_repository_and_mount", ["repositoryId", "mount"])
    .index("by_mount_and_connection", ["mount", "connection"]),
};

export type AccountModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof repositoryAccountTables & typeof teamTables & typeof sessionSyncTables, true>>;
const mutation: MutationBuilder<AccountModel, "public"> = mutationGeneric;
const internalMutation: MutationBuilder<AccountModel, "internal"> = internalMutationGeneric;

export type Repository = Infer<typeof repository>;
type Reader = InventoryReader & { readonly db: Pick<GenericDatabaseReader<AccountModel>, "query"> };
type Writer = InventoryReader & { readonly db: Pick<GenericDatabaseWriter<AccountModel>, "query" | "insert" | "patch"> };
type Action = Pick<GenericActionCtx<GenericDataModel>, "runMutation">;

/** The component's id of the account a repository uses, or null while it uses none that is connected. */
const accountInUse = v.union(v.string(), v.null());

const encodeAccount = Schema.encodeSync(Schema.Struct({ connectionId: Schema.OptionFromNullOr(Schema.String) }));

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/** The organization's own repository, which its deploy named. */
const findSource = (): Option.Option<Repository> =>
  Option.map(Result.getSuccess(sourceRepositoryOf(process.env)), ({ immutableId, id }) => ({ id: immutableId, name: id }));
const findRepository = async (ctx: Reader, id: string) =>
  Option.fromNullOr(
    await ctx.db
      .query("automationRepositories")
      .withIndex("by_repository_id", (q) => q.eq("id", id))
      .unique(),
  );
/** The account of `mount` a repository was given, connected or not. */
const findPin = async (ctx: Reader, mount: string, repositoryId: string) =>
  Option.fromNullOr(
    await ctx.db
      .query("repositoryConnectorAccounts")
      .withIndex("by_repository_and_mount", (q) => q.eq("repositoryId", repositoryId).eq("mount", mount))
      .unique(),
  );
/** Gives a repository its first account of a connector. One it already has stays, connected or not. */
const pinFirst = async (ctx: Writer, account: Infer<typeof connectorAccount>): Promise<void> => {
  if (Option.isNone(await findPin(ctx, account.mount, account.repositoryId))) await ctx.db.insert("repositoryConnectorAccounts", account);
};
const remember = async (ctx: Writer, { id, name }: Repository): Promise<void> => {
  const maybeKnown = await findRepository(ctx, id);
  if (Option.isNone(maybeKnown)) await ctx.db.insert("automationRepositories", { id, name });
  else if (maybeKnown.value.name !== name) await ctx.db.patch(maybeKnown.value._id, { name });
};
/** The deploying repository comes first. Observing a job supplies a name, never an account assignment. */
const repositories = async (ctx: Reader): Promise<ReadonlyArray<Repository>> => {
  const known = (await ctx.db.query("automationRepositories").withIndex("by_creation_time").take(512)).map(({ id, name }) => ({ id, name }));
  return Option.match(findSource(), { onNone: () => known, onSome: (own) => [own, ...known.filter(({ id }) => id !== own.id)] });
};

/** The account a repository with no saved choice uses: the organization's sole account of a connector, or none while it has several. */
export const findSoleAccount = (accounts: ReadonlyArray<string>): Option.Option<string> => (accounts.length === 1 ? Array.head(accounts) : Option.none());

/**
 * A saved account stays assigned until an owner changes it, even if it disconnects.
 * An unassigned repository can use a connector's sole account without saving a choice.
 */
export const repositoryAccountFunctions = (
  input: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
    /** The file of `src/convex` that exports `ensure`, `observe` and `reconcile`. */
    readonly module: string;
    /** The connectors for which owners can assign repositories to different accounts. */
    readonly additionalAccountMounts: ReadonlyArray<string>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) => {
  const { organization, components, module, additionalAccountMounts } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);
  const isManagedMount = (mount: string): boolean => additionalAccountMounts.includes(mount);

  const findConnectionFunction = <Type extends "query" | "mutation">(mount: string, name: string): Option.Option<ComponentFunction<Type>> =>
    input.installed.some((connector) => connector.mount === mount)
      ? findComponentFunction<Type>(components, { mount, module: "connection", name })
      : Option.none();
  const findAttachedQuery = (mount: string) => findConnectionFunction<"query">(mount, "forOrganization");
  /** The organization's accounts of a connector, by the component's ids: none of one it doesn't install. */
  const attached = (ctx: Reader, mount: string): Promise<ReadonlyArray<string>> =>
    Option.match(findAttachedQuery(mount), {
      onNone: () => Promise.resolve([]),
      onSome: async (query) => Schema.decodeUnknownSync(AttachedConnections)(await ctx.runQuery(query, { organization })).map(({ connection }) => connection),
    });

  /** A disconnected pin must never fall through to another account on a multi-account connector. */
  const findAccountInUse = async (ctx: Writer, mount: string, repo: Repository): Promise<Option.Option<string>> => {
    if (Option.isNone(findAttachedQuery(mount))) return Option.none();
    await remember(ctx, repo);
    const connections = await attached(ctx, mount);
    if (!isManagedMount(mount)) return findSoleAccount(connections);
    const maybePin = Option.map(await findPin(ctx, mount, repo.id), ({ connection }) => connection);
    if (Option.isNone(maybePin)) return findSoleAccount(connections);
    return Option.filter(maybePin, (connection) => connections.includes(connection));
  };

  const ensureRef = makeFunctionReference<"mutation", Repository & { mount: string }, Infer<typeof accountInUse>>(`${module}:ensure`);
  const observeRef = makeFunctionReference<"mutation", Repository, unknown>(`${module}:observe`);
  const reconcileRef = makeFunctionReference<"mutation", { mount: string; activate: boolean }, unknown>(`${module}:reconcile`);

  return {
    /** Gives each repository on a moved connection the connection it moved to, while the old connector is still installed. */
    movePins: async (ctx: Writer, move: { readonly from: string; readonly to: string }): Promise<void> => {
      const [oldMount = "", oldConnection = ""] = move.from.split(":");
      const [mount = "", connection = ""] = move.to.split(":");
      if ([oldMount, oldConnection, mount, connection].includes("")) throw new Error("A repository account move needs two mounted connection IDs.");
      const pins = await ctx.db
        .query("repositoryConnectorAccounts")
        .withIndex("by_mount_and_connection", (q) => q.eq("mount", oldMount).eq("connection", oldConnection))
        .take(512);
      for (const { repositoryId } of pins) {
        const maybePin = await findPin(ctx, mount, repositoryId);
        if (Option.exists(maybePin, (pin) => pin.connection !== connection))
          throw new Error(`Repository ${repositoryId} has a different account saved for ${mount}.`);
        await pinFirst(ctx, { mount, repositoryId, connection });
      }
    },
    /** The account a job's repository uses, for `findAccount`. */
    ensure: internalMutation({
      args: { ...repository.fields, mount: v.string() },
      returns: accountInUse,
      handler: async (ctx, { mount, ...repo }) => {
        const maybeAccount = await findAccountInUse(ctx, mount, repo);
        return Option.isNone(maybeAccount) ? answerNull() : maybeAccount.value;
      },
    }),
    /** Remember the repository for binding labels and future owner assignments. */
    observe: internalMutation({
      args: repository.fields,
      returns: v.null(),
      handler: async (ctx, repo) => {
        await remember(ctx, repo);
        return answerNull();
      },
    }),
    /** Keep the deploying repository on its original account when the connector takes a second. */
    reconcile: internalMutation({
      args: { mount: v.string(), activate: v.boolean() },
      returns: v.null(),
      handler: async (ctx, { mount, activate }) => {
        if (!isManagedMount(mount)) return answerNull();
        const maybeOnly = findSoleAccount(await attached(ctx, mount));
        if (Option.isNone(maybeOnly)) return answerNull();
        const maybeSource = findSource();
        if (Option.isSome(maybeSource)) await pinFirst(ctx, { mount, repositoryId: maybeSource.value.id, connection: maybeOnly.value });
        const maybeActivate = activate ? findConnectionFunction<"mutation">(mount, "activateAdditionalAccounts") : Option.none();
        if (Option.isSome(maybeActivate)) await ctx.runMutation(maybeActivate.value, { organization });
        return answerNull();
      },
    }),
    /** An owner gives a known repository another account of a connector, one the organization has connected. */
    reassign: mutation({
      args: {
        mount: v.string(),
        repositoryId: v.string(),
        connectionId: v.string(),
        sessionToken: v.string(),
      },
      returns: v.boolean(),
      handler: async (ctx, args) => {
        const { mount, repositoryId, connectionId } = args;
        const who = await callerOfCall(ctx, {
          organization,
          pipelineIdentities,
          credential: { sessionToken: args.sessionToken },
        });
        if (who.status !== "allowed" || who.caller.kind !== "person") return false;
        const canManage = await authorizePersonCapability(ctx, {
          organization,
          person: who.caller,
          teams,
          capability: "connectors:manage",
          ownerOnlyFallback: true,
        });
        if (!canManage || !isManagedMount(mount)) return false;
        const isKnown = Option.exists(findSource(), ({ id }) => id === repositoryId) || Option.isSome(await findRepository(ctx, repositoryId));
        if (!isKnown) return false;
        const maybeConnection = Array.findFirst(await attached(ctx, mount), (connection) => `${mount}:${connection}` === connectionId);
        if (Option.isNone(maybeConnection)) return false;
        const connection = maybeConnection.value;
        const maybePin = await findPin(ctx, mount, repositoryId);
        if (Option.isNone(maybePin)) await ctx.db.insert("repositoryConnectorAccounts", { repositoryId, mount, connection });
        else if (maybePin.value.connection !== connection) await ctx.db.patch(maybePin.value._id, { connection });
        return true;
      },
    }),
    supportsMultipleAccounts: isManagedMount,
    knownRepositories: repositories,
    /** Only managed connectors offer a repository picker. A null account means the owner can make a first choice. */
    list: async (ctx: Reader, mount: string, maybeKnown: Option.Option<ReadonlyArray<Repository>> = Option.none()) => {
      if (!isManagedMount(mount)) return [];
      const choices = Option.isSome(maybeKnown) ? maybeKnown.value : await repositories(ctx);
      return Promise.all(
        choices.map(async (repo) => ({
          ...repo,
          ...encodeAccount({ connectionId: Option.map(await findPin(ctx, mount, repo.id), ({ connection }) => `${mount}:${connection}`) }),
        })),
      );
    },
    /** The component's id of the account a repository uses, for a server action. */
    findAccount: async (ctx: Action, mount: string, repo: Repository): Promise<Option.Option<string>> =>
      Option.fromNullOr(await ctx.runMutation(ensureRef, { mount, ...repo })),
    observeJob: (ctx: Action, { repository: { id, owner, name } }: Pick<PipelineJob, "repository">) =>
      ctx.runMutation(observeRef, { id, name: `${owner}/${name}` }),
    reconcileSignIn: (ctx: Action, mount: string, activate: boolean) => ctx.runMutation(reconcileRef, { mount, activate }),
  };
};

/** What the connectors' and the dependencies' functions ask of it. */
export type RepositoryAccounts = Pick<
  ReturnType<typeof repositoryAccountFunctions>,
  "supportsMultipleAccounts" | "knownRepositories" | "list" | "findAccount" | "observeJob" | "reconcileSignIn" | "movePins"
>;
