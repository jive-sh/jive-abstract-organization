import type { CallerCredential } from "../callers";
import { OBSERVABILITY_INGEST_BATCH_ACTION, OBSERVABILITY_METRIC_RESOURCE, OBSERVABILITY_PROVIDER } from "@jive-sh/workflow-platform";
import { actionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Array, Option, Order, pipe, Record, Result, Schema } from "effect";
import {
  onActionArgsValidator,
  onResultValidator,
  resolvedConnectionValidator,
  type OnActionArgs,
  type OnResult,
  type ResolvedConnection,
} from "../../src/shared/connectors-on";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { isMissingGrantRefusal, teamHoldersForConnector, type TeamAuthSettings } from "../teams/index";
import { enforceKnownActionTwoFactor, extractInstanceFromArgs, permissionForSchemaAction, type TwoFactorSettings } from "../two-factor/index";
import { readCatalog, type ActiveConnection, type Catalog } from "./catalog";
import { cliCallerOf, type CliCaller } from "./cli-caller";
import { findNamed, readCliState, type CliState } from "./cli-state";
import { isValidActionName, isValidProviderName, isValidResourceName } from "./cli-tables";
import { Refused } from "./connection-answers";
import type { InstalledConnector } from "./inventory";
import { findSoleAccount, type RepositoryAccounts } from "./repository-accounts";
import { resourceFunctionOf } from "./resource-function";
import { withSingleGrant } from "./single-grant";
import { NOOP_CONNECTOR_TELEMETRY_EMITTER, type ConnectorInvocationOutcome, type ConnectorTelemetryEmitter } from "./telemetry";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const STANDARD_CRUD_ACTIONS: ReadonlySet<string> = new Set(["create", "get", "list", "update", "remove"]);
const CICD_TELEMETRY_NAMESPACE = "cicd";
const CICD_TELEMETRY_PERMISSION = "ingest";
const CI_TELEMETRY_HOLDER_PREFIX = "ci-telemetry";
const CicdNamespaceArgs = Schema.Struct({ id: Schema.Literal(CICD_TELEMETRY_NAMESPACE) });

/**
 * Whether a `connectors:on` call is a verified CI job of this organization emitting low-cardinality CI/CD metrics
 * (`observability.metric` `ingestBatch` with `id: "cicd"`) to a connection resolved via repository binding or org
 * default (never an explicit connector override). Such calls run under a single-call grant scoped strictly to
 * `metric` `"cicd"` `ingest`, matching workflow step telemetry (`app/workflows/telemetry.ts`).
 */
const isCiTelemetryIngest = (input: {
  readonly caller: CliCaller;
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
  readonly source: ResolvedConnection["source"];
  readonly args: Readonly<Record<string, unknown>>;
}): boolean =>
  (input.caller.kind === "job" || input.caller.kind === "ci-job") &&
  (input.source === "binding" || input.source === "default") &&
  input.provider === OBSERVABILITY_PROVIDER &&
  input.resource === OBSERVABILITY_METRIC_RESOURCE &&
  input.action === OBSERVABILITY_INGEST_BATCH_ACTION &&
  Option.contains(Record.get(input.args, "id"), CICD_TELEMETRY_NAMESPACE);

export { onActionArgsValidator, onResultValidator, resolvedConnectionValidator, type OnActionArgs, type OnResult, type ResolvedConnection };

/** One action asked for on a provider's resource type, whichever connection it runs on. */
export interface OnRequest {
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
  /** The connection to run it on, as a person names one. */
  readonly maybeConnector: Option.Option<string>;
  /** The workflow a person asks for, whose bindings then count. */
  readonly maybeWorkflow: Option.Option<string>;
  /** Optional derived per-organization session token (`jive_org_...`). */
  readonly credential: CallerCredential;
  /** The action's own arguments, or nothing. */
  readonly args: unknown;
  /** Optional explicit 2FA challenge/approval id from a prior `two_factor_required` response. */
  readonly maybeTwoFactorApprovalId: Option.Option<string>;
}

interface Chosen {
  readonly connection: ActiveConnection;
  readonly source: ResolvedConnection["source"];
}
/** A connection the organization bound the caller to, or why that one can't be used. None where it bound the caller to none. */
type Bound = Option.Option<Result.Result<ActiveConnection, string>>;

const refused = (reason: string) => ({ status: "refused" as const, reason });

/**
 * `on <provider>.<resource> <action>`: runs one action of a connector for its caller. The connection is the one the call
 * names, else the one the organization bound the caller's repository or workflow to, else the provider's default. The
 * connector is told who calls (`account:<account>`, `repository:<id>` or `ci-job:<id>`) and checks that holder's grants.
 */
export const onFunction = (
  input: TeamAuthSettings &
    TwoFactorSettings & {
      readonly organization: string;
      readonly installed: ReadonlyArray<InstalledConnector>;
      readonly components: Readonly<Record<string, object>>;
      /** The Convex module that exports the connector functions, whose `_cliState` this reads. */
      readonly module: string;
      readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
    },
  emitTelemetry: ConnectorTelemetryEmitter = NOOP_CONNECTOR_TELEMETRY_EMITTER,
) => {
  const { organization, components } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);

  /** The connection a repository or a workflow is bound to. A binding whose connection can't be used refuses, and nothing else is tried. */
  const findBound = (
    { provider, resource }: OnRequest,
    { bindings }: CliState,
    { active }: Catalog,
    scope: { readonly kind: "repository" | "workflow"; readonly id: string; readonly name: string },
  ): Bound => {
    const isExact = ({ maybeResource }: CliState["bindings"][number]) => Option.contains(maybeResource, resource);
    const matches = bindings.filter(
      (row) =>
        row.scopeKind === scope.kind &&
        row.provider === provider &&
        (Option.isNone(row.maybeResource) || isExact(row)) &&
        (row.scopeId === scope.id || (scope.kind === "repository" && row.scopeId.toLowerCase() === scope.name.toLowerCase())),
    );
    // A binding by the repository's id comes before one by its name, which can be reused; then one for this very resource.
    const rank = (row: CliState["bindings"][number]): number => (row.scopeId === scope.id ? 0 : 2) + (isExact(row) ? 0 : 1);
    return Option.map(Array.head(Array.sortWith(matches, rank, Order.Number)), ({ connectionId }) =>
      usable(active, connectionId, scope, { provider, resource }),
    );
  };

  const provides = ({ types }: ActiveConnection, { provider, resource }: Pick<OnRequest, "provider" | "resource">): boolean =>
    types.some((one) => one.provider === provider && one.type === resource);

  const usable = (
    active: ReadonlyArray<ActiveConnection>,
    connectionId: string,
    scope: { readonly kind: string; readonly name: string },
    asked: Pick<OnRequest, "provider" | "resource">,
  ): Result.Result<ActiveConnection, string> =>
    pipe(
      Array.findFirst(active, (one) => one.connectionId === connectionId),
      Result.fromOption(() => `The bound connection ${connectionId} for ${scope.kind} ${scope.name} is no longer connected.`),
      Result.filterOrFail(
        (bound) => provides(bound, asked),
        () => `The bound connection ${connectionId} does not provide ${asked.provider}.${asked.resource}.`,
      ),
    );

  /** The connection a job's repository is bound to, or the only one an owner chose for that repository. */
  const findRepositoryConnection = async (
    ctx: GenericActionCtx<GenericDataModel>,
    request: OnRequest,
    state: CliState,
    catalog: Catalog,
    repository: { readonly id: string; readonly owner: string; readonly name: string },
  ): Promise<Bound> => {
    const { id } = repository;
    const name = `${repository.owner}/${repository.name}`;
    const maybeBound = findBound(request, state, catalog, { kind: "repository", id, name });
    if (Option.isSome(maybeBound) || Option.isNone(input.maybeRepositoryAccounts)) return maybeBound;
    const accounts = input.maybeRepositoryAccounts.value;
    const providing = catalog.active.filter((one) => provides(one, request));
    const mounts = Array.dedupe(providing.map(({ connector }) => connector.mount));
    // A connector whose repositories can't keep different accounts uses its sole one, which the catalog already lists:
    // the repository is only remembered, and its accounts aren't read again.
    if (mounts.some((mount) => !accounts.supportsMultipleAccounts(mount))) await accounts.observeJob(ctx, { repository });
    const pinned: Array<ActiveConnection> = [];
    for (const mount of mounts) {
      const maybePin = accounts.supportsMultipleAccounts(mount)
        ? await accounts.findAccount(ctx, mount, { id, name })
        : findSoleAccount(catalog.active.filter((one) => one.connector.mount === mount).map(({ componentConnection }) => componentConnection));
      pinned.push(
        ...Array.fromOption(Array.findFirst(providing, (one) => one.connector.mount === mount && Option.contains(maybePin, one.componentConnection))),
      );
    }
    return pinned.length === 1 ? Option.map(Array.head(pinned), Result.succeed) : Option.none();
  };

  /** The connection a workflow is bound to for the command line, or the only one its declared resources of this type are bound to. */
  const findWorkflowConnection = (request: OnRequest, state: CliState, catalog: Catalog, workflow: string): Bound => {
    const scope = { kind: "workflow" as const, id: workflow, name: workflow };
    const maybeBound = findBound(request, state, catalog, scope);
    if (Option.isSome(maybeBound)) return maybeBound;
    const connections = Array.dedupe(
      state.workflowResourceBindings
        .filter((row) => row.workflow === workflow && row.provider === request.provider && row.type === request.resource)
        .map(({ connection }) => connection),
    );
    if (connections.length > 1)
      return Option.some(
        Result.fail(`Workflow ${workflow} binds multiple connections for ${request.provider}.${request.resource}; pass a connector override.`),
      );
    return Option.map(Array.head(connections), (connectionId) => usable(catalog.active, connectionId, scope, request));
  };

  const choose = async (ctx: GenericActionCtx<GenericDataModel>, request: OnRequest, caller: CliCaller): Promise<Result.Result<Chosen, string>> => {
    const { provider, resource, maybeConnector } = request;
    const state = await readCliState(ctx, input.module);
    const catalog = await readCatalog(ctx, input, state);
    if (Option.isSome(maybeConnector)) {
      return pipe(
        findNamed(catalog.active, maybeConnector.value),
        Result.fromOption(() => `Connection ${maybeConnector.value} is not an active connection of this organization.`),
        Result.filterOrFail(
          (named) => provides(named, request),
          () => `Connection ${maybeConnector.value} does not provide ${provider}.${resource}.`,
        ),
        Result.map((connection) => ({ connection, source: "explicit" })),
      );
    }
    const maybeBound =
      caller.kind === "person"
        ? Option.flatMap(request.maybeWorkflow, (workflow) => findWorkflowConnection(request, state, catalog, workflow))
        : await findRepositoryConnection(ctx, request, state, catalog, caller.job.repository);
    if (Option.isSome(maybeBound)) return Result.map(maybeBound.value, (connection) => ({ connection, source: "binding" }));
    const providing = catalog.active.filter((one) => provides(one, request));
    return pipe(
      Option.flatMap(Record.get(catalog.defaults, provider), (chosen) =>
        Array.findFirst(providing, ({ connectionId }) => connectionId === chosen.connectionId),
      ),
      Option.orElse(() => Array.head(providing)),
      Result.fromOption(() => `No connected connector provides ${provider}.${resource} for this organization.`),
      Result.map((connection) => ({ connection, source: "default" })),
    );
  };

  const dispatchOn = async (ctx: GenericActionCtx<GenericDataModel>, request: OnRequest): Promise<OnResult> => {
    const who = await cliCallerOf(ctx, {
      organization,
      pipelineIdentities,
      allowNarrowCiJob: true,
      credential: request.credential,
    });
    if (who.status !== "allowed") return refused(who.reason);
    const { provider, resource, maybeWorkflow } = request;
    if (!isValidProviderName(provider) || !isValidResourceName(resource) || !isValidActionName(request.action))
      return refused("Expected valid provider, resource, and action names.");
    if (Option.isSome(maybeWorkflow) && who.caller.kind !== "person") return refused("CI jobs may not specify a workflow scope.");
    if (Option.exists(maybeWorkflow, ({ length }) => length === 0 || length > 200)) return refused("Expected a valid workflow name.");

    // Temporarily pause CI metric ingestion until connectors stop managing authorization in Convex (Refs #59).
    if (
      (who.caller.kind === "job" || who.caller.kind === "ci-job") &&
      Option.isNone(request.maybeConnector) &&
      provider === OBSERVABILITY_PROVIDER &&
      resource === OBSERVABILITY_METRIC_RESOURCE &&
      request.action === OBSERVABILITY_INGEST_BATCH_ACTION &&
      Option.isSome(Schema.decodeUnknownOption(CicdNamespaceArgs)(request.args))
    ) {
      return refused("CI metric telemetry is temporarily paused.");
    }

    const startedAt = Date.now();
    let connectorSystem = "";
    let connectorMount = "";
    let source: "explicit" | "binding" | "default" | "none" = "none";
    let callerHolder = who.caller.holder;
    const emit = async (outcome: ConnectorInvocationOutcome, maybeReason: Option.Option<string>): Promise<void> => {
      await emitTelemetry(ctx, {
        kind: "invocation",
        surface: "on",
        connectorSystem,
        connectorMount,
        provider,
        resource,
        action: request.action,
        callerKind: who.caller.kind,
        callerHolder,
        source,
        outcome,
        durationMs: Math.max(0, Date.now() - startedAt),
        maybeWorkflow,
        maybeReason,
      });
    };
    const finish = async (result: OnResult, outcome: ConnectorInvocationOutcome, maybeReason: Option.Option<string>): Promise<OnResult> => {
      await emit(outcome, maybeReason);
      return result;
    };

    try {
      const chosen = await choose(ctx, request, who.caller);
      if (Result.isFailure(chosen)) return await finish(refused(chosen.failure), "refused", Option.some(chosen.failure));
      const {
        connection: { connector, componentConnection, connectionId, id, ref, maybeProviders },
        source: chosenSource,
      } = chosen.success;
      const { system } = connector.identity;
      connectorSystem = system;
      connectorMount = connector.mount;
      source = chosenSource;
      const connection: ResolvedConnection = { ref, connector: system, id, mount: connector.mount, connectionId, source: chosenSource };
      const refusedOn = (reason: string): OnResult => ({ status: "refused", reason, connection });
      const finishRefusedOn = (reason: string): Promise<OnResult> => finish(refusedOn(reason), "refused", Option.some(reason));

      if (Option.isNone(maybeProviders))
        return await finishRefusedOn(`Connector ${system} does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.`);
      const maybeType = Option.flatMap(
        Array.findFirst(maybeProviders.value, (one) => one.provider === provider),
        ({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === resource),
      );
      if (Option.isNone(maybeType)) return await finishRefusedOn(`Connector ${system} does not provide ${provider}.${resource}.`);
      const { module, operations } = maybeType.value;
      const { action: name } = request;
      if (!STANDARD_CRUD_ACTIONS.has(name) && !operations.some((one) => one.name === name))
        return await finishRefusedOn(`${provider}.${resource} has no action ${name} on ${system}.`);

      const target = await resourceFunctionOf({
        findAddress: () => Promise.resolve(Option.some({ connector, componentConnection })),
        components,
        module,
        function: name,
        args: request.args,
      });
      if (target.status === "refused") return await finishRefusedOn(target.reason);
      // TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
      if (who.caller.kind === "person" && Option.isSome(input.maybeTwoFactor)) {
        const gate = await enforceKnownActionTwoFactor(ctx, {
          settings: input,
          actor: "human",
          requestedBy: who.caller.holder,
          provider,
          resourceType: resource,
          module,
          connectorMount: connector.mount,
          instance: extractInstanceFromArgs(target.args),
          maybePermission: permissionForSchemaAction(maybeType.value, name),
          functionName: name,
          actionArgs: target.args,
          maybeResourceTypeLabel: Option.filter(Option.some(maybeType.value.label), (value) => value.trim().length > 0),
          maybeDeviceId: who.caller.maybeDeviceId,
          maybeDeviceName: who.caller.maybeDeviceName,
          maybeWorkflow: Option.none(),
          maybeStep: Option.none(),
          maybeRun: Option.none(),
          maybeApprovalId: request.maybeTwoFactorApprovalId,
        });
        if (gate.status === "two_factor_required") return await finish({ ...gate.response, connection }, "two_factor_required", Option.none());
        if (gate.status === "refused") return await finishRefusedOn(gate.reason);
      }
      const runTarget = async (holder: string): Promise<unknown> =>
        await ctx.runAction(target.reference, {
          ...target.args,
          connection: componentConnection,
          caller: { holder, organization },
        });
      let result: unknown = Option.none();
      let answered = false;
      if (
        isCiTelemetryIngest({
          caller: who.caller,
          provider,
          resource,
          action: name,
          source: chosenSource,
          args: target.args,
        })
      ) {
        result = await withSingleGrant(
          ctx,
          {
            organization,
            components,
            connection: { connector, componentConnection },
            holderPrefix: CI_TELEMETRY_HOLDER_PREFIX,
            grant: {
              resourceType: OBSERVABILITY_METRIC_RESOURCE,
              instance: CICD_TELEMETRY_NAMESPACE,
              permission: CICD_TELEMETRY_PERMISSION,
            },
          },
          ({ holder }) => {
            callerHolder = holder;
            return runTarget(holder);
          },
        );
        answered = true;
      } else if (who.caller.kind === "person" && Option.isSome(input.maybeTeams)) {
        const teamHolders = await teamHoldersForConnector(ctx, {
          organization,
          person: who.caller,
          teams: input,
          connectorMount: connector.mount,
          maybeModule: Option.some(module),
        });
        for (const holder of teamHolders) {
          const candidate = await runTarget(holder);
          if (!isMissingGrantRefusal(candidate, holder)) {
            callerHolder = holder;
            result = candidate;
            answered = true;
            break;
          }
        }
      }
      if (!answered) result = await runTarget(who.caller.holder);
      const maybeRefused = Schema.decodeUnknownOption(Refused)(result);
      if (Option.isSome(maybeRefused)) return await finishRefusedOn(maybeRefused.value.reason);
      return await finish({ status: "answered" as const, connection, result }, "answered", Option.none());
    } catch (error) {
      await emit("error", Option.none());
      throw error;
    }
  };

  return {
    dispatchOn,
    on: action({
      args: onActionArgsValidator.fields,
      returns: onResultValidator,
      handler: async (ctx, asked): Promise<OnResult> =>
        await dispatchOn(ctx, {
          provider: asked.provider,
          resource: asked.resource,
          action: asked.action,
          maybeConnector: Option.fromUndefinedOr(asked.connector),
          maybeWorkflow: Option.fromUndefinedOr(asked.workflow),
          credential: { sessionToken: asked.sessionToken },
          args: asked.args,
          maybeTwoFactorApprovalId: Option.fromUndefinedOr(asked.twoFactorApprovalId),
        }),
    }),
  };
};
