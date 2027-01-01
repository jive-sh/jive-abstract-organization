import type { CallerCredential } from "../callers";
import { actionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Array, Option, pipe, Record, Result, Schema } from "effect";
import {
  onActionArgsValidator,
  onResultValidator,
  resolvedConnectionValidator,
  type OnActionArgs,
  type OnResult,
  type ResolvedConnection,
} from "../../src/shared/connectors-on";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { enforceKnownActionTwoFactor, permissionForSchemaAction, type TwoFactorSettings } from "../two-factor/index";
import {
  authorizeConnectorAction,
  LAUNCHER_ONLY_ACTIONS,
  operationExecutionOf,
  operationOwnerTarget,
  resolveAuthorizedActionImmutableIds,
  specTakesOwner,
  type ConnectorActionSchema,
  type OrganizationAuthzSettings,
} from "./authorization";
import { readCatalog, type ActiveConnection, type Catalog } from "./catalog";
import { cliCallerOf, type CliCaller } from "./cli-caller";
import { findNamed, readCliState, type CliState } from "./cli-state";
import { isValidActionName, isValidProviderName, isValidResourceName } from "./cli-tables";
import { Refused } from "./connection-answers";
import {
  connectionProvides,
  findExplicitScopeBinding,
  repositoryFullName,
  selectUniqueRepositoryAccount,
  usableBoundConnection,
  type BoundConnection,
} from "./connection-selection";
import type { InstalledConnector } from "./inventory";
import { findSoleAccount, type RepositoryAccounts } from "./repository-accounts";
import { invokeResourceFunction, resourceFunctionOf } from "./resource-function";
import { NOOP_CONNECTOR_TELEMETRY_EMITTER, type ConnectorInvocationOutcome, type ConnectorTelemetryEmitter } from "./telemetry";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const STANDARD_CRUD_ACTIONS: ReadonlySet<string> = new Set(["create", "get", "list", "update", "remove"]);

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

const refused = (reason: string) => ({ status: "refused" as const, reason });

/**
 * `on <provider>.<resource> <action>`: authenticates the caller, checks permissions in organization code against the
 * compiled organization policy (touching Convex DB only for dynamic human team memberships, bindings, and defaults),
 * resolves the target connection and immutable resource ID, enforces declarative 2FA for humans, and invokes the
 * connector directly with `{ connection, organization, ...resolvedArgs }` (zero connector-side grants or `caller`).
 */
export const onFunction = (
  input: OrganizationAuthzSettings &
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

  /** The connection a job's repository is bound to, or the only one an owner chose for that repository. */
  const findRepositoryConnection = async (
    ctx: GenericActionCtx<GenericDataModel>,
    request: OnRequest,
    state: CliState,
    catalog: Catalog,
    repository: { readonly id: string; readonly owner: string; readonly name: string },
  ): Promise<BoundConnection> => {
    const { id } = repository;
    const name = repositoryFullName(repository);
    const maybeBound = findExplicitScopeBinding(request, state, catalog.active, { kind: "repository", id, name });
    if (Option.isSome(maybeBound) || Option.isNone(input.maybeRepositoryAccounts)) return maybeBound;
    const accounts = input.maybeRepositoryAccounts.value;
    const providing = catalog.active.filter((one) => connectionProvides(one, request));
    const mounts = Array.dedupe(providing.map(({ connector }) => connector.mount));
    // A connector whose repositories can't keep different accounts uses its sole one, which the catalog already lists:
    // the repository is only remembered, and its accounts aren't read again.
    if (mounts.some((mount) => !accounts.supportsMultipleAccounts(mount))) await accounts.observeJob(ctx, { repository });
    const mountPins = new Map<string, Option.Option<string>>();
    for (const mount of mounts) {
      const maybePin = accounts.supportsMultipleAccounts(mount)
        ? await accounts.findAccount(ctx, mount, { id, name })
        : findSoleAccount(catalog.active.filter((one) => one.connector.mount === mount).map(({ componentConnection }) => componentConnection));
      mountPins.set(mount, maybePin);
    }
    return Option.map(
      selectUniqueRepositoryAccount(catalog.active, request, (mount) => Option.flatten(Option.fromUndefinedOr(mountPins.get(mount)))),
      Result.succeed,
    );
  };

  /** The connection a workflow is bound to for the command line, or the only one its declared resources of this type are bound to. */
  const findWorkflowConnection = (request: OnRequest, state: CliState, catalog: Catalog, workflow: string): BoundConnection => {
    const scope = { kind: "workflow" as const, id: workflow, name: workflow };
    const maybeBound = findExplicitScopeBinding(request, state, catalog.active, scope);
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
    return Option.map(Array.head(connections), (connectionId) => usableBoundConnection(catalog.active, connectionId, scope, request));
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
          (named) => connectionProvides(named, request),
          () => `Connection ${maybeConnector.value} does not provide ${provider}.${resource}.`,
        ),
        Result.map((connection) => ({ connection, source: "explicit" })),
      );
    }
    const maybeBound =
      caller.kind === "person"
        ? Option.flatMap(request.maybeWorkflow, (workflow) => findWorkflowConnection(request, state, catalog, workflow))
        : caller.kind === "worker"
          ? findWorkflowConnection(request, state, catalog, caller.workflow)
          : await findRepositoryConnection(ctx, request, state, catalog, caller.job.repository);
    if (Option.isSome(maybeBound)) return Result.map(maybeBound.value, (connection) => ({ connection, source: "binding" }));
    const providing = catalog.active.filter((one) => connectionProvides(one, request));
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
    if (LAUNCHER_ONLY_ACTIONS.has(request.action))
      return refused(`Action ${request.action} is reserved for the compute launcher and cannot be called through connectors:on.`);
    if (Option.isSome(maybeWorkflow) && who.caller.kind !== "person")
      return refused(who.caller.kind === "worker" ? "Cloud machines may not specify a workflow scope." : "CI jobs may not specify a workflow scope.");
    if (Option.exists(maybeWorkflow, ({ length }) => length === 0 || length > 200)) return refused("Expected a valid workflow name.");
    if (Option.isSome(request.maybeTwoFactorApprovalId) && who.caller.kind !== "person")
      return refused("Two-factor approval IDs may only be supplied by a signed-in person.");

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
        connection: { connector, componentConnection, connectionId, id, ref, maybeProviders, maybeEnabledResources },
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
      const maybeIdParts = Option.fromUndefinedOr(maybeType.value.idParts);
      const actionSchema: ConnectorActionSchema = {
        provider,
        name: maybeType.value.name,
        module,
        requires: maybeType.value.requires,
        createTakesOwner: specTakesOwner(maybeType.value.spec, maybeIdParts),
        operations: operations.map((op) => ({
          name: op.name,
          requires: op.requires,
          maybeAuthorizeAt: Option.fromUndefinedOr(op.authorizeAt),
          maybeExecution: Option.fromUndefinedOr(op.execution),
          ownerTarget: operationOwnerTarget(op.args, op.idArguments, maybeIdParts),
          idArguments: op.idArguments,
        })),
        maybeIdParts,
      };
      const rawAuthzDecision = await authorizeConnectorAction(ctx, {
        organization,
        settings: input,
        caller: who.caller,
        connectorMount: connector.mount,
        schema: actionSchema,
        action: name,
        source: chosenSource,
        args: target.args,
        maybeEnabledResources,
      });
      if (rawAuthzDecision.status === "refused") return await finishRefusedOn(rawAuthzDecision.reason);
      const authzDecision = await resolveAuthorizedActionImmutableIds(ctx, components, {
        organization,
        settings: input,
        connectorMount: connector.mount,
        componentConnection,
        schema: actionSchema,
        action: name,
        originalArgs: target.args,
        decision: rawAuthzDecision,
        maybeResolveModule: Option.some((targetProvider, targetResourceType) =>
          Option.flatMap(
            Array.findFirst(maybeProviders.value, (one) => one.provider === targetProvider),
            ({ resourceTypes }) =>
              Option.map(
                Array.findFirst(resourceTypes, ({ name: typeName }) => typeName === targetResourceType),
                ({ module: resourceModule }) => resourceModule,
              ),
          ),
        ),
      });
      if (authzDecision.status === "refused") return await finishRefusedOn(authzDecision.reason);
      callerHolder = authzDecision.matchedBy;
      // TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
      if (who.caller.kind === "person" && (Option.isSome(input.maybeTwoFactor) || Option.isSome(request.maybeTwoFactorApprovalId))) {
        const gate = await enforceKnownActionTwoFactor(ctx, {
          settings: input,
          actor: "human",
          requestedBy: who.caller.holder,
          provider,
          resourceType: resource,
          module,
          connectorMount: connector.mount,
          maybeConnectionId: Option.some(connectionId),
          instance: authzDecision.resolvedInstance,
          maybePermission: permissionForSchemaAction(maybeType.value, name),
          functionName: name,
          actionArgs: authzDecision.resolvedArgs,
          maybeSubmittedActionArgs: Option.some(target.args),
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
      const result: unknown = await invokeResourceFunction(ctx, components, {
        mount: connector.mount,
        module,
        function: name,
        execution: operationExecutionOf(actionSchema, name),
        args: {
          ...authzDecision.resolvedArgs,
          connection: componentConnection,
          organization,
        },
      });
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
