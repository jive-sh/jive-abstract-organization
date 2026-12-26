import type { GenericActionCtx } from "convex/server";
import { Array, Option, Schema } from "effect";
import { componentFunction, findComponentFunction } from "../connectors/component-function";
import type { RepositoryAccounts } from "../connectors/repository-accounts";
import type { LockDispatch } from "./lock-preparation";
import type { SourceRepository } from "./source-repository";
import type { DependencyModel } from "./tables";
import { withoutReplacedWriters, type ReplacingConnector, type RepositoryWriter } from "./writers";

/**
 * The holder whose grants the organization's server uses to commit to its own repository. It gets them at the moment an
 * owner adds a package, and only on that repository: read (for its archive) and write-source, both pinned to the
 * repository's GitHub id.
 */
export const DEPENDENCIES_HOLDER = "organization-server:dependencies";

export interface GitHostInput {
  readonly organization: string;
  /**
   * The organization's list of installed connectors, the one `installConnectors` mounts. The git host connectors among
   * them are found by the provider they declare, and a connector that replaces another (`movesFrom`) is used instead of
   * it when both can write to the repository.
   */
  readonly connectors: ReadonlyArray<ReplacingConnector>;
  readonly components: Readonly<Record<string, object>>;
  /** Which account each repository keeps to. With none, any connection of a git host may be the one that writes. */
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
  /** Whether an account has to show that it can write to the repository before it is used. Asked only with `maybeRepositoryAccounts`. */
  readonly checkWriteAccess: boolean;
}
export type DependencyContext = GenericActionCtx<DependencyModel>;

const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const Conflict = Schema.Struct({ status: Schema.Literal("conflict") });
const Missing = Schema.Struct({ status: Schema.Literal("missing") });
const Types = Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String }));
const Connections = Schema.Array(Schema.Struct({ connection: Schema.String }));
const Link = Schema.Union([Schema.Struct({ status: Schema.Literal("issued"), url: Schema.String }), Missing, Refused]);
const Dispatched = Schema.Union([Schema.Struct({ status: Schema.Literal("dispatched"), runId: Schema.String }), Conflict, Missing, Refused]);
const Written = Schema.Union([Schema.Struct({ status: Schema.Literal("committed"), commit: Schema.String }), Conflict, Missing, Refused]);
const isWritable = Schema.is(Schema.Struct({ writable: Schema.Literal(true) }));

/** What one of the organization's git host connections does with the organization's own repository, as this server. */
export interface SourceAccess {
  /** Where the archive of a commit or branch is downloaded. The pin holds the answer to the repository's own ids. */
  archiveLink(ctx: DependencyContext, input: { readonly ref: string; readonly isPinned: boolean }): Promise<typeof Link.Type>;
  /** Starts the organization's pipeline to prepare a lockfile, or none where the connector can't. */
  findDispatch(ctx: DependencyContext, dispatch: LockDispatch): Promise<Option.Option<typeof Dispatched.Type>>;
  commit(
    ctx: DependencyContext,
    input: { readonly expectedHead: string; readonly title: string; readonly files: ReadonlyArray<{ readonly path: string; readonly contents: string }> },
  ): Promise<typeof Written.Type>;
}

/**
 * The organization's own git host connectors: jive-connector-github's connection functions, which every connector has,
 * and the repository operations of `jive-resource-provider-git-host`. The git host's token never leaves its connector:
 * this server holds only a grant on its own repository.
 */
export const gitHosts = ({ organization, connectors, components, maybeRepositoryAccounts, checkWriteAccess }: GitHostInput) => {
  const allow = (mount: string) => componentFunction<"mutation">(components, { mount, module: "connection", name: "allow" });
  const pinOf = ({ immutableId, ownerImmutableId }: SourceRepository) => ({ repositoryImmutableId: immutableId, ownerImmutableId });

  /** Every connection of every installed connector that provides git-host repositories. */
  const connectionsOf = async (ctx: DependencyContext): Promise<ReadonlyArray<RepositoryWriter>> => {
    const found: Array<RepositoryWriter> = [];
    for (const { mount } of connectors) {
      const maybeFunctions = Option.all({
        types: findComponentFunction<"query">(components, { mount, module: "connection", name: "types" }),
        forOrganization: findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }),
      });
      if (Option.isNone(maybeFunctions)) continue;
      const { types, forOrganization } = maybeFunctions.value;
      const provided = Schema.decodeUnknownSync(Types)(await ctx.runQuery(types, {}));
      if (!provided.some(({ provider, type }) => provider === "git-host" && type === "repository")) continue;
      found.push(
        ...Schema.decodeUnknownSync(Connections)(await ctx.runQuery(forOrganization, { organization })).map(({ connection }) => ({ mount, connection })),
      );
    }
    return found;
  };

  /** Whether an account can write to the repository, asked under a grant that is made for the question and taken back after it. */
  const canWrite = async (ctx: DependencyContext, { mount, connection }: RepositoryWriter, repository: SourceRepository): Promise<boolean> => {
    const maybeProbe = findComponentFunction<"action">(components, { mount, module: "repositories", name: "sourceWriteAccess" });
    if (Option.isNone(maybeProbe)) return false;
    const holder = `${DEPENDENCIES_HOLDER}:access:${crypto.randomUUID()}`;
    const { id, immutableId } = repository;
    try {
      await ctx.runMutation(allow(mount), {
        connection,
        organization,
        holder,
        grants: [{ resourceType: "repository", instance: id, permission: "read", immutableId }],
      });
      return isWritable(await ctx.runAction(maybeProbe.value, { connection, caller: { organization, holder }, id, ...pinOf(repository) }));
    } catch {
      return false;
    } finally {
      await ctx.runMutation(allow(mount), { connection, organization, holder, grants: [] }).catch(() => {});
    }
  };

  return {
    /** The connections that may commit to the repository. More than one leaves it to a person to choose. */
    writersOf: async (ctx: DependencyContext, repository: SourceRepository): Promise<ReadonlyArray<RepositoryWriter>> => {
      const connections = await connectionsOf(ctx);
      if (Option.isNone(maybeRepositoryAccounts)) return withoutReplacedWriters({ writers: connections, connectors });
      const accounts = maybeRepositoryAccounts.value;
      const writers = await Promise.all(
        Array.dedupe(connections.map(({ mount }) => mount)).map(async (mount) => {
          const maybeWriter = Option.map(await accounts.findAccount(ctx, mount, { id: repository.immutableId, name: repository.id }), (connection) => ({
            mount,
            connection,
          }));
          return Option.isSome(maybeWriter) && (!checkWriteAccess || (await canWrite(ctx, maybeWriter.value, repository))) ? [maybeWriter.value] : [];
        }),
      );
      return withoutReplacedWriters({ writers: writers.flat(), connectors });
    },
    /** Gives this server its two grants on the repository, through the connection that commits. */
    grantCommit: async (ctx: DependencyContext, { mount, connection }: RepositoryWriter, { id, immutableId }: SourceRepository): Promise<void> => {
      const pin = { instance: id, resourceType: "repository", immutableId };
      await ctx.runMutation(allow(mount), {
        connection,
        organization,
        holder: DEPENDENCIES_HOLDER,
        grants: [
          { ...pin, permission: "read" },
          { ...pin, permission: "write-source" },
        ],
      });
    },
    accessThrough: ({ mount, connection }: RepositoryWriter, repository: SourceRepository): SourceAccess => {
      const { id, branch } = repository;
      const common = { connection, caller: { holder: DEPENDENCIES_HOLDER, organization }, id };
      const operation = (name: string) => componentFunction<"action">(components, { mount, module: "repositories", name });
      return {
        archiveLink: async (ctx, { ref, isPinned }) =>
          Schema.decodeUnknownSync(Link)(await ctx.runAction(operation("archiveLink"), { ...common, ref, ...(isPinned ? { pin: pinOf(repository) } : {}) })),
        findDispatch: async (ctx, dispatch) => {
          const maybeAction = findComponentFunction<"action">(components, { mount, module: "repositories", name: "dispatchLockPreparation" });
          if (Option.isNone(maybeAction)) return Option.none();
          return Option.some(
            Schema.decodeUnknownSync(Dispatched)(await ctx.runAction(maybeAction.value, { ...dispatch, ...common, branch, ...pinOf(repository) })),
          );
        },
        commit: async (ctx, { expectedHead, title, files }) =>
          Schema.decodeUnknownSync(Written)(
            await ctx.runAction(operation("commitSource"), { ...common, ...pinOf(repository), branch, expectedHead, title, files: [...files] }),
          ),
      };
    },
  };
};
