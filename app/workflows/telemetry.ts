import {
  OBSERVABILITY_INGEST_BATCH_ACTION,
  OBSERVABILITY_METRIC_RESOURCE,
  OBSERVABILITY_PROVIDER,
  type EmitStepTelemetry,
  type StepTelemetryActionCtx,
  type StepTelemetryMetricBatch,
} from "@jive-sh/workflow-platform";
import { Array, Option, Order, Schema } from "effect";
import { readCliState, type CliState } from "../connectors/cli-state";
import { findComponentFunction } from "../connectors/component-function";
import { AttachedConnections, ProvidedTypes } from "../connectors/connection-answers";
import type { InstalledConnector } from "../connectors/inventory";
import { withSingleGrant } from "../connectors/single-grant";

export interface ObservabilityStepTelemetryInput {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly connectorsModule: string;
}

const MetricIngestSchema = Schema.Array(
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

interface ActiveObservabilityConnection {
  readonly connector: InstalledConnector;
  readonly componentConnection: string;
  readonly connectionId: string;
  readonly module: string;
  readonly requiresPermission: string;
}

const findIngestBatchSpec = (providers: typeof MetricIngestSchema.Type): Option.Option<{ readonly module: string; readonly requiresPermission: string }> =>
  Option.flatMap(
    Option.flatMap(
      Array.findFirst(providers, (one) => one.provider === OBSERVABILITY_PROVIDER),
      ({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === OBSERVABILITY_METRIC_RESOURCE),
    ),
    ({ module, operations }) =>
      Option.map(
        Array.findFirst(operations, ({ name }) => name === OBSERVABILITY_INGEST_BATCH_ACTION),
        ({ requires }) => ({ module, requiresPermission: requires }),
      ),
  );

/**
 * Resolves the target active observability connection for a workflow using the same precedence as `connectors:on`:
 * 1. Explicit workflow binding in `connectorRepositoryBindings` (fails closed/skips if the bound connection is disconnected).
 * 2. Unique workflow resource binding in `resourceBindings`.
 * 3. Organization default for `observability` in `connectorProviderDefaults`.
 * 4. First active connected connector implementing `observability.metric` with `ingestBatch`.
 * Pure.
 */
export const selectObservabilityConnection = (input: {
  readonly workflow: string;
  readonly state: CliState;
  readonly active: ReadonlyArray<ActiveObservabilityConnection>;
}): Option.Option<ActiveObservabilityConnection> => {
  const { workflow, state, active } = input;
  const byId = (connectionId: string) => Array.findFirst(active, (one) => one.connectionId === connectionId);

  const exactResource = (row: CliState["bindings"][number]) => Option.contains(row.maybeResource, OBSERVABILITY_METRIC_RESOURCE);
  const workflowBindings = state.bindings.filter(
    (row) =>
      row.scopeKind === "workflow" &&
      row.scopeId === workflow &&
      row.provider === OBSERVABILITY_PROVIDER &&
      (Option.isNone(row.maybeResource) || exactResource(row)),
  );
  const maybeExplicitBinding = Array.head(Array.sortWith(workflowBindings, (row) => (exactResource(row) ? 0 : 1), Order.Number));
  if (Option.isSome(maybeExplicitBinding)) {
    return byId(maybeExplicitBinding.value.connectionId);
  }

  const workflowResourceConnections = Array.dedupe(
    state.workflowResourceBindings
      .filter((row) => row.workflow === workflow && row.provider === OBSERVABILITY_PROVIDER && row.type === OBSERVABILITY_METRIC_RESOURCE)
      .map(({ connection }) => connection),
  );
  if (workflowResourceConnections.length > 1) return Option.none();
  const maybeWorkflowResource = Array.head(workflowResourceConnections);
  if (Option.isSome(maybeWorkflowResource)) {
    return byId(maybeWorkflowResource.value);
  }

  const maybeConfiguredDefault = Option.flatMap(
    Array.findLast(state.defaults, (one) => one.provider === OBSERVABILITY_PROVIDER),
    ({ connectionId }) => byId(connectionId),
  );
  return Option.orElse(maybeConfiguredDefault, () => Array.head(active));
};

const readActiveObservabilityConnections = async (
  ctx: StepTelemetryActionCtx,
  input: Pick<ObservabilityStepTelemetryInput, "organization" | "installed" | "components">,
): Promise<ReadonlyArray<ActiveObservabilityConnection>> => {
  const active: Array<ActiveObservabilityConnection> = [];
  for (const connector of input.installed) {
    const maybeTypes = findComponentFunction<"query">(input.components, { mount: connector.mount, module: "connection", name: "types" });
    if (Option.isNone(maybeTypes)) continue;
    const maybeDeclaredTypes = Schema.decodeUnknownOption(ProvidedTypes)(await ctx.runQuery(maybeTypes.value, {}));
    if (
      !Option.exists(maybeDeclaredTypes, (declared) =>
        declared.some((one) => one.provider === OBSERVABILITY_PROVIDER && one.type === OBSERVABILITY_METRIC_RESOURCE),
      )
    ) {
      continue;
    }
    const maybeSchema = findComponentFunction<"query">(input.components, { mount: connector.mount, module: "connection", name: "schema" });
    const maybeForOrg = findComponentFunction<"query">(input.components, { mount: connector.mount, module: "connection", name: "forOrganization" });
    if (Option.isNone(maybeSchema) || Option.isNone(maybeForOrg)) continue;
    const maybeProviders = Schema.decodeUnknownOption(MetricIngestSchema)(await ctx.runQuery(maybeSchema.value, {}));
    const maybeSpec = Option.flatMap(maybeProviders, findIngestBatchSpec);
    if (Option.isNone(maybeSpec)) continue;
    const maybeAttached = Schema.decodeUnknownOption(AttachedConnections)(await ctx.runQuery(maybeForOrg.value, { organization: input.organization }));
    if (Option.isNone(maybeAttached)) continue;
    for (const { connection } of maybeAttached.value) {
      active.push({
        connector,
        componentConnection: connection,
        connectionId: `${connector.mount}:${connection}`,
        module: maybeSpec.value.module,
        requiresPermission: maybeSpec.value.requiresPermission,
      });
    }
  }
  return active;
};

/**
 * Emits a workflow step telemetry batch through the organization's connected `observability.metric` connector
 * (`ingestBatch`) using an ephemeral single-call grant. Strictly vendor-agnostic and fail-open: missing connectors,
 * disconnected accounts, or upstream errors never throw or affect workflow steps.
 */
export const createObservabilityStepTelemetryEmitter =
  (input: ObservabilityStepTelemetryInput): EmitStepTelemetry =>
  async (ctx: StepTelemetryActionCtx, batch: StepTelemetryMetricBatch): Promise<void> => {
    if (batch.metrics.length === 0) return;
    try {
      const active = await readActiveObservabilityConnections(ctx, input);
      if (active.length === 0) return;
      const state = await readCliState(ctx, input.connectorsModule);
      const maybeChosen = selectObservabilityConnection({ workflow: batch.workflow, state, active });
      if (Option.isNone(maybeChosen)) return;
      const chosen = maybeChosen.value;
      const maybeIngestAction = findComponentFunction<"action">(input.components, {
        mount: chosen.connector.mount,
        module: chosen.module,
        name: OBSERVABILITY_INGEST_BATCH_ACTION,
      });
      if (Option.isNone(maybeIngestAction)) return;
      await withSingleGrant(
        ctx,
        {
          organization: input.organization,
          components: input.components,
          connection: { connector: chosen.connector, componentConnection: chosen.componentConnection },
          holderPrefix: "organization:workflow-telemetry",
          grant: {
            resourceType: OBSERVABILITY_METRIC_RESOURCE,
            instance: batch.namespace,
            permission: chosen.requiresPermission,
          },
        },
        (caller) =>
          ctx.runAction(maybeIngestAction.value, {
            connection: chosen.componentConnection,
            caller,
            id: batch.namespace,
            metrics: batch.metrics,
          }),
      );
    } catch {
      // Observability emission must always fail open so connector or backend issues never impact workflows.
    }
  };
