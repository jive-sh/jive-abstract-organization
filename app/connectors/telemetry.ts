import { OBSERVABILITY_INGEST_BATCH_ACTION, OBSERVABILITY_METRIC_RESOURCE, OBSERVABILITY_PROVIDER } from "@jive-sh/workflow-platform";
import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { Array, Option, Order, Schema } from "effect";
import { readCliState, type CliState } from "./cli-state";
import { findComponentFunction } from "./component-function";
import { ListedConnection, ProvidedTypes } from "./connection-answers";
import type { InstalledConnector } from "./inventory";
import { withScopedGrants, type ScopedGrant } from "./single-grant";
import {
  CONNECTOR_TELEMETRY_HOLDER_PREFIX,
  CONNECTOR_TELEMETRY_NAMESPACE,
  connectorLogStream,
  logEntryForEvent,
  metricsForEvent,
  type ConnectorTelemetryEvent,
} from "./telemetry-events";

export {
  CONNECTOR_INVOCATION_COUNT_METRIC,
  CONNECTOR_INVOCATION_DURATION_METRIC,
  CONNECTOR_RECONCILE_COUNT_METRIC,
  CONNECTOR_SETUP_STEP_COUNT_METRIC,
  CONNECTOR_SETUP_STEP_DURATION_METRIC,
  CONNECTOR_SIGNIN_COUNT_METRIC,
  CONNECTOR_SIGNIN_DURATION_METRIC,
  CONNECTOR_TELEMETRY_HOLDER_PREFIX,
  CONNECTOR_TELEMETRY_NAMESPACE,
  connectorLogStream,
  sanitizeReason,
  type ConnectorInvocationOutcome,
  type ConnectorInvocationTelemetryEvent,
  type ConnectorReconcileOutcome,
  type ConnectorReconcileTelemetryEvent,
  type ConnectorSetupStepOutcome,
  type ConnectorSetupStepTelemetryEvent,
  type ConnectorSignInOutcome,
  type ConnectorSignInTelemetryEvent,
  type ConnectorTelemetryEvent,
} from "./telemetry-events";

const OBSERVABILITY_LOG_RESOURCE = "log";
const OBSERVABILITY_LOG_INGEST_ACTION = "ingest";

const TELEMETRY_HOLDER_PREFIXES: ReadonlyArray<string> = [`${CONNECTOR_TELEMETRY_HOLDER_PREFIX}:`, "organization:workflow-telemetry:", "ci-telemetry:"];

export type ConnectorTelemetryActionCtx = Pick<GenericActionCtx<GenericDataModel>, "runQuery" | "runMutation" | "runAction">;

export interface ConnectorTelemetryInput {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly connectorsModule: string;
}

export type ConnectorTelemetryEmitter = (ctx: ConnectorTelemetryActionCtx, event: ConnectorTelemetryEvent) => Promise<void>;

export const NOOP_CONNECTOR_TELEMETRY_EMITTER: ConnectorTelemetryEmitter = async () => {};

export interface ObservabilityIngestSpec {
  readonly module: string;
  readonly requiresPermission: string;
}

export interface ActiveConnectorObservabilityConnection {
  readonly connector: InstalledConnector;
  readonly componentConnection: string;
  readonly connectionId: string;
  readonly maybeMetric: Option.Option<ObservabilityIngestSpec>;
  readonly maybeLog: Option.Option<ObservabilityIngestSpec>;
}

const ObservabilityIngestSchema = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    resourceTypes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        module: Schema.String,
        operations: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            requires: Schema.String,
          }),
        ),
      }),
    ),
  }),
);

const AttachedRows = Schema.Array(ListedConnection);

const isTelemetryHolder = (holder: string): boolean => TELEMETRY_HOLDER_PREFIXES.some((prefix) => holder.startsWith(prefix));

const callerHolderOf = (event: ConnectorTelemetryEvent): string => {
  switch (event.kind) {
    case "invocation":
      return event.callerHolder;
    case "signin":
    case "setup_step":
      return Option.getOrElse(event.maybeCallerHolder, () => "");
    case "reconcile":
      return "";
  }
};

const workflowScopeOf = (event: ConnectorTelemetryEvent): Option.Option<string> => {
  if (event.kind === "invocation") return event.maybeWorkflow;
  return Option.none();
};

type ObservabilityProviders = typeof ObservabilityIngestSchema.Type;

const findOperationSpec = (providers: ObservabilityProviders, resourceType: string, operationName: string): Option.Option<ObservabilityIngestSpec> => {
  const maybeProvider = Array.findFirst(providers, (one) => one.provider === OBSERVABILITY_PROVIDER);
  if (Option.isNone(maybeProvider)) return Option.none();
  const maybeResource = Array.findFirst(maybeProvider.value.resourceTypes, ({ name }) => name === resourceType);
  if (Option.isNone(maybeResource)) return Option.none();
  const maybeOperation = Array.findFirst(maybeResource.value.operations, ({ name }) => name === operationName);
  if (Option.isNone(maybeOperation)) return Option.none();
  return Option.some({ module: maybeResource.value.module, requiresPermission: maybeOperation.value.requires });
};

interface EnabledResource {
  readonly provider: string;
  readonly resourceType: string;
}

const isObservabilityResourceEnabled = (maybeResources: Option.Option<ReadonlyArray<EnabledResource>>, resourceType: string): boolean => {
  if (Option.isNone(maybeResources)) return true;
  return maybeResources.value.some((one) => one.provider === OBSERVABILITY_PROVIDER && one.resourceType === resourceType);
};

/**
 * Resolves the target active observability connection for connector telemetry:
 * 1. If workflow scope is given: explicit workflow binding -> unique workflow resource binding.
 * 2. Organization default for `observability` in `connectorProviderDefaults`.
 * 3. First active connected observability connector supporting metrics and/or logs.
 * Pure.
 */
export const selectConnectorObservabilityConnection = (input: {
  readonly maybeWorkflow: Option.Option<string>;
  readonly state: CliState;
  readonly active: ReadonlyArray<ActiveConnectorObservabilityConnection>;
}): Option.Option<ActiveConnectorObservabilityConnection> => {
  const { maybeWorkflow, state, active } = input;
  const byId = (connectionId: string) => Array.findFirst(active, (one) => one.connectionId === connectionId);

  if (Option.isSome(maybeWorkflow)) {
    const workflow = maybeWorkflow.value;
    const isMetricOrLog = (row: CliState["bindings"][number]): boolean => {
      if (Option.contains(row.maybeResource, OBSERVABILITY_METRIC_RESOURCE)) return true;
      return Option.contains(row.maybeResource, OBSERVABILITY_LOG_RESOURCE);
    };
    const workflowBindings = state.bindings.filter(
      (row) =>
        row.scopeKind === "workflow" &&
        row.scopeId === workflow &&
        row.provider === OBSERVABILITY_PROVIDER &&
        (Option.isNone(row.maybeResource) || isMetricOrLog(row)),
    );
    const rank = (row: CliState["bindings"][number]): number => {
      if (Option.contains(row.maybeResource, OBSERVABILITY_METRIC_RESOURCE)) return 0;
      if (Option.contains(row.maybeResource, OBSERVABILITY_LOG_RESOURCE)) return 1;
      return 2;
    };
    const maybeExplicitBinding = Array.head(Array.sortWith(workflowBindings, rank, Order.Number));
    if (Option.isSome(maybeExplicitBinding)) {
      return byId(maybeExplicitBinding.value.connectionId);
    }

    const isMetricOrLogType = (type: string) => type === OBSERVABILITY_METRIC_RESOURCE || type === OBSERVABILITY_LOG_RESOURCE;
    const workflowResourceConnections = Array.dedupe(
      state.workflowResourceBindings
        .filter((row) => row.workflow === workflow && row.provider === OBSERVABILITY_PROVIDER && isMetricOrLogType(row.type))
        .map(({ connection }) => connection),
    );
    if (workflowResourceConnections.length > 1) return Option.none();
    const maybeWorkflowResource = Array.head(workflowResourceConnections);
    if (Option.isSome(maybeWorkflowResource)) {
      return byId(maybeWorkflowResource.value);
    }
  }

  const maybeConfiguredDefault = Option.flatMap(
    Array.findLast(state.defaults, (one) => one.provider === OBSERVABILITY_PROVIDER),
    ({ connectionId }) => byId(connectionId),
  );
  return Option.orElse(maybeConfiguredDefault, () => Array.head(active));
};

interface DiscoveredObservability {
  readonly active: ReadonlyArray<ActiveConnectorObservabilityConnection>;
  readonly observabilityMounts: ReadonlySet<string>;
}

const discoverObservability = async (
  ctx: ConnectorTelemetryActionCtx,
  input: Pick<ConnectorTelemetryInput, "organization" | "installed" | "components">,
): Promise<DiscoveredObservability> => {
  const active: Array<ActiveConnectorObservabilityConnection> = [];
  const observabilityMounts = new Set<string>();

  for (const connector of input.installed) {
    const maybeTypes = findComponentFunction<"query">(input.components, { mount: connector.mount, module: "connection", name: "types" });
    if (Option.isNone(maybeTypes)) continue;
    const maybeDeclaredTypes = Schema.decodeUnknownOption(ProvidedTypes)(await ctx.runQuery(maybeTypes.value, {}));
    if (Option.isNone(maybeDeclaredTypes)) continue;
    const declared = maybeDeclaredTypes.value;
    if (!declared.some((one) => one.provider === OBSERVABILITY_PROVIDER)) continue;
    observabilityMounts.add(connector.mount);

    const declaresMetric = declared.some((one) => one.provider === OBSERVABILITY_PROVIDER && one.type === OBSERVABILITY_METRIC_RESOURCE);
    const declaresLog = declared.some((one) => one.provider === OBSERVABILITY_PROVIDER && one.type === OBSERVABILITY_LOG_RESOURCE);
    if (!declaresMetric && !declaresLog) continue;

    const maybeSchema = findComponentFunction<"query">(input.components, { mount: connector.mount, module: "connection", name: "schema" });
    const maybeForOrg = findComponentFunction<"query">(input.components, { mount: connector.mount, module: "connection", name: "forOrganization" });
    if (Option.isNone(maybeSchema) || Option.isNone(maybeForOrg)) continue;

    const maybeProviders = Schema.decodeUnknownOption(ObservabilityIngestSchema)(await ctx.runQuery(maybeSchema.value, {}));
    if (Option.isNone(maybeProviders)) continue;
    const providers = maybeProviders.value;
    const maybeMetricSpec = declaresMetric ? findOperationSpec(providers, OBSERVABILITY_METRIC_RESOURCE, OBSERVABILITY_INGEST_BATCH_ACTION) : Option.none();
    const maybeLogSpec = declaresLog ? findOperationSpec(providers, OBSERVABILITY_LOG_RESOURCE, OBSERVABILITY_LOG_INGEST_ACTION) : Option.none();
    if (Option.isNone(maybeMetricSpec) && Option.isNone(maybeLogSpec)) continue;

    const maybeAttached = Schema.decodeUnknownOption(AttachedRows)(await ctx.runQuery(maybeForOrg.value, { organization: input.organization }));
    if (Option.isNone(maybeAttached)) continue;
    for (const { connection, resources } of maybeAttached.value) {
      const maybeMetric = isObservabilityResourceEnabled(resources, OBSERVABILITY_METRIC_RESOURCE) ? maybeMetricSpec : Option.none();
      const maybeLog = isObservabilityResourceEnabled(resources, OBSERVABILITY_LOG_RESOURCE) ? maybeLogSpec : Option.none();
      if (Option.isNone(maybeMetric) && Option.isNone(maybeLog)) continue;
      active.push({ connector, componentConnection: connection, connectionId: `${connector.mount}:${connection}`, maybeMetric, maybeLog });
    }
  }

  return { active, observabilityMounts };
};

/**
 * Emits connector runtime metrics (`observability.metric` `ingestBatch`, `id: "connectors"`) and structured logs
 * (`observability.log` `ingest`, `id: "connectors/<stream>"`) through the organization's active observability
 * connector using a single ephemeral scoped grant holder. Strictly vendor-agnostic, recursion-safe, allowlist-first,
 * and fail-open: missing connectors, disconnected accounts, or upstream errors never throw or alter connector results.
 */
export function createConnectorTelemetryEmitter(input: ConnectorTelemetryInput): ConnectorTelemetryEmitter {
  return async (ctx: ConnectorTelemetryActionCtx, event: ConnectorTelemetryEvent): Promise<void> => {
    // Recursion prevention layer 1: never emit telemetry for calls targeting the observability provider itself.
    if ((event.kind === "invocation" || event.kind === "reconcile") && event.provider === OBSERVABILITY_PROVIDER) return;
    // Recursion prevention layer 3: never emit telemetry for ephemeral telemetry holders.
    if (isTelemetryHolder(callerHolderOf(event))) return;

    try {
      const { active, observabilityMounts } = await discoverObservability(ctx, input);
      if (active.length === 0) return;
      // Recursion prevention layer 2a: skip when the target connector mount itself implements observability.
      if (event.connectorMount !== "" && observabilityMounts.has(event.connectorMount)) return;

      const state = await readCliState(ctx, input.connectorsModule);
      const maybeChosen = selectConnectorObservabilityConnection({ maybeWorkflow: workflowScopeOf(event), state, active });
      if (Option.isNone(maybeChosen)) return;
      const chosen = maybeChosen.value;
      // Recursion prevention layer 2b: skip when the target connector mount is the chosen observability connector.
      if (event.connectorMount !== "" && event.connectorMount === chosen.connector.mount) return;

      const findAction = (spec: ObservabilityIngestSpec, name: string) => {
        const maybeFn = findComponentFunction<"action">(input.components, { mount: chosen.connector.mount, module: spec.module, name });
        return Option.map(maybeFn, (action) => ({ spec, action }));
      };
      const maybeMetricCall = Option.flatMap(chosen.maybeMetric, (spec) => findAction(spec, OBSERVABILITY_INGEST_BATCH_ACTION));
      const maybeLogCall = Option.flatMap(chosen.maybeLog, (spec) => findAction(spec, OBSERVABILITY_LOG_INGEST_ACTION));

      const logStreamId = connectorLogStream(event.connectorSystem);
      const grants: Array<ScopedGrant> = [];
      if (Option.isSome(maybeMetricCall)) {
        grants.push({
          resourceType: OBSERVABILITY_METRIC_RESOURCE,
          instance: CONNECTOR_TELEMETRY_NAMESPACE,
          permission: maybeMetricCall.value.spec.requiresPermission,
        });
      }
      if (Option.isSome(maybeLogCall)) {
        grants.push({ resourceType: OBSERVABILITY_LOG_RESOURCE, instance: logStreamId, permission: maybeLogCall.value.spec.requiresPermission });
      }
      if (grants.length === 0) return;

      const timestamp = Date.now();
      const metrics = Option.isSome(maybeMetricCall) ? metricsForEvent(input.organization, event, timestamp) : [];
      const maybeLogEntry = Option.isSome(maybeLogCall) ? Option.some(logEntryForEvent(input.organization, event, timestamp)) : Option.none();

      await withScopedGrants(
        ctx,
        {
          organization: input.organization,
          components: input.components,
          connection: { connector: chosen.connector, componentConnection: chosen.componentConnection },
          holderPrefix: CONNECTOR_TELEMETRY_HOLDER_PREFIX,
          grants,
        },
        async (caller) => {
          if (Option.isSome(maybeMetricCall)) {
            try {
              const metricAction = maybeMetricCall.value.action;
              const metricArgs = { connection: chosen.componentConnection, caller, id: CONNECTOR_TELEMETRY_NAMESPACE, metrics };
              await ctx.runAction(metricAction, metricArgs);
            } catch {
              // Fail open: metric ingest errors must never block log emission or caller execution.
            }
          }
          if (Option.isSome(maybeLogCall) && Option.isSome(maybeLogEntry)) {
            try {
              const logAction = maybeLogCall.value.action;
              const logArgs = { connection: chosen.componentConnection, caller, id: logStreamId, entries: [maybeLogEntry.value] };
              await ctx.runAction(logAction, logArgs);
            } catch {
              // Fail open: log ingest errors must never affect caller execution.
            }
          }
        },
      );
    } catch {
      // Observability emission must always fail open so connector or backend issues never impact connector operations.
    }
  };
}
