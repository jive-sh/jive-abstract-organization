import { actionGeneric, httpActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Array, Option, Predicate, Result, Schema } from "effect";
import type { Caller } from "../callers";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { ciArguments, ciOperation } from "../ci-gate/http";
import { callerArgument, callerOfCall } from "../connectors/caller";
import { componentFunction, findComponentFunction } from "../connectors/component-function";
import type { InstalledConnector } from "../connectors/inventory";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, isMissingGrantRefusal, teamHoldersForConnector, type TeamAuthSettings } from "../teams/index";
import { workerReportPath } from "./worker-report";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

/**
 * Running a compute connector's workers and filesystems (DigitalOcean's, `jive-connector-digitalocean`) through
 * one of the organization's compute connections, for a job the CI gate lets in or a person Jive signed a token for.
 * These calls write no grant: each acts as its caller's holder (`repository:<GitHub repository id>` for a job,
 * `account:<account>` for a person), and the connector refuses whatever that holder hasn't been granted. A job therefore
 * runs nothing until an owner grants its repository, through `allow`. The grants the connector checks: creating a
 * worker needs `run` on its pool; reading or removing one needs `run` on it or on every worker (`*`); mounting a filesystem
 * needs `mount` on it; creating or removing a filesystem needs `administer` on it.
 *
 * Moved from Jive's server (`computeWorkers.ts` and the worker report route in `http.ts`): the same functions, the
 * same names and the same grants, over this organization's own connector.
 */

/** The output a worker sends, base64, and the rest of its report, with room to spare. */
const WORKER_REPORT_MAX_BYTES = 128 * 1024;

const refused = (reason: string) => ({ status: "refused" as const, reason });

const Connections = Schema.Array(Schema.Struct({ connection: Schema.String }));

/** A worker's report as its machine sends it. A machine that never ran its command has no exit code. */
const Report = Schema.Struct({
  worker: Schema.String,
  secret: Schema.String,
  exitCode: Schema.OptionFromNullOr(Schema.Number),
  timedOut: Schema.Boolean,
  outputBase64: Schema.String,
});
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Report));
const encodeReport = Schema.encodeSync(Report);
const isAccepted = Schema.is(Schema.Struct({ status: Schema.Literal("accepted") }));
const NO_BODY = Schema.encodeSync(Schema.Tuple([Schema.OptionFromNullOr(Schema.Never)]))([Option.none()]);
const answerOnly = (status: number) => new Response(...NO_BODY, { status });

const maybeText = Option.liftPredicate(Predicate.isString);

type Context = GenericActionCtx<GenericDataModel>;
interface Resolved {
  readonly caller: Caller;
  readonly connection: string;
}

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
  if (Option.isNone(findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }))) {
    throw new Error(`the compute connector ${mount} has no component; convex.config.ts installs it with installConnectors`);
  }

  /** The caller and the connection to act through: the one named, if it is the organization's, or its only one. */
  const resolve = async (
    ctx: Context,
    maybeNamed: Option.Option<string>,
    maybeSessionToken: Option.Option<string> = Option.none(),
  ): Promise<Result.Result<Resolved, ReturnType<typeof refused>>> => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities, maybeSessionToken });
    if (who.status !== "allowed") return Result.fail(refused(who.reason));
    const connections = Schema.decodeUnknownSync(Connections)(
      await ctx.runQuery(componentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }), { organization }),
    );
    if (connections.length === 0) return Result.fail(refused(`The organization has no ${system} connection.`));
    if (Option.isNone(maybeNamed) && connections.length > 1) return Result.fail(refused(`The organization has several ${system} connections; name one.`));
    const maybeChosen = Option.match(maybeNamed, {
      onNone: () => Array.head(connections),
      onSome: (named) => Array.findFirst(connections, ({ connection }) => named === connection || named === `${mount}:${connection}`),
    });
    return Result.fromOption(
      Option.map(maybeChosen, ({ connection }) => ({ caller: who.caller, connection })),
      () => refused(`That isn't one of the organization's ${system} connections.`),
    );
  };

  const identity = { connection: v.optional(v.string()), sessionToken: v.optional(v.string()) };
  /** One of the connector's functions, run on the connection the call names, or the only one, trying matching team holders first when teams are wired. */
  const asCaller =
    (module: "workers" | "filesystems", name: "create" | "get" | "remove") =>
    async (
      ctx: Context,
      maybeConnection: Option.Option<string>,
      own: Readonly<Record<string, unknown>>,
      maybeSessionToken: Option.Option<string> = Option.none(),
    ): Promise<unknown> => {
      const found = await resolve(ctx, maybeConnection, maybeSessionToken);
      if (Result.isFailure(found)) return found.failure;
      const { caller, connection } = found.success;
      const reference = componentFunction<"action">(components, { mount, module, name });
      if (caller.kind === "person" && Option.isSome(teams.maybeTeams)) {
        const teamHolders = await teamHoldersForConnector(ctx, {
          organization,
          person: caller,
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
        caller: callerArgument(caller, organization),
        ...own,
      });
    };
  const run = asCaller("workers", "create");
  const get = asCaller("workers", "get");
  const remove = asCaller("workers", "remove");
  const createFilesystem = asCaller("filesystems", "create");
  const removeFilesystem = asCaller("filesystems", "remove");

  const functions = {
    /**
     * The trusted setup: an owner replaces every compute grant of one holder, a repository of the organization's (by
     * GitHub's repository id) or the owner's own account. Only the grants named here are written, and nothing a worker
     * call sends ever becomes one.
     */
    allow: action({
      args: {
        ...identity,
        holder: v.union(v.object({ repository: v.string() }), v.object({ account: v.literal("self") })),
        grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) })),
      },
      handler: async (ctx, args) => {
        const { holder, grants } = args;
        const found = await resolve(ctx, Option.fromUndefinedOr(args.connection), Option.fromUndefinedOr(args.sessionToken));
        if (Result.isFailure(found)) return found.failure;
        const { caller, connection } = found.success;
        if (caller.kind !== "person") return refused("Only an owner of this organization may grant compute.");
        const canGrant = await authorizePersonCapability(ctx, {
          organization,
          person: caller,
          teams,
          capability: "compute:grant",
          ownerOnlyFallback: true,
        });
        if (!canGrant) return refused("Only an owner of this organization may grant compute.");
        if (grants.some((grant) => Option.isSome(Option.fromUndefinedOr(grant.immutableId))))
          return refused(`${system} compute grants accept resource names only.`);
        if ("repository" in holder && !/^[0-9]{1,20}$/.test(holder.repository)) return refused("A repository is named by its GitHub repository id.");
        const granted = "repository" in holder ? `repository:${holder.repository}` : caller.holder;
        await ctx.runMutation(componentFunction<"mutation">(components, { mount, module: "connection", name: "allow" }), {
          connection,
          organization,
          holder: granted,
          grants,
        });
        return { status: "allowed" as const, holder: granted };
      },
    }),
    /** Starts a worker from `spec`, the compute provider's worker spec, passed to the connector, which checks it, unchanged. */
    run: action({
      args: { ...identity, spec: v.any() },
      handler: async (ctx, args) => await run(ctx, Option.fromUndefinedOr(args.connection), { spec: args.spec }, Option.fromUndefinedOr(args.sessionToken)),
    }),
    /** A worker: its state, exit code and output, before and after its machine is gone. */
    get: action({
      args: { ...identity, id: v.string() },
      handler: async (ctx, args) => await get(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, Option.fromUndefinedOr(args.sessionToken)),
    }),
    /** Removes a worker at once. */
    remove: action({
      args: { ...identity, id: v.string() },
      handler: async (ctx, args) => await remove(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, Option.fromUndefinedOr(args.sessionToken)),
    }),
    /** Makes a filesystem, which workers granted `mount` on it may mount. */
    createFilesystem: action({
      args: { ...identity, spec: v.any() },
      handler: async (ctx, args) =>
        await createFilesystem(ctx, Option.fromUndefinedOr(args.connection), { spec: args.spec }, Option.fromUndefinedOr(args.sessionToken)),
    }),
    /** Removes a filesystem. */
    removeFilesystem: action({
      args: { ...identity, id: v.string() },
      handler: async (ctx, args) =>
        await removeFilesystem(ctx, Option.fromUndefinedOr(args.connection), { id: args.id }, Option.fromUndefinedOr(args.sessionToken)),
    }),
    /** The path `workerReport` is routed at in the app's `http.ts`. */
    workerReportPath: workerReportPath(system),
    /**
     * `POST <workerReportPath>`, which the app's `http.ts` routes here: a worker's machine posts its result once, with the one-time secret made for that worker.
     * The connector takes it or not, and the machine learns only which. It needs no token: the secret, single-use and good
     * only for its own worker until its deadline, is the proof.
     */
    workerReport: httpActionGeneric(async (ctx, request) => {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > WORKER_REPORT_MAX_BYTES) return answerOnly(413);
      const maybeReport = decodeReport(text);
      if (Option.isNone(maybeReport)) return answerOnly(400);
      const taken = await ctx.runAction(componentFunction<"action">(components, { mount, module: "reports", name: "report" }), encodeReport(maybeReport.value));
      return answerOnly(isAccepted(taken) ? 204 : 403);
    }),
  };
  type Call = ReturnType<typeof asCaller>;
  const routeById = (call: Call) =>
    ciOperation((ctx, { connection, id }: Readonly<Record<"connection" | "id", unknown>>) => call(ctx, maybeText(connection), { id }), {
      connection: ciArguments.optionalString,
      id: ciArguments.string,
    });
  const routeBySpec = (call: Call) =>
    ciOperation((ctx, { connection, spec }: Readonly<Record<"connection" | "spec", unknown>>) => call(ctx, maybeText(connection), { spec }), {
      connection: ciArguments.optionalString,
      spec: ciArguments.any,
    });
  const createShare = routeBySpec(createFilesystem);
  const removeShare = routeById(removeFilesystem);
  return {
    ...functions,
    // Preserve the public member and CI routes. Both use the filesystem connector and its current grants.
    createVolume: functions.createFilesystem,
    removeVolume: functions.removeFilesystem,
    ci: {
      "/ci/compute/run": routeBySpec(run),
      "/ci/compute/get": routeById(get),
      "/ci/compute/remove": routeById(remove),
      "/ci/compute/create-filesystem": createShare,
      "/ci/compute/create-volume": createShare,
      "/ci/compute/remove-filesystem": removeShare,
      "/ci/compute/remove-volume": removeShare,
    },
  };
};
