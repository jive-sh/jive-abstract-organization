import { computeFunctions as platformComputeFunctions } from "@jive-sh/workflow-platform";
import { actionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Array, Option, Schema } from "effect";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { callerArgument, callerOfCall } from "../connectors/caller";
import { componentFunction } from "../connectors/component-function";
import type { InstalledConnector } from "../connectors/inventory";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, isMissingGrantRefusal, teamHoldersForConnector, type TeamAuthSettings } from "../teams/index";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;
const refused = (reason: string) => ({ status: "refused" as const, reason });
const Connections = Schema.Array(Schema.Struct({ connection: Schema.String }));

type Context = GenericActionCtx<GenericDataModel>;

/**
 * Organization wiring around `@jive-sh/workflow-platform`'s `computeFunctions`: connects the organization's CI gate
 * (`callerOfCall`), and enforces IaC team permissions and `team:<name>` connector holders when `teams` is supplied.
 */
export const computeFunctions = (
  input: {
    readonly organization: string;
    /** The connectors the organization installs: a job may call only from one of its git host connectors' pipelines. */
    readonly installed: ReadonlyArray<InstalledConnector>;
    /** The name the compute connector is mounted under (`computeDigitalOcean`) and the system it connects to (`digitalocean`). */
    readonly mount: string;
    readonly system: string;
    readonly components: Readonly<Record<string, object>>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) => {
  const { organization, mount, system, components } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);

  const platform = platformComputeFunctions({
    organization,
    mount,
    system,
    components,
    authorizeCaller: async (ctx, { maybeSessionToken }) => {
      const who = await callerOfCall(ctx, { organization, pipelineIdentities, maybeSessionToken });
      if (who.status !== "allowed") return who;
      if (who.caller.kind === "job")
        return {
          status: "allowed",
          caller: { kind: "job", holder: who.caller.holder },
        };
      const canGrant = await authorizePersonCapability(ctx, {
        organization,
        person: who.caller,
        teams,
        capability: "compute:grant",
        ownerOnlyFallback: true,
      });
      return {
        status: "allowed",
        caller: {
          kind: "person",
          holder: who.caller.holder,
          role: canGrant ? "owner" : "member",
        },
      };
    },
  });

  if (Option.isNone(teams.maybeTeams)) return platform;

  const asTeamOrCaller =
    (module: "workers" | "filesystems", name: "create" | "get" | "remove") =>
    async (
      ctx: Context,
      maybeNamed: Option.Option<string>,
      own: Readonly<Record<string, unknown>>,
      maybeSessionToken: Option.Option<string> = Option.none(),
    ): Promise<unknown> => {
      const who = await callerOfCall(ctx, { organization, pipelineIdentities, maybeSessionToken });
      if (who.status !== "allowed") return refused(who.reason);
      const connections = Schema.decodeUnknownSync(Connections)(
        await ctx.runQuery(
          componentFunction<"query">(components, {
            mount,
            module: "connection",
            name: "forOrganization",
          }),
          { organization },
        ),
      );
      if (connections.length === 0) return refused(`The organization has no ${system} connection.`);
      if (Option.isNone(maybeNamed) && connections.length > 1) return refused(`The organization has several ${system} connections; name one.`);
      const maybeChosen = Option.match(maybeNamed, {
        onNone: () => Array.head(connections),
        onSome: (named) => Array.findFirst(connections, ({ connection }) => named === connection || named === `${mount}:${connection}`),
      });
      if (Option.isNone(maybeChosen)) return refused(`That isn't one of the organization's ${system} connections.`);
      const { connection } = maybeChosen.value;
      const reference = componentFunction<"action">(components, {
        mount,
        module,
        name,
      });
      if (who.caller.kind === "person") {
        const teamHolders = await teamHoldersForConnector(ctx, {
          organization,
          person: who.caller,
          teams,
          connectorMount: mount,
          maybeModule: Option.some(module),
        });
        for (const holder of teamHolders) {
          const answer: unknown = await ctx.runAction(reference, {
            connection,
            caller: { holder, organization },
            ...own,
          });
          if (!isMissingGrantRefusal(answer, holder)) return answer;
        }
      }
      return await ctx.runAction(reference, {
        connection,
        caller: callerArgument(who.caller, organization),
        ...own,
      });
    };

  const identity = { connection: v.optional(v.string()), sessionToken: v.optional(v.string()) };
  const run = action({
    args: { ...identity, spec: v.any() },
    handler: (ctx, args) =>
      asTeamOrCaller("workers", "create")(ctx, Option.fromUndefinedOr(args.connection), { spec: args.spec }, Option.fromUndefinedOr(args.sessionToken)),
  });
  const get = action({
    args: { ...identity, id: v.string() },
    handler: (ctx, args) =>
      asTeamOrCaller("workers", "get")(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, Option.fromUndefinedOr(args.sessionToken)),
  });
  const remove = action({
    args: { ...identity, id: v.string() },
    handler: (ctx, args) =>
      asTeamOrCaller("workers", "remove")(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, Option.fromUndefinedOr(args.sessionToken)),
  });
  const createFilesystem = action({
    args: { ...identity, spec: v.any() },
    handler: (ctx, args) =>
      asTeamOrCaller("filesystems", "create")(ctx, Option.fromUndefinedOr(args.connection), { spec: args.spec }, Option.fromUndefinedOr(args.sessionToken)),
  });
  const removeFilesystem = action({
    args: { ...identity, id: v.string() },
    handler: (ctx, args) =>
      asTeamOrCaller("filesystems", "remove")(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, Option.fromUndefinedOr(args.sessionToken)),
  });

  return {
    ...platform,
    run,
    get,
    remove,
    createFilesystem,
    removeFilesystem,
    createVolume: createFilesystem,
    removeVolume: removeFilesystem,
  };
};
