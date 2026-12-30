import { describe, expect, test } from "bun:test";
import {
  TaskSchema,
  Workflow,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workflowAdmissionTables,
  type DeliverResourceEventResult,
  type ResourceEventEnvelope,
} from "@jive-sh/workflow-platform";
import { actionGeneric, componentsGeneric, defineSchema, httpRouter, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import { readFileSync } from "node:fs";
import path from "node:path";
import { webhookReceiveArgs } from "jive-abstract-connector";
import {
  CONNECTOR_EVENTS_CONNECTION_ID_HEADER,
  CONNECTOR_EVENTS_HTTP_DEFAULTS,
  connectorEventsHttpPath,
  dispatchResourceEvents,
  installConnectorEventsHttp,
  type DeliverResourceEventArgs,
} from "../app/connectors/events";
import type { InstalledConnector } from "../app/connectors/inventory";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { workflowFunctions } from "../app/workflows/functions";
import { platformModules, platformSchema } from "./platform-component";

const ORGANIZATION = "acme";

const noopStep = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const reviewWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "itemReview",
  task: TaskSchema.make({
    fields: Schema.Struct({
      itemId: Schema.String,
      title: Schema.String,
    }),
  }),
  resources: {
    source: { provider: "tracker", type: "board", permissions: ["read"] },
  },
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: {
    opened: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "task",
      maybeSource: Option.some({ resource: "source", eventTypes: ["item.opened"] }),
      maybeMapEvent: Option.some((event) => {
        const title = event.payload["title"];
        const itemId = event.payload["itemId"];
        if (typeof title !== "string" || typeof itemId !== "string") return Option.none();
        if (event.payload["draft"] === true) return Option.none();
        return Option.some({ itemId, title });
      }),
    },
  },
  steps: (steps) => ({
    process: steps.code(noopStep),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "opened" }, to: { step: "process" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "process", endState: "done" }, to: { end: "done" } },
  ],
});

const auditWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "itemAudit",
  task: TaskSchema.make({
    fields: Schema.Struct({
      itemId: Schema.String,
    }),
  }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: {
    opened: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "task",
      maybeSource: Option.some({ resource: "tracker.board", eventTypes: ["item.opened"] }),
    },
    manual: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "task",
    },
  },
  steps: (steps) => ({
    record: steps.code(noopStep),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "opened" }, to: { step: "record" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "manual" }, to: { step: "record" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "record", endState: "done" }, to: { end: "done" } },
  ],
});

const otherWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "otherEvents",
  task: TaskSchema.make({
    fields: Schema.Struct({
      name: Schema.String,
    }),
  }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: {
    closed: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "task",
      maybeSource: Option.some({ resource: "tracker.board", eventTypes: ["item.closed"] }),
    },
  },
  steps: (steps) => ({
    finish: steps.code(noopStep),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "closed" }, to: { step: "finish" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "finish", endState: "done" }, to: { end: "done" } },
  ],
});

const makeIngressConnector = (mount: string, maxBodyBytes = 1_048_576): InstalledConnector => ({
  mount,
  identity: {
    system: mount,
    name: `Connector ${mount}`,
    signIn: { _tag: "NotOffered" },
    reach: "account",
    passkeySites: [],
    webhookIngress: {
      connector: mount,
      edgeVerify: { kind: "ip-allowlist-static", cidrs: ["192.0.2.0/24"] },
      routingKey: { from: "header", name: "x-routing-key" },
      deliveryId: { from: "header", name: "x-delivery-id" },
      maxBodyBytes,
    },
  },
  requestedResources: false,
  modelGroups: false,
  movesFrom: [],
});

const makePlainConnector = (mount: string): InstalledConnector => ({
  mount,
  identity: {
    system: mount,
    name: `Connector ${mount}`,
    signIn: { _tag: "NotOffered" },
    reach: "account",
    passkeySites: [],
  },
  requestedResources: false,
  modelGroups: false,
  movesFrom: [],
});

const deliverResourceEventRef = makeFunctionReference<"mutation", DeliverResourceEventArgs, DeliverResourceEventResult>("workflows:deliverResourceEvent");
const registerWorkflowsRef = makeFunctionReference<"action", Record<string, never>, unknown>("workflows:register");
const workflowCountsRef = makeFunctionReference<
  "query",
  { readonly workflow: string },
  { readonly lines: ReadonlyArray<{ readonly line: string; readonly tasks: number }> }
>("workflows:counts");

interface ReceiveCall {
  readonly organization: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly maybeConnectionId: Option.Option<string>;
  readonly maybeSecret: Option.Option<string>;
}

const ReceiveArgsSchema = Schema.Struct({
  organization: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
  connectionId: Schema.OptionFromOptionalKey(Schema.String),
  secret: Schema.OptionFromOptionalKey(Schema.String),
});

interface HarnessOptions {
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly maybeMounts: Option.Option<ReadonlyArray<string>>;
  readonly maybeSecretForMount: (mount: string) => Option.Option<string>;
  readonly maxBodyBytes: number;
  readonly bindSource: boolean;
  readonly receiveHandler: (call: ReceiveCall) => unknown;
}

const HARNESS_DEFAULTS: HarnessOptions = {
  installed: [makeIngressConnector("tracker"), makePlainConnector("storage")],
  maybeMounts: Option.none(),
  maybeSecretForMount: () => Option.none(),
  maxBodyBytes: 1_048_576,
  bindSource: true,
  receiveHandler: () => ({ status: "ignored", reason: "unhandled" }),
};

const setupHarness = async (options: HarnessOptions = HARNESS_DEFAULTS) => {
  const receiveCalls: Array<ReceiveCall> = [];
  const workflows = [reviewWorkflow, auditWorkflow, otherWorkflow];
  const workflowNames = workflows.map((workflow) => workflow.name);
  const components = componentsGeneric();

  const workflowsMod = workflowFunctions({
    workflowNames,
    workflows,
    components,
    workerModelResources: {},
    connectors: { organization: ORGANIZATION, installed: options.installed },
    otherUses: [],
  });

  const http = httpRouter();
  const registeredPaths = installConnectorEventsHttp(http, {
    ...CONNECTOR_EVENTS_HTTP_DEFAULTS,
    organization: ORGANIZATION,
    installed: options.installed,
    components,
    workflows,
    deliverResourceEvent: deliverResourceEventRef,
    maybeMounts: options.maybeMounts,
    maybeSecretForMount: options.maybeSecretForMount,
    maxBodyBytes: options.maxBodyBytes,
  });

  const app = convexTest(
    defineSchema({
      ...resourceTables,
      ...computeLauncherTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflows.ts": () => Promise.resolve(workflowsMod),
      "./convex/http.ts": () => Promise.resolve({ default: http }),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization: ORGANIZATION,
            policy: createTeamPolicy(ORGANIZATION, []),
            connectors: [],
            components: {},
          }),
        ),
    },
  );

  for (const name of workflowNames) {
    app.registerComponent(name, platformSchema, platformModules);
  }

  for (const connector of options.installed) {
    app.registerComponent(connector.mount, defineSchema({}), {
      [`./${connector.mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${connector.mount}/connection.ts`]: () =>
        Promise.resolve({
          types: queryGeneric({
            args: {},
            handler: () => [{ provider: "tracker", type: "board", permissions: ["read"] }],
          }),
          forOrganization: queryGeneric({
            args: { organization: v.string() },
            handler: (_ctx, args) => (args.organization === ORGANIZATION ? [{ connection: "conn-1", account: { id: "acct-1", name: "Main" } }] : []),
          }),
          allow: mutationGeneric({ args: {}, handler: () => ({ status: "allowed" }) }),
        }),
      [`./${connector.mount}/events.ts`]: () =>
        Promise.resolve({
          receive: actionGeneric({
            args: webhookReceiveArgs,
            handler: (_ctx, rawArgs) => {
              const decoded = Schema.decodeUnknownSync(ReceiveArgsSchema)(rawArgs);
              const call: ReceiveCall = {
                organization: decoded.organization,
                headers: decoded.headers,
                body: decoded.body,
                maybeConnectionId: decoded.connectionId,
                maybeSecret: decoded.secret,
              };
              receiveCalls.push(call);
              return options.receiveHandler(call);
            },
          }),
        }),
    });
  }

  if (options.bindSource) {
    await app.run(async ({ db }) => {
      await db.insert("resourceBindings", {
        workflow: "itemReview",
        resource: "source",
        provider: "tracker",
        type: "board",
        connection: "tracker:conn-1",
        instance: "board-42",
      });
    });
  }

  await app.action(registerWorkflowsRef, {});

  const taskCount = async (workflow: string): Promise<number> => {
    const counts = await app.query(workflowCountsRef, { workflow });
    return counts.lines.reduce((sum, line) => sum + line.tasks, 0);
  };

  return { app, registeredPaths, receiveCalls, taskCount };
};

interface EventOverrides {
  readonly maybeProvider: Option.Option<string>;
  readonly maybeResourceType: Option.Option<string>;
  readonly maybeInstance: Option.Option<string>;
  readonly maybeEventType: Option.Option<string>;
  readonly maybeEventId: Option.Option<string>;
  readonly maybeOccurredAt: Option.Option<number>;
  readonly maybePayload: Option.Option<Readonly<Record<string, unknown>>>;
}

const EVENT_OVERRIDES_DEFAULTS: EventOverrides = {
  maybeProvider: Option.none(),
  maybeResourceType: Option.none(),
  maybeInstance: Option.none(),
  maybeEventType: Option.none(),
  maybeEventId: Option.none(),
  maybeOccurredAt: Option.none(),
  maybePayload: Option.none(),
};

const makeEvent = (overrides: EventOverrides = EVENT_OVERRIDES_DEFAULTS): ResourceEventEnvelope => ({
  provider: Option.getOrElse(overrides.maybeProvider, () => "tracker"),
  resourceType: Option.getOrElse(overrides.maybeResourceType, () => "board"),
  instance: Option.getOrElse(overrides.maybeInstance, () => "board-42"),
  eventType: Option.getOrElse(overrides.maybeEventType, () => "item.opened"),
  eventId: Option.getOrElse(overrides.maybeEventId, () => "evt-001"),
  occurredAt: Option.getOrElse(overrides.maybeOccurredAt, () => 1_700_000_000_000),
  payload: Option.getOrElse(overrides.maybePayload, () => ({ itemId: "item-1", title: "Fix issue" })),
});

describe("connectorEventsHttpPath", () => {
  test("builds the canonical webhook path for any connector mount", () => {
    expect(connectorEventsHttpPath("tracker")).toBe("/connectors/tracker/webhook");
    expect(connectorEventsHttpPath("sourceHost")).toBe("/connectors/sourceHost/webhook");
  });
});

describe("installConnectorEventsHttp", () => {
  test("registers POST routes only for installed connectors declaring webhookIngress by default", async () => {
    const { app, registeredPaths, receiveCalls } = await setupHarness();
    expect(registeredPaths).toEqual(["/connectors/tracker/webhook"]);

    const storageResponse = await app.fetch("/connectors/storage/webhook", { method: "POST", body: "{}" });
    expect(storageResponse.status).toBe(404);
    expect(receiveCalls).toHaveLength(0);
  });

  test("supports an explicit mount list and rejects invalid configuration", () => {
    const installed = [makeIngressConnector("tracker"), makePlainConnector("storage")];
    const http = httpRouter();
    const paths = installConnectorEventsHttp(http, {
      ...CONNECTOR_EVENTS_HTTP_DEFAULTS,
      organization: ORGANIZATION,
      installed,
      components: componentsGeneric(),
      workflows: [reviewWorkflow],
      deliverResourceEvent: deliverResourceEventRef,
      maybeMounts: Option.some(["storage"]),
    });
    expect(paths).toEqual(["/connectors/storage/webhook"]);

    expect(() =>
      installConnectorEventsHttp(httpRouter(), {
        ...CONNECTOR_EVENTS_HTTP_DEFAULTS,
        organization: ORGANIZATION,
        installed,
        components: componentsGeneric(),
        workflows: [],
        deliverResourceEvent: deliverResourceEventRef,
        maybeMounts: Option.some(["unknown"]),
      }),
    ).toThrow("unknown is no connector this organization installs");

    expect(() =>
      installConnectorEventsHttp(httpRouter(), {
        ...CONNECTOR_EVENTS_HTTP_DEFAULTS,
        organization: ORGANIZATION,
        installed,
        components: componentsGeneric(),
        workflows: [],
        deliverResourceEvent: deliverResourceEventRef,
        maybeMounts: Option.some(["tracker", "tracker"]),
      }),
    ).toThrow("listed more than once");

    expect(() =>
      installConnectorEventsHttp(httpRouter(), {
        ...CONNECTOR_EVENTS_HTTP_DEFAULTS,
        organization: ORGANIZATION,
        installed,
        components: componentsGeneric(),
        workflows: [],
        deliverResourceEvent: deliverResourceEventRef,
        maxBodyBytes: 0,
      }),
    ).toThrow("maxBodyBytes must be a positive integer");
  });

  test("rejects oversized webhook bodies with 413 without calling events:receive or creating tasks", async () => {
    const { app, receiveCalls, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      maxBodyBytes: 32,
      receiveHandler: () => ({ status: "received", events: [makeEvent()] }),
    });

    const byContentLength = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      headers: { "content-length": "33" },
      body: "{}",
    });
    expect(byContentLength.status).toBe(413);
    expect(await byContentLength.json()).toEqual({ status: "refused", reason: "Webhook payload is too large." });

    const byActualBytes = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: "x".repeat(33),
    });
    expect(byActualBytes.status).toBe(413);

    const exactLimit = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: "x".repeat(32),
    });
    expect(exactLimit.status).toBe(200);
    expect(receiveCalls).toHaveLength(1);
    expect(await taskCount("itemReview")).toBe(1);
  });

  test("enforces a connector's stricter webhookIngress.maxBodyBytes cap", async () => {
    const { app, receiveCalls } = await setupHarness({
      ...HARNESS_DEFAULTS,
      installed: [makeIngressConnector("tracker", 16)],
      maxBodyBytes: 1_048_576,
      receiveHandler: () => ({ status: "ignored", reason: "ok" }),
    });

    const tooLarge = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: "x".repeat(17),
    });
    expect(tooLarge.status).toBe(413);
    expect(receiveCalls).toHaveLength(0);
  });

  test("returns 401 without leaking secrets or creating tasks when connector refuses the webhook", async () => {
    const { app, receiveCalls, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      maybeSecretForMount: (mount) => (mount === "tracker" ? Option.some("whsec_super_secret") : Option.none()),
      receiveHandler: () => ({ status: "refused", reason: "signature mismatch against whsec_super_secret" }),
    });

    const response = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      headers: { "X-Signature": "bad", [CONNECTOR_EVENTS_CONNECTION_ID_HEADER]: "conn-1" },
      body: JSON.stringify({ event: "test" }),
    });

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body).toEqual({ status: "refused", reason: "Webhook delivery refused." });
    expect(JSON.stringify(body)).not.toContain("whsec_super_secret");
    expect(receiveCalls).toEqual([
      {
        organization: ORGANIZATION,
        headers: expect.objectContaining({
          "x-signature": "bad",
          [CONNECTOR_EVENTS_CONNECTION_ID_HEADER]: "conn-1",
        }),
        body: JSON.stringify({ event: "test" }),
        maybeConnectionId: Option.some("conn-1"),
        maybeSecret: Option.some("whsec_super_secret"),
      },
    ]);
    expect(await taskCount("itemReview")).toBe(0);
    expect(await taskCount("itemAudit")).toBe(0);
  });

  test("returns 200 and creates 0 tasks when connector ignores the webhook", async () => {
    const { app, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      receiveHandler: () => ({ status: "ignored", reason: "ping" }),
    });

    const response = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: JSON.stringify({ ping: true }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ignored", reason: "ping" });
    expect(await taskCount("itemReview")).toBe(0);
    expect(await taskCount("itemAudit")).toBe(0);
  });

  test("routes matching events to workflows, deduplicates replays by eventId, and skips non-matching workflows", async () => {
    const event = makeEvent();
    const { app, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      receiveHandler: () => ({ status: "received", events: [event] }),
    });

    const first = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Delivery-Id": "evt-001" },
      body: JSON.stringify({ ok: true }),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      status: "received",
      delivered: 2,
      duplicates: 0,
      ignored: 0,
      refused: 0,
    });
    expect(await taskCount("itemReview")).toBe(1);
    expect(await taskCount("itemAudit")).toBe(1);
    expect(await taskCount("otherEvents")).toBe(0);

    // Replaying the exact same eventId deduplicates atomically without creating second tasks.
    const replay = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Delivery-Id": "evt-001" },
      body: JSON.stringify({ ok: true }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      status: "received",
      delivered: 0,
      duplicates: 2,
      ignored: 0,
      refused: 0,
    });
    expect(await taskCount("itemReview")).toBe(1);
    expect(await taskCount("itemAudit")).toBe(1);
    expect(await taskCount("otherEvents")).toBe(0);
  });

  test("does not trigger workflows for non-matching event types, providers, or mapper-ignored payloads", async () => {
    const unmatchedType = makeEvent({
      ...EVENT_OVERRIDES_DEFAULTS,
      maybeEventId: Option.some("evt-unmatched-type"),
      maybeEventType: Option.some("item.deleted"),
    });
    const unmatchedProvider = makeEvent({
      ...EVENT_OVERRIDES_DEFAULTS,
      maybeEventId: Option.some("evt-unmatched-provider"),
      maybeProvider: Option.some("other-provider"),
    });
    const draftPayload = makeEvent({
      ...EVENT_OVERRIDES_DEFAULTS,
      maybeEventId: Option.some("evt-draft"),
      maybePayload: Option.some({ itemId: "item-2", title: "WIP", draft: true }),
    });

    const { app, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      receiveHandler: () => ({ status: "received", events: [unmatchedType, unmatchedProvider, draftPayload] }),
    });

    const response = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(200);
    // unmatchedType -> ignored (no match), unmatchedProvider -> ignored (no match),
    // draftPayload -> itemReview mapper returns Option.none() (ignored), itemAudit starts 1 task (delivered).
    expect(await response.json()).toEqual({
      status: "received",
      delivered: 1,
      duplicates: 0,
      ignored: 3,
      refused: 0,
    });
    expect(await taskCount("itemReview")).toBe(0);
    expect(await taskCount("itemAudit")).toBe(1);
    expect(await taskCount("otherEvents")).toBe(0);
  });

  test("reports refused deliveries when a matching workflow has unbound resources", async () => {
    const { app, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      bindSource: false,
      receiveHandler: () => ({ status: "received", events: [makeEvent({ ...EVENT_OVERRIDES_DEFAULTS, maybeEventId: Option.some("evt-unbound") })] }),
    });

    const response = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "received",
      delivered: 1,
      duplicates: 0,
      ignored: 0,
      refused: 1,
    });
    expect(await taskCount("itemReview")).toBe(0);
    expect(await taskCount("itemAudit")).toBe(1);
  });

  test("returns 502 when connector events:receive returns an invalid payload shape", async () => {
    const { app, taskCount } = await setupHarness({
      ...HARNESS_DEFAULTS,
      receiveHandler: () => ({ unexpected: true }),
    });

    const response = await app.fetch("/connectors/tracker/webhook", {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ status: "refused", reason: "Invalid connector webhook response." });
    expect(await taskCount("itemReview")).toBe(0);
  });
});

describe("dispatchResourceEvents", () => {
  test("tallies delivered, duplicate, ignored, and refused outcomes across workflows", async () => {
    const calls: Array<DeliverResourceEventArgs> = [];
    const results: Array<DeliverResourceEventResult> = [
      { status: "started", taskId: "t-1" },
      { status: "duplicate", taskId: "t-2" },
      { status: "ignored" },
      { status: "refused", reason: "unbound" },
    ];
    let index = 0;

    const fakeCtx = {
      runMutation: (_ref: unknown, args: DeliverResourceEventArgs): Promise<DeliverResourceEventResult> => {
        calls.push(args);
        const current = Option.getOrThrow(Option.fromUndefinedOr(results[index]));
        index += 1;
        return Promise.resolve(current);
      },
    };

    const summary = await dispatchResourceEvents(fakeCtx, {
      workflows: [reviewWorkflow, auditWorkflow, otherWorkflow],
      deliverResourceEventRef,
      events: [
        makeEvent({ ...EVENT_OVERRIDES_DEFAULTS, maybeEventId: Option.some("e-1") }),
        makeEvent({ ...EVENT_OVERRIDES_DEFAULTS, maybeEventId: Option.some("e-2") }),
        makeEvent({ ...EVENT_OVERRIDES_DEFAULTS, maybeEventId: Option.some("e-3"), maybeEventType: Option.some("item.unknown") }),
      ],
    });

    expect(calls.map(({ workflow, event, resourceEvent }) => ({ workflow, event, eventId: resourceEvent.eventId }))).toEqual([
      { workflow: "itemReview", event: "opened", eventId: "e-1" },
      { workflow: "itemAudit", event: "opened", eventId: "e-1" },
      { workflow: "itemReview", event: "opened", eventId: "e-2" },
      { workflow: "itemAudit", event: "opened", eventId: "e-2" },
    ]);
    expect(summary).toEqual({
      delivered: 1,
      duplicates: 1,
      ignored: 2,
      refused: 1,
    });
  });

  test("app/connectors/events.ts contains zero provider-specific hardcoding", () => {
    const source = readFileSync(path.resolve(import.meta.dir, "..", "app/connectors/events.ts"), "utf8").toLowerCase();
    for (const forbidden of ["github", "slack", "stripe", "linear"]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
