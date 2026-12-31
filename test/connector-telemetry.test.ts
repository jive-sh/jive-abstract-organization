import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { computeLauncherTables, resourceTables } from "@jive-sh/workflow-platform";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option, Schema } from "effect";
import { gitHost } from "jive-resource-provider-git-host";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import type { CliState } from "../app/connectors/cli-state";
import { connectorCliTables, DEFAULT_CONNECTORS_MODULE } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import {
  CONNECTOR_INVOCATION_COUNT_METRIC,
  CONNECTOR_INVOCATION_DURATION_METRIC,
  CONNECTOR_RECONCILE_COUNT_METRIC,
  CONNECTOR_SETUP_STEP_COUNT_METRIC,
  CONNECTOR_SETUP_STEP_DURATION_METRIC,
  CONNECTOR_SIGNIN_COUNT_METRIC,
  CONNECTOR_SIGNIN_DURATION_METRIC,
  connectorLogStream,
  createConnectorTelemetryEmitter,
  sanitizeReason,
  selectConnectorObservabilityConnection,
  type ActiveConnectorObservabilityConnection,
  type ConnectorTelemetryEvent,
} from "../app/connectors/telemetry";
import { keyFunctionsWith, keyTables } from "../app/keys/index";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { connector as declareConnector, createTeamPolicy, resourceProvider, teamFunctions, teamTables } from "../app/teams/index";
import { assertionFor } from "./passkey-connectors";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "jive-sh";

const GITHUB_CONNECTOR: InstalledConnector = {
  mount: "github",
  identity: {
    system: "github",
    name: "GitHub",
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
    reach: "repositoryOwner",
    passkeySites: ["github.com"],
  },
  requestedResources: false,
  modelGroups: false,
  movesFrom: [],
};

const OBS_PRIMARY: InstalledConnector = {
  mount: "obsPrimary",
  identity: { system: "obs-primary", name: "Primary Observability", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] },
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
};

const OBS_SECONDARY: InstalledConnector = {
  mount: "obsSecondary",
  identity: { system: "obs-secondary", name: "Secondary Observability", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] },
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
};

const MULTI_PROVIDER_OBS: InstalledConnector = {
  mount: "multiObs",
  identity: { system: "multi-obs", name: "Multi Provider Observability", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] },
  requestedResources: false,
  modelGroups: false,
  movesFrom: [],
};

const EMPTY_STATE: CliState = {
  aliases: [],
  defaults: [],
  bindings: [],
  workflowResourceBindings: [],
};

const SAMPLE_INVOCATION: ConnectorTelemetryEvent = {
  kind: "invocation",
  surface: "on",
  connectorSystem: "github",
  connectorMount: "github",
  provider: "git-host",
  resource: "repository",
  action: "get",
  callerKind: "person",
  callerHolder: "account:account-owner",
  source: "default",
  outcome: "answered",
  durationMs: 42,
  maybeWorkflow: Option.none(),
  maybeReason: Option.none(),
};

const MetricCallSchema = Schema.Struct({
  connection: Schema.String,
  caller: Schema.Struct({ holder: Schema.String, organization: Schema.String }),
  id: Schema.String,
  metrics: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      unit: Schema.String,
      samples: Schema.Array(
        Schema.Struct({
          timestamp: Schema.Number,
          value: Schema.Number,
          kind: Schema.String,
          attributes: Schema.Record(Schema.String, Schema.String),
        }),
      ),
    }),
  ),
});

const LogCallSchema = Schema.Struct({
  connection: Schema.String,
  caller: Schema.Struct({ holder: Schema.String, organization: Schema.String }),
  id: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      timestamp: Schema.Number,
      severity: Schema.String,
      body: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.String),
    }),
  ),
});

describe("sanitizeReason", () => {
  test("redacts bearer tokens, prefixed secrets, JWTs, URL userinfo and queries, hex/base64 runs, and control chars", () => {
    expect(sanitizeReason("Authorization: Bearer super-secret-token-123")).toBe("Authorization: Bearer [REDACTED]");
    expect(sanitizeReason("bad session jive_org_abc123XYZ.tok")).toBe("bad session [REDACTED]");
    expect(sanitizeReason("tokens ghp_abc123 gho_def456 ghs_ghi789 ghu_jkl012 npm_mno345 mpl_pqr678 sk-proj-999")).toBe(
      "tokens [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]",
    );
    expect(sanitizeReason("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigValue123456")).toBe("jwt [REDACTED]");
    expect(sanitizeReason("failed https://alice:s3cr3t@api.example.com/v1/auth?code=xyz&state=123")).toBe(
      "failed https://[REDACTED]@api.example.com/v1/auth?[REDACTED]",
    );
    expect(sanitizeReason("digest 0123456789abcdef0123456789abcdef failed")).toBe("digest [REDACTED] failed");
    expect(sanitizeReason("blob=YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU=")).toBe("blob=[REDACTED]");
    expect(sanitizeReason("missing jive-resource-provider-observability")).toBe("missing jive-resource-provider-observability");
    expect(sanitizeReason("line1\r\nline2\t\x00\x1bline3\x7f")).toBe("line1 line2 line3");
    const longText = "permission denied ".repeat(30);
    expect(sanitizeReason(longText).length).toBeLessThanOrEqual(256);
  });
});

describe("connectorLogStream", () => {
  test("validates connector system stream names and falls back to connectors/runtime", () => {
    expect(connectorLogStream("github")).toBe("connectors/github");
    expect(connectorLogStream("acme-cloud_1.2")).toBe("connectors/acme-cloud_1.2");
    expect(connectorLogStream("")).toBe("connectors/runtime");
    expect(connectorLogStream("-bad")).toBe("connectors/runtime");
    expect(connectorLogStream("../escape")).toBe("connectors/runtime");
    expect(connectorLogStream("a".repeat(129))).toBe("connectors/runtime");
  });
});

describe("selectConnectorObservabilityConnection", () => {
  const maybeMetricSpec = Option.some({ module: "metrics", requiresPermission: "ingest" });
  const maybeLogSpec = Option.some({ module: "logs", requiresPermission: "ingest" });
  const connA: ActiveConnectorObservabilityConnection = {
    connector: OBS_PRIMARY,
    componentConnection: "c1",
    connectionId: "obsPrimary:c1",
    maybeMetric: maybeMetricSpec,
    maybeLog: maybeLogSpec,
  };
  const connB: ActiveConnectorObservabilityConnection = {
    connector: OBS_SECONDARY,
    componentConnection: "c2",
    connectionId: "obsSecondary:c2",
    maybeMetric: maybeMetricSpec,
    maybeLog: Option.none(),
  };

  test("prefers workflow binding > unique workflow resource binding > org default > first connected", () => {
    const state: CliState = {
      aliases: [],
      defaults: [{ provider: "observability", connectionId: "obsSecondary:c2" }],
      bindings: [
        { scopeKind: "workflow", scopeId: "wf-a", provider: "observability", maybeResource: Option.none(), connectionId: "obsSecondary:c2" },
        { scopeKind: "workflow", scopeId: "wf-a", provider: "observability", maybeResource: Option.some("metric"), connectionId: "obsPrimary:c1" },
      ],
      workflowResourceBindings: [{ workflow: "wf-b", provider: "observability", type: "log", connection: "obsPrimary:c1" }],
    };
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.some("wf-a"), state, active: [connA, connB] })).toEqual(Option.some(connA));
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.some("wf-b"), state, active: [connA, connB] })).toEqual(Option.some(connA));
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.some("wf-c"), state, active: [connA, connB] })).toEqual(Option.some(connB));
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.none(), state, active: [connA, connB] })).toEqual(Option.some(connB));
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.none(), state: EMPTY_STATE, active: [connA, connB] })).toEqual(Option.some(connA));
  });

  test("returns none when an explicit workflow binding is disconnected or workflow resource bindings are ambiguous", () => {
    const disconnected: CliState = {
      aliases: [],
      defaults: [{ provider: "observability", connectionId: "obsPrimary:c1" }],
      bindings: [{ scopeKind: "workflow", scopeId: "wf-a", provider: "observability", maybeResource: Option.some("metric"), connectionId: "obsPrimary:gone" }],
      workflowResourceBindings: [],
    };
    const ambiguous: CliState = {
      aliases: [],
      defaults: [{ provider: "observability", connectionId: "obsPrimary:c1" }],
      bindings: [],
      workflowResourceBindings: [
        { workflow: "wf-a", provider: "observability", type: "metric", connection: "obsPrimary:c1" },
        { workflow: "wf-a", provider: "observability", type: "log", connection: "obsSecondary:c2" },
      ],
    };
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.some("wf-a"), state: disconnected, active: [connA] })).toEqual(Option.none());
    expect(selectConnectorObservabilityConnection({ maybeWorkflow: Option.some("wf-a"), state: ambiguous, active: [connA, connB] })).toEqual(Option.none());
  });
});

describe("createConnectorTelemetryEmitter", () => {
  interface HarnessOptions {
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly obsTypes: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
    readonly attachedRows: ReadonlyArray<object>;
    readonly metricThrows: boolean;
    readonly logThrows: boolean;
  }

  const HARNESS_DEFAULTS: HarnessOptions = {
    installed: [GITHUB_CONNECTOR, OBS_PRIMARY, MULTI_PROVIDER_OBS],
    obsTypes: [
      { provider: "observability", type: "metric" },
      { provider: "observability", type: "log" },
    ],
    attachedRows: [{ connection: "c1" }],
    metricThrows: false,
    logThrows: false,
  };

  const startHarness = (options: HarnessOptions) => {
    const grants: Array<{ readonly holder: string; readonly grants: ReadonlyArray<unknown> }> = [];
    const metricCalls: Array<unknown> = [];
    const logCalls: Array<unknown> = [];
    let pendingEvent: ConnectorTelemetryEvent = SAMPLE_INVOCATION;

    const emitter = createConnectorTelemetryEmitter({
      organization: ORGANIZATION,
      installed: options.installed,
      components: componentsGeneric(),
      connectorsModule: DEFAULT_CONNECTORS_MODULE,
    });

    const backend = convexTest(defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connectors.ts": async () => ({
        _cliState: queryGeneric({ args: {}, handler: async () => EMPTY_STATE }),
      }),
      "/convex/harness.ts": async () => ({
        emit: actionGeneric({
          args: {},
          handler: async (ctx) => {
            await emitter(ctx, pendingEvent);
          },
        }),
      }),
    });

    backend.registerComponent("github", defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: async () => [{ provider: "git-host", type: "repository" }] }),
      }),
    });

    backend.registerComponent("multiObs", defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => ({
        types: queryGeneric({
          args: {},
          handler: async () => [
            { provider: "git-host", type: "repository" },
            { provider: "observability", type: "monitor" },
          ],
        }),
      }),
    });

    backend.registerComponent("obsPrimary", defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: async () => [...options.obsTypes] }),
        schema: queryGeneric({
          args: {},
          handler: async () => [
            {
              provider: "observability",
              resourceTypes: [
                { name: "metric", module: "metrics", operations: [{ name: "ingestBatch", requires: "ingest" }] },
                { name: "log", module: "logs", operations: [{ name: "ingest", requires: "ingest" }] },
              ],
            },
          ],
        }),
        forOrganization: queryGeneric({ args: { organization: v.string() }, handler: async () => [...options.attachedRows] }),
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
            metricCalls.push(args);
            if (options.metricThrows) throw new Error("metric ingest failed");
            return { status: "accepted", count: args.metrics.length };
          },
        }),
      }),
      "/convex/logs.ts": async () => ({
        ingest: actionGeneric({
          args: { connection: v.string(), caller: v.any(), id: v.string(), entries: v.array(v.any()) },
          handler: async (_ctx, args) => {
            logCalls.push(args);
            if (options.logThrows) throw new Error("log ingest failed");
            return { status: "accepted", count: args.entries.length };
          },
        }),
      }),
    });

    const emit = async (event: ConnectorTelemetryEvent) => {
      pendingEvent = event;
      return await backend.action(makeFunctionReference<"action">("harness:emit"), {});
    };
    return { emit, grants, metricCalls, logCalls };
  };

  test("emits both metrics and logs under one ephemeral holder with scoped grants and revokes in finally", async () => {
    const { emit, grants, metricCalls, logCalls } = startHarness(HARNESS_DEFAULTS);
    await emit(SAMPLE_INVOCATION);

    expect(metricCalls).toHaveLength(1);
    expect(logCalls).toHaveLength(1);
    const metricCall = Schema.decodeUnknownSync(MetricCallSchema)(Option.getOrThrow(Arr.head(metricCalls)));
    const logCall = Schema.decodeUnknownSync(LogCallSchema)(Option.getOrThrow(Arr.head(logCalls)));

    const holder = metricCall.caller.holder;
    expect(holder.startsWith("organization:connector-telemetry:")).toBe(true);
    expect(logCall.caller.holder).toBe(holder);
    expect(metricCall.id).toBe("connectors");
    expect(metricCall.metrics.map(({ name }) => name)).toEqual([CONNECTOR_INVOCATION_COUNT_METRIC, CONNECTOR_INVOCATION_DURATION_METRIC]);
    const sample = Option.getOrThrow(Arr.head(Option.getOrThrow(Arr.head(metricCall.metrics)).samples));
    expect(sample.attributes).toEqual({
      organization: ORGANIZATION,
      surface: "on",
      connector: "github",
      provider: "git-host",
      resource: "repository",
      action: "get",
      caller_kind: "person",
      source: "default",
      outcome: "answered",
    });

    expect(logCall.id).toBe("connectors/github");
    const entry = Option.getOrThrow(Arr.head(logCall.entries));
    expect(entry.severity).toBe("info");
    expect(entry.body).toContain("connector on git-host.repository.get on github (answered) in 42ms");
    expect(entry.attributes).toMatchObject({ organization: ORGANIZATION, kind: "invocation", connector: "github", outcome: "answered" });

    expect(grants).toEqual([
      {
        holder,
        grants: [
          { resourceType: "metric", instance: "connectors", permission: "ingest" },
          { resourceType: "log", instance: "connectors/github", permission: "ingest" },
        ],
      },
      { holder, grants: [] },
    ]);
  });

  test("supports metric-only observability connections (respecting enabled resources)", async () => {
    const { emit, grants, metricCalls, logCalls } = startHarness({
      ...HARNESS_DEFAULTS,
      attachedRows: [{ connection: "c1", resources: [{ provider: "observability", resourceType: "metric" }] }],
    });
    await emit(SAMPLE_INVOCATION);

    expect(metricCalls).toHaveLength(1);
    expect(logCalls).toHaveLength(0);
    expect(grants).toHaveLength(2);
    expect(Option.getOrThrow(Arr.head(grants)).grants).toEqual([{ resourceType: "metric", instance: "connectors", permission: "ingest" }]);
    expect(Option.getOrThrow(Arr.get(grants, 1)).grants).toEqual([]);
  });

  test("supports log-only observability connections (respecting enabled resources)", async () => {
    const { emit, grants, metricCalls, logCalls } = startHarness({
      ...HARNESS_DEFAULTS,
      attachedRows: [{ connection: "c1", resources: [{ provider: "observability", resourceType: "log" }] }],
    });
    await emit(SAMPLE_INVOCATION);

    expect(metricCalls).toHaveLength(0);
    expect(logCalls).toHaveLength(1);
    expect(grants).toHaveLength(2);
    expect(Option.getOrThrow(Arr.head(grants)).grants).toEqual([{ resourceType: "log", instance: "connectors/github", permission: "ingest" }]);
    expect(Option.getOrThrow(Arr.get(grants, 1)).grants).toEqual([]);
  });

  test("enforces all 3 recursion-prevention layers", async () => {
    const { emit, grants, metricCalls, logCalls } = startHarness(HARNESS_DEFAULTS);

    // Layer 1: provider === "observability"
    await emit({ ...SAMPLE_INVOCATION, provider: "observability", resource: "metric", action: "ingestBatch" });
    // Layer 2a: target connector mount implements observability (even when calling another provider)
    await emit({ ...SAMPLE_INVOCATION, connectorMount: "multiObs", connectorSystem: "multi-obs" });
    // Layer 2b: target connector mount is the chosen observability connector itself
    await emit({
      kind: "signin",
      operation: "startSignIn",
      connectorSystem: "obs-primary",
      connectorMount: "obsPrimary",
      method: "credential",
      outcome: "completed",
      durationMs: 12,
      maybeCallerHolder: Option.some("account:owner"),
      maybeReason: Option.none(),
    });
    // Layer 3: caller holder starts with any telemetry holder prefix
    for (const holder of ["organization:connector-telemetry:abc", "organization:workflow-telemetry:def", "ci-telemetry:ghi"]) {
      await emit({ ...SAMPLE_INVOCATION, callerHolder: holder });
    }

    expect(grants).toEqual([]);
    expect(metricCalls).toEqual([]);
    expect(logCalls).toEqual([]);
  });

  test("fails open when metric or log ingest throws and still revokes grants", async () => {
    const metricFails = startHarness({ ...HARNESS_DEFAULTS, metricThrows: true });
    await expect(metricFails.emit(SAMPLE_INVOCATION)).resolves.toBeNull();
    expect(metricFails.metricCalls).toHaveLength(1);
    expect(metricFails.logCalls).toHaveLength(1);
    expect(Option.getOrThrow(Arr.get(metricFails.grants, 1)).grants).toEqual([]);

    const bothFail = startHarness({ ...HARNESS_DEFAULTS, metricThrows: true, logThrows: true });
    await expect(bothFail.emit(SAMPLE_INVOCATION)).resolves.toBeNull();
    expect(bothFail.metricCalls).toHaveLength(1);
    expect(bothFail.logCalls).toHaveLength(1);
    expect(Option.getOrThrow(Arr.get(bothFail.grants, 1)).grants).toEqual([]);
  });

  test("fails open with zero grant mutations when no active observability connection exists", async () => {
    const { emit, grants, metricCalls, logCalls } = startHarness({ ...HARNESS_DEFAULTS, attachedRows: [] });
    await expect(emit(SAMPLE_INVOCATION)).resolves.toBeNull();
    expect(grants).toEqual([]);
    expect(metricCalls).toEqual([]);
    expect(logCalls).toEqual([]);
  });
});

describe("end-to-end connector instrumentation via connectorFunctions", () => {
  beforeEach(() => {
    process.env["CONNECTION_KEY"] = `1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
    process.env[GITHUB_OWNER_ID_VARIABLE] = "1001";
    process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
  });

  afterEach(() => {
    delete process.env["CONNECTION_KEY"];
    delete process.env[GITHUB_OWNER_ID_VARIABLE];
    delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
  });

  test("emits metrics and logs for on, sign-in, passkey/setup steps, and reconcileDeclaredResources", async () => {
    const metricCalls: Array<typeof MetricCallSchema.Type> = [];
    const logCalls: Array<typeof LogCallSchema.Type> = [];
    let configuredPasskeyKey = "";

    const git = resourceProvider(gitHost);
    const declaredRepo = git.resource("repository", { connector: declareConnector(GITHUB_CONNECTOR), id: "jive-sh/org" });
    const installed = [GITHUB_CONNECTOR, OBS_PRIMARY];

    const functions = connectorFunctions({
      ...CONNECTOR_DEFAULTS,
      organization: ORGANIZATION,
      installed,
      components: componentsGeneric(),
      declaredResources: [declaredRepo],
    });

    const app = convexTest(
      defineSchema({
        ...connectorCliTables,
        ...resourceTables,
        ...keyTables,
        ...computeLauncherTables,
        ...sessionSyncTables,
        ...teamTables,
      }),
      {
        "/convex/_generated/api.js": async () => ({}),
        "/convex/connectors.ts": async () => functions,
        "/convex/keys.ts": async () => keyFunctionsWith({ organization: ORGANIZATION, module: "keys", workerPasskeyRpIds: {} }),
        "/convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
        "/convex/teams.ts": async () =>
          teamFunctions({
            organization: ORGANIZATION,
            policy: createTeamPolicy(ORGANIZATION, []),
            connectors: [],
            components: {},
          }),
      },
    );

    const repoResourceSchema = {
      name: "repository",
      module: "repositories",
      label: "Repositories",
      description: "Git repositories",
      permissions: ["read", "administer"],
      requires: { create: "administer", get: "read", list: "read", update: "administer", remove: "administer" },
      spec: { type: "object", value: {} },
      resource: { type: "object", value: {} },
      changes: { type: "object", value: {} },
      parent: { type: "object", value: {} },
      operations: [],
    };
    const startedDevice = {
      status: "started",
      requestId: "req-gh-1",
      verificationUrl: "https://github.com/login/device",
      userCode: "SECRET-CODE-9999",
      expiresAt: 1_900_000_000_000,
      pollAfterMs: 5000,
    };

    app.registerComponent("github", defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: async () => [{ provider: "git-host", type: "repository", permissions: ["read", "administer"] }] }),
        schema: queryGeneric({ args: {}, handler: async () => [{ provider: "git-host", resourceTypes: [repoResourceSchema] }] }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: async () => [
            {
              connection: "gh-1",
              account: { id: "1", name: "jive-bot" },
              setup: [
                {
                  _tag: "OrganizationSshKey",
                  step: "ssh",
                  keyTitle: "Jive",
                  instructions: "Add SSH key",
                  canAutomate: true,
                  completedAt: 1_700_000_000_000,
                },
              ],
            },
          ],
        }),
        allow: mutationGeneric({
          args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.array(v.any()) },
          handler: async () => {},
        }),
        configurePasskeySigner: mutationGeneric({
          args: { organization: v.string(), signer: v.string(), key: v.string() },
          handler: async (_ctx, args) => {
            configuredPasskeyKey = args.key;
          },
        }),
        completeSetupStep: actionGeneric({
          args: { connection: v.string(), organization: v.string(), step: v.string(), sshPublicKey: v.optional(v.string()) },
          handler: async () => ({ status: "completed" }),
        }),
        startSetupStep: actionGeneric({
          args: { connection: v.string(), organization: v.string(), step: v.string(), sshPublicKey: v.optional(v.string()) },
          handler: async () => ({
            status: "waiting",
            requestId: "setup-req-1",
            step: {
              kind: "device-code",
              verificationUrl: "https://github.com/login/device",
              userCode: "SETUP-SECRET-1234",
              expiresAt: 1_900_000_000_000,
              pollAfterMs: 5000,
            },
          }),
        }),
        pollSetupStep: actionGeneric({
          args: { connection: v.string(), organization: v.string(), step: v.string(), requestId: v.string(), sshPublicKey: v.optional(v.string()) },
          handler: async () => ({ status: "completed" }),
        }),
      }),
      "/convex/deviceSignIn.ts": async () => ({
        start: actionGeneric({
          args: { organization: v.string(), owner: v.string() },
          handler: async () => startedDevice,
        }),
        poll: actionGeneric({
          args: { owner: v.string(), requestId: v.string(), organization: v.string(), uses: v.array(v.any()) },
          handler: async () => ({ status: "pending", pollAfterMs: 5000 }),
        }),
        present: queryGeneric({
          args: { owner: v.string(), organization: v.string(), requestId: v.string() },
          handler: async () => startedDevice,
        }),
      }),
      "/convex/repositories.ts": async () => ({
        get: actionGeneric({
          args: { connection: v.string(), caller: v.any(), id: v.string() },
          handler: async (_ctx, args) => ({
            status: "found",
            resource: { id: args.id, immutableId: "42", requireSignedCommits: false },
          }),
        }),
        update: actionGeneric({
          args: { connection: v.string(), caller: v.any(), id: v.string(), changes: v.any() },
          handler: async () => ({ status: "ready", resource: { requireSignedCommits: true } }),
        }),
      }),
    });

    app.registerComponent("obsPrimary", defineSchema({}), {
      "/convex/_generated/api.js": async () => ({}),
      "/convex/connection.ts": async () => ({
        types: queryGeneric({
          args: {},
          handler: async () => [
            { provider: "observability", type: "metric" },
            { provider: "observability", type: "log" },
          ],
        }),
        schema: queryGeneric({
          args: {},
          handler: async () => [
            {
              provider: "observability",
              resourceTypes: [
                { name: "metric", module: "metrics", operations: [{ name: "ingestBatch", requires: "ingest" }] },
                { name: "log", module: "logs", operations: [{ name: "ingest", requires: "ingest" }] },
              ],
            },
          ],
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: async () => [{ connection: "obs-1", account: { id: "obs-acct-1", name: "Maple" } }],
        }),
        allow: mutationGeneric({
          args: { organization: v.string(), connection: v.string(), holder: v.string(), grants: v.array(v.any()) },
          handler: async () => {},
        }),
      }),
      "/convex/metrics.ts": async () => ({
        ingestBatch: actionGeneric({
          args: { connection: v.string(), caller: v.any(), id: v.string(), metrics: v.array(v.any()) },
          handler: async (_ctx, args) => {
            metricCalls.push(Schema.decodeUnknownSync(MetricCallSchema)(args));
            return { status: "accepted", count: args.metrics.length };
          },
        }),
      }),
      "/convex/logs.ts": async () => ({
        ingest: actionGeneric({
          args: { connection: v.string(), caller: v.any(), id: v.string(), entries: v.array(v.any()) },
          handler: async (_ctx, args) => {
            logCalls.push(Schema.decodeUnknownSync(LogCallSchema)(args));
            return { status: "accepted", count: args.entries.length };
          },
        }),
      }),
    });

    const ownerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "account-owner",
      isAdmin: true,
    });
    await app.action(makeFunctionReference<"action">("keys:initialize"), {});
    await app.action(makeFunctionReference<"action">("keys:createPasskey"), { rpId: "github.com", sessionToken: ownerToken });

    // 1. connectors:on
    const onAnswer = await app.action(makeFunctionReference<"action">("connectors:on"), {
      provider: "git-host",
      resource: "repository",
      action: "get",
      args: { id: "jive-sh/org" },
      sessionToken: ownerToken,
    });
    expect(onAnswer).toMatchObject({ status: "answered" });

    // 2. startSignIn + pollSignIn
    const startSignInAnswer = await app.action(makeFunctionReference<"action">("connectors:startSignIn"), {
      mount: "github",
      inputs: {},
      sessionToken: ownerToken,
    });
    expect(startSignInAnswer).toMatchObject({ status: "waiting", requestId: "req-gh-1" });
    const pollSignInAnswer = await app.action(makeFunctionReference<"action">("connectors:pollSignIn"), {
      mount: "github",
      requestId: "req-gh-1",
      sessionToken: ownerToken,
    });
    expect(pollSignInAnswer).toMatchObject({ status: "waiting", requestId: "req-gh-1" });

    // 3. passkey / setup steps: configurePasskeySigners, signPasskey, completeSetupStep, startSetupStep, pollSetupStep
    const configured = await app.action(makeFunctionReference<"action">("connectors:configurePasskeySigners"), {});
    expect(configured).toEqual({ configured: ["github"], skipped: [] });
    expect(configuredPasskeyKey.length).toBeGreaterThan(0);

    await app.action(makeFunctionReference<"action">("connectors:signPasskey"), {
      key: configuredPasskeyKey,
      rpId: "github.com",
      signedBytes: await assertionFor("github.com"),
    });
    expect(
      await app.action(makeFunctionReference<"action">("connectors:completeSetupStep"), {
        connectionId: "github:gh-1",
        step: "ssh",
        sessionToken: ownerToken,
      }),
    ).toEqual({ status: "completed" });
    expect(
      await app.action(makeFunctionReference<"action">("connectors:startSetupStep"), {
        connectionId: "github:gh-1",
        step: "ssh",
        sessionToken: ownerToken,
      }),
    ).toMatchObject({ status: "waiting" });
    expect(
      await app.action(makeFunctionReference<"action">("connectors:pollSetupStep"), {
        connectionId: "github:gh-1",
        step: "ssh",
        requestId: "setup-req-1",
        sessionToken: ownerToken,
      }),
    ).toEqual({ status: "completed" });

    // 4. reconcileDeclaredResources
    const reconciled = await app.action(makeFunctionReference<"action">("connectors:reconcileDeclaredResources"), {});
    expect(reconciled).toEqual({ applied: 1, alreadyEnabled: 0, skipped: 0, warnings: [] });

    // Verify all 4 metric families and log stream emissions occurred with zero secret leakage.
    const metricNames = metricCalls.flatMap((call) => call.metrics.map(({ name }) => name));
    expect(metricNames).toContain(CONNECTOR_INVOCATION_COUNT_METRIC);
    expect(metricNames).toContain(CONNECTOR_INVOCATION_DURATION_METRIC);
    expect(metricNames).toContain(CONNECTOR_SIGNIN_COUNT_METRIC);
    expect(metricNames).toContain(CONNECTOR_SIGNIN_DURATION_METRIC);
    expect(metricNames).toContain(CONNECTOR_SETUP_STEP_COUNT_METRIC);
    expect(metricNames).toContain(CONNECTOR_SETUP_STEP_DURATION_METRIC);
    expect(metricNames).toContain(CONNECTOR_RECONCILE_COUNT_METRIC);

    expect(logCalls.length).toBeGreaterThanOrEqual(9);
    for (const logCall of logCalls) {
      expect(logCall.id).toBe("connectors/github");
    }

    const serializedTelemetry = JSON.stringify({ metricCalls, logCalls });
    expect(serializedTelemetry).not.toContain(ownerToken);
    expect(serializedTelemetry).not.toContain(configuredPasskeyKey);
    expect(serializedTelemetry).not.toContain("SECRET-CODE-9999");
    expect(serializedTelemetry).not.toContain("SETUP-SECRET-1234");
  });
});
