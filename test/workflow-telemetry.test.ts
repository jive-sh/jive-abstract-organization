import { describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Schema } from "effect";
import {
  WORKFLOW_STEP_DURATION_METRIC,
  WORKFLOW_STEP_RUNS_METRIC,
  WORKFLOW_TELEMETRY_NAMESPACE,
  type StepTelemetryMetricBatch,
} from "@jive-sh/workflow-platform";
import type { CliState } from "../app/connectors/cli-state";
import { DEFAULT_CONNECTORS_MODULE } from "../app/connectors/cli-tables";
import type { InstalledConnector } from "../app/connectors/inventory";
import { createObservabilityStepTelemetryEmitter, selectObservabilityConnection } from "../app/workflows/telemetry";

const OBS_CONNECTOR_A: InstalledConnector = {
  mount: "obsPrimary",
  identity: { system: "obs-primary", name: "Primary Observability", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] },
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
};

const OBS_CONNECTOR_B: InstalledConnector = {
  mount: "obsSecondary",
  identity: { system: "obs-secondary", name: "Secondary Observability", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] },
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
};

const EMPTY_STATE: CliState = {
  aliases: [],
  defaults: [],
  bindings: [],
  workflowResourceBindings: [],
};

const SAMPLE_BATCH: StepTelemetryMetricBatch = {
  namespace: WORKFLOW_TELEMETRY_NAMESPACE,
  workflow: "skill-refinement",
  metrics: [
    {
      name: WORKFLOW_STEP_DURATION_METRIC,
      unit: "ms",
      samples: [
        {
          timestamp: 1_766_923_200_000,
          value: 4_500,
          kind: "histogram",
          attributes: {
            organization: "jive-sh",
            workflow: "skill-refinement",
            step_id: "draft",
            step_kind: "agent",
            outcome: "completed",
            attempt_kind: "initial",
            end_state: "drafted",
          },
        },
      ],
    },
    {
      name: WORKFLOW_STEP_RUNS_METRIC,
      unit: "1",
      samples: [
        {
          timestamp: 1_766_923_200_000,
          value: 1,
          kind: "counter",
          attributes: {
            organization: "jive-sh",
            workflow: "skill-refinement",
            step_id: "draft",
            step_kind: "agent",
            outcome: "completed",
            attempt_kind: "initial",
            end_state: "drafted",
          },
        },
      ],
    },
  ],
};

describe("selectObservabilityConnection", () => {
  const connA = {
    connector: OBS_CONNECTOR_A,
    componentConnection: "c1",
    connectionId: "obsPrimary:c1",
    module: "metrics",
    requiresPermission: "ingest",
  };
  const connB = {
    connector: OBS_CONNECTOR_B,
    componentConnection: "c2",
    connectionId: "obsSecondary:c2",
    module: "metrics",
    requiresPermission: "ingest",
  };

  test("prefers explicit workflow metric binding > provider-wide workflow binding > org default > first connected", () => {
    const state: CliState = {
      aliases: [],
      defaults: [{ provider: "observability", connectionId: "obsSecondary:c2" }],
      bindings: [
        { scopeKind: "workflow", scopeId: "skill-refinement", provider: "observability", maybeResource: Option.none(), connectionId: "obsSecondary:c2" },
        { scopeKind: "workflow", scopeId: "skill-refinement", provider: "observability", maybeResource: Option.some("metric"), connectionId: "obsPrimary:c1" },
      ],
      workflowResourceBindings: [],
    };
    expect(selectObservabilityConnection({ workflow: "skill-refinement", state, active: [connA, connB] })).toEqual(Option.some(connA));
    expect(selectObservabilityConnection({ workflow: "other-workflow", state, active: [connA, connB] })).toEqual(Option.some(connB));
    expect(selectObservabilityConnection({ workflow: "other-workflow", state: EMPTY_STATE, active: [connA, connB] })).toEqual(Option.some(connA));
  });

  test("returns none when an explicit workflow binding points to a disconnected connection", () => {
    const state: CliState = {
      aliases: [],
      defaults: [{ provider: "observability", connectionId: "obsPrimary:c1" }],
      bindings: [
        {
          scopeKind: "workflow",
          scopeId: "skill-refinement",
          provider: "observability",
          maybeResource: Option.some("metric"),
          connectionId: "obsSecondary:gone",
        },
      ],
      workflowResourceBindings: [],
    };
    expect(selectObservabilityConnection({ workflow: "skill-refinement", state, active: [connA] })).toEqual(Option.none());
  });
});

describe("createObservabilityStepTelemetryEmitter", () => {
  const CallerSchema = Schema.Struct({
    caller: Schema.Struct({ holder: Schema.String, organization: Schema.String }),
  });

  const HARNESS_DEFAULTS = {
    maybeAttached: Option.none<ReadonlyArray<{ readonly connection: string }>>(),
    maybeState: Option.none<CliState>(),
    maybeIngestResult: Option.none<() => Promise<unknown>>(),
  } as const;

  const startHarness = (options: {
    readonly maybeAttached: Option.Option<ReadonlyArray<{ readonly connection: string }>>;
    readonly maybeState: Option.Option<CliState>;
    readonly maybeIngestResult: Option.Option<() => Promise<unknown>>;
  }) => {
    const grants: Array<{ readonly holder: string; readonly grants: ReadonlyArray<unknown> }> = [];
    const ingested: Array<Record<string, unknown>> = [];
    const emitter = createObservabilityStepTelemetryEmitter({
      organization: "jive-sh",
      installed: [OBS_CONNECTOR_A],
      components: componentsGeneric(),
      connectorsModule: DEFAULT_CONNECTORS_MODULE,
    });
    const attachedRows = Option.getOrElse(options.maybeAttached, () => [{ connection: "c1" }]);
    const cliState = Option.getOrElse(options.maybeState, () => EMPTY_STATE);
    const { maybeIngestResult } = options;

    const backend = convexTest(defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connectors.ts": async () => ({
        _cliState: queryGeneric({
          args: {},
          handler: async () => cliState,
        }),
      }),
      "/convex/harness.ts": async () => ({
        emit: actionGeneric({
          args: {},
          handler: async (ctx) => {
            await emitter(ctx, SAMPLE_BATCH);
          },
        }),
      }),
    });
    backend.registerComponent("obsPrimary", defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => ({
        types: queryGeneric({
          args: {},
          handler: async () => [{ provider: "observability", type: "metric" }],
        }),
        schema: queryGeneric({
          args: {},
          handler: async () => [
            {
              provider: "observability",
              resourceTypes: [
                {
                  name: "metric",
                  module: "metrics",
                  operations: [{ name: "ingestBatch", requires: "ingest" }],
                },
              ],
            },
          ],
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: async () => attachedRows,
        }),
        allow: mutationGeneric({
          args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.array(v.any()) },
          handler: async (_ctx, args) => {
            grants.push({ holder: args.holder, grants: args.grants });
          },
        }),
      }),
      "/convex/metrics.ts": async () => ({
        ingestBatch: actionGeneric({
          args: { connection: v.string(), caller: v.any(), id: v.string(), metrics: v.array(v.any()) },
          handler: async (_ctx, args) => {
            ingested.push(args);
            if (Option.isSome(maybeIngestResult)) return await maybeIngestResult.value();
            return { status: "accepted", count: 2 };
          },
        }),
      }),
    });

    const runEmit = () => backend.action(makeFunctionReference<"action">("harness:emit"), {});
    return { runEmit, grants, ingested };
  };

  test("grants ephemeral ingest permission on workflows namespace, invokes metrics:ingestBatch, and revokes grant", async () => {
    const { runEmit, grants, ingested } = startHarness(HARNESS_DEFAULTS);

    await runEmit();

    expect(ingested).toHaveLength(1);
    const first = Option.getOrThrow(Arr.head(ingested));
    expect(first).toMatchObject({
      connection: "c1",
      id: "workflows",
      metrics: SAMPLE_BATCH.metrics,
      caller: { organization: "jive-sh" },
    });
    const decoded = Schema.decodeUnknownSync(CallerSchema)(first);
    const holder = decoded.caller.holder;
    expect(holder.startsWith("organization:workflow-telemetry:")).toBe(true);
    expect(grants).toEqual([
      { holder, grants: [{ resourceType: "metric", instance: "workflows", permission: "ingest" }] },
      { holder, grants: [] },
    ]);
  });

  test("fails open when upstream observability ingest throws and still revokes ephemeral grant", async () => {
    const { runEmit, grants, ingested } = startHarness({
      ...HARNESS_DEFAULTS,
      maybeIngestResult: Option.some(async () => {
        throw new Error("observability backend returned 503");
      }),
    });

    await expect(runEmit()).resolves.toBeNull();
    expect(ingested).toHaveLength(1);
    expect(grants).toHaveLength(2);
    expect(Option.getOrThrow(Arr.get(grants, 1)).grants).toEqual([]);
  });

  test("fails open with zero grant mutations when no active observability connection exists", async () => {
    const { runEmit, grants, ingested } = startHarness({ ...HARNESS_DEFAULTS, maybeAttached: Option.some([]) });

    await expect(runEmit()).resolves.toBeNull();
    expect(ingested).toHaveLength(0);
    expect(grants).toHaveLength(0);
  });
});
