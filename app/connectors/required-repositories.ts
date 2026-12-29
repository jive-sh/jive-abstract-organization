import { actionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Array, Option, Predicate, Result, Schema } from "effect";
import { DEFAULT_BRANCH_REF, pipelineIdentitiesOf } from "../ci-gate/claims";
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings } from "../teams/index";
import { callerOfCall } from "./caller";
import { componentFunction, findComponentFunction } from "./component-function";
import { ProvidedTypes, Refused } from "./connection-answers";
import { ConnectorInventory, type InstalledConnector } from "./inventory";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

type Context = GenericActionCtx<GenericDataModel>;
type ChoiceInput = { readonly resource: string; readonly connection: string; readonly maybeSessionToken: Option.Option<string> };

const choiceArgs = { resource: v.string(), connection: v.string(), sessionToken: v.optional(v.string()) };
const refusal = v.object({ status: v.literal("refused"), reason: v.string() });
const repository = v.object({ id: v.string(), immutableId: v.string(), ownerImmutableId: v.string(), owner: v.string(), name: v.string() });

const refused = (reason: string) => ({ status: "refused" as const, reason });
type Refusal = ReturnType<typeof refused>;

const Accounts = Schema.Array(Schema.Struct({ connection: Schema.String, account: Schema.Struct({ id: Schema.String, name: Schema.String }) }));
/** A repository as a git host's `repositories` answer it. A host may leave out its owner's id, and whether the account administers it. */
const HostedRepository = Schema.Struct({
  id: Schema.String,
  organization: Schema.String,
  name: Schema.String,
  defaultBranch: Schema.String,
  ownerImmutableId: Schema.OptionFromOptionalKey(Schema.Unknown),
});
const ListedRepositories = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("listed"),
    resources: Schema.Array(Schema.Struct({ ...HostedRepository.fields, immutableId: Schema.OptionFromOptionalKey(Schema.String) })),
  }),
  Refused,
]);
const FoundRepository = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    resource: Schema.Struct({ ...HostedRepository.fields, immutableId: Schema.String, viewerCanAdminister: Schema.OptionFromOptionalKey(Schema.Unknown) }),
  }),
  Schema.Struct({ status: Schema.Literal("missing") }),
  Refused,
]);

interface AuthorizedConnection {
  readonly mount: string;
  readonly connection: string;
  readonly account: { readonly id: string; readonly name: string };
}

/** Reads repository choices and verifies an individual choice through the same organization connection. */
export const requiredRepositoryFunctions = (
  input: {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) => {
  const { organization, components } = input;
  const inventory = new ConnectorInventory(input);
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);

  /** The organization's account the choice is read through, for an owner alone. */
  const connectionOf = async (ctx: Context, args: ChoiceInput): Promise<Result.Result<AuthorizedConnection, Refusal>> => {
    const who = await callerOfCall(ctx, {
      organization,
      pipelineIdentities,
      maybeSessionToken: args.maybeSessionToken,
    });
    if (who.status !== "allowed" || who.caller.kind !== "person") {
      return Result.fail(refused("Only an owner of this organization may choose a repository."));
    }
    const canManage = await authorizePersonCapability(ctx, {
      organization,
      person: who.caller,
      teams,
      capability: "connectors:manage",
      ownerOnlyFallback: true,
    });
    if (!canManage) {
      return Result.fail(refused("Only an owner of this organization may choose a repository."));
    }
    const CANNOT_PROVIDE = refused("That connection cannot provide the required repository.");
    const maybeResource = Array.findFirst(
      ORGANIZATION_REQUIRED_RESOURCES,
      ({ name, provider, type }) => name === args.resource && provider === "git-host" && type === "repository",
    );
    const maybeAddress = inventory.findAddress(args.connection);
    if (Option.isNone(maybeResource) || Option.isNone(maybeAddress)) return Result.fail(CANNOT_PROVIDE);
    const {
      connector: { mount },
      componentConnection: connection,
    } = maybeAddress.value;
    const maybeTypes = findComponentFunction<"query">(components, { mount, module: "connection", name: "types" });
    if (Option.isNone(maybeTypes)) return Result.fail(refused("That connector is unavailable."));
    const types = Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(maybeTypes.value, {}));
    const { provider, type } = maybeResource.value;
    if (!types.some((one) => one.provider === provider && one.type === type)) return Result.fail(CANNOT_PROVIDE);
    const attached = Schema.decodeUnknownSync(Accounts)(
      await ctx.runQuery(componentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }), { organization }),
    );
    return Result.fromOption(
      Option.map(
        Array.findFirst(attached, (one) => one.connection === connection),
        ({ account }) => ({ mount, connection, account }),
      ),
      () => refused("That connection is not one of this organization's."),
    );
  };

  /** Reads as a holder made for this one read, which may read the account's repositories while it runs and nothing afterwards. */
  const withRead = async <A>(
    ctx: Context,
    { mount, connection }: AuthorizedConnection,
    read: (caller: { readonly organization: string; readonly holder: string }) => Promise<A>,
  ): Promise<A> => {
    const holder = `organization:required-repository:${crypto.randomUUID()}`;
    const allowOnly = (grants: ReadonlyArray<object>) =>
      ctx.runMutation(componentFunction<"mutation">(components, { mount, module: "connection", name: "allow" }), { organization, connection, holder, grants });
    await allowOnly([{ resourceType: "repository", instance: "*", permission: "read" }]);
    try {
      return await read({ organization, holder });
    } finally {
      await allowOnly([]);
    }
  };
  const repositories = (mount: string, name: "list" | "get") => componentFunction<"action">(components, { mount, module: "repositories", name });

  return {
    repositoryChoices: action({
      args: choiceArgs,
      returns: v.union(
        v.object({ status: v.literal("listed"), repositories: v.array(v.object({ id: v.string(), name: v.string(), defaultBranch: v.string() })) }),
        refusal,
      ),
      handler: async (ctx, args) => {
        const target = await connectionOf(ctx, {
          resource: args.resource,
          connection: args.connection,
          maybeSessionToken: Option.fromUndefinedOr(args.sessionToken),
        });
        if (Result.isFailure(target)) return target.failure;
        const { mount, account, connection } = target.success;
        return await withRead(ctx, target.success, async (caller) => {
          const answer = Schema.decodeUnknownSync(ListedRepositories)(
            await ctx.runAction(repositories(mount, "list"), {
              connection,
              caller,
              parent: { organization: account.name },
            }),
          );
          if (answer.status === "refused") return refused(answer.reason);
          const choices = answer.resources
            .filter(
              ({ ownerImmutableId, defaultBranch }) => Option.contains(ownerImmutableId, account.id) && `refs/heads/${defaultBranch}` === DEFAULT_BRANCH_REF,
            )
            .map(({ id, organization: owner, name, defaultBranch }) => ({ id, name: `${owner}/${name}`, defaultBranch }));
          return { status: "listed" as const, repositories: choices };
        });
      },
    }),
    verifyRepositoryChoice: action({
      args: { ...choiceArgs, instance: v.string() },
      returns: v.union(v.object({ status: v.literal("verified"), repository }), refusal),
      handler: async (ctx, args) => {
        const target = await connectionOf(ctx, {
          resource: args.resource,
          connection: args.connection,
          maybeSessionToken: Option.fromUndefinedOr(args.sessionToken),
        });
        if (Result.isFailure(target)) return target.failure;
        const { mount, account, connection } = target.success;
        return await withRead(ctx, target.success, async (caller) => {
          const found = Schema.decodeUnknownSync(FoundRepository)(await ctx.runAction(repositories(mount, "get"), { connection, caller, id: args.instance }));
          if (found.status === "refused") return refused(found.reason);
          if (found.status === "missing") return refused("The connection cannot see that repository.");
          const { id, immutableId, organization: owner, name, defaultBranch, ownerImmutableId, viewerCanAdminister } = found.resource;
          const maybeOwnerId = Option.filter(Option.filter(ownerImmutableId, Predicate.isString), (one) => one !== "");
          if (Option.isNone(maybeOwnerId)) return refused("The git host did not report the repository owner’s ID.");
          if (maybeOwnerId.value !== account.id && !Option.contains(viewerCanAdminister, true))
            return refused("The connection does not control that repository.");
          if (`refs/heads/${defaultBranch}` !== DEFAULT_BRANCH_REF) {
            return refused(`That repository's default branch must be ${DEFAULT_BRANCH_REF.slice("refs/heads/".length)}.`);
          }
          const listed = Schema.decodeUnknownSync(ListedRepositories)(
            await ctx.runAction(repositories(mount, "list"), { connection, caller, parent: { organization: owner } }),
          );
          if (listed.status !== "listed" || !listed.resources.some((one) => Option.contains(one.immutableId, immutableId))) {
            return refused("The connection does not list that repository among its owner's repositories.");
          }
          return { status: "verified" as const, repository: { id, immutableId, ownerImmutableId: maybeOwnerId.value, owner, name } };
        });
      },
    }),
  };
};

export const requiredRepositoryChoices = (input: Parameters<typeof requiredRepositoryFunctions>[0]) => requiredRepositoryFunctions(input).repositoryChoices;
