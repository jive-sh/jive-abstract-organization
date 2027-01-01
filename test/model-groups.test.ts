import { authorizeWorkerSession } from "../app/workflows/person";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  AgentRunner,
  TaskSchema,
  WORKER_ACCESS_DEFAULTS,
  Workflow,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
  type WorkerModelResources,
} from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Schema } from "effect";
import { workflowFunctions, workflowViewFunctions } from "../app/workflows/functions";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";
import { platformModules, platformSchema } from "./platform-component";
import { SYNCED_CALLER_DEFAULTS, isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";
import { signAsServer } from "./worker-server";
import { workflowReferences } from "./workflow-references";

/** The models a workflow's groups name, over the platform's real component: what a member sees of them, what a worker's run takes and what it may ask. */
const workflow = "editing";
const organization = "acme";
const source = { name: "editing-workflow", version: "2.0.0" };
const generator = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const;
const classifier = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const;
const PRIMARY = { resource: "primary", model: "opus" } as const;
const BACKUP = { resource: "backup", model: "opus" } as const;
const JUDGE = { resource: "judge", model: "jev-latest" } as const;
const task = TaskSchema.make({ fields: Schema.Struct({}) });
const body = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;
const definition = (isLocal: boolean) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: workflow,
    maybePackage: Option.some(source),
    task,
    endStates: ["done"],
    budgets: { agents: 3, cpu: 1 },
    resources: { backup: generator, primary: generator, judge: classifier },
    modelGroups: {
      writing: { kind: "agent", choices: [PRIMARY, BACKUP] },
      checking: { kind: "decision", choices: [JUDGE] },
      rewriting: { kind: "agent", choices: [PRIMARY, BACKUP] },
    },
    events: {
      arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
      check: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
      tick: { ...Workflow.EVENT_DEFAULTS, kind: "timer", everyMs: 300_000 },
    },
    steps: (step) => ({
      write: step.agent({
        ...body,
        modelGroup: "writing",
        access: { ...Workflow.NO_ACCESS, services: [AgentRunner.AgentRunner], resources: isLocal ? ["judge"] : [] },
      }),
      check: step.decision({
        ...body,
        modelGroup: "checking",
        activity: { ...Workflow.ACTIVITY_DEFAULTS, title: "Check", description: "Check the text" },
      }),
      timer: step.code(body),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "check" }, to: { step: "check" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
      { ...Workflow.LINE_DEFAULTS, from: { event: "tick" }, to: { step: "timer" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "timer", endState: "done" }, to: { end: "done" } },
    ],
  });
const identity = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "owner",
  maybeDeviceId: Option.some("device"),
  organization,
  isAdmin: true,
});
const legacyWorkerJwt = {
  issuer: "https://api.jive.sh",
  subject: "owner",
  device: "device",
  deviceName: "machine",
  organization,
  purpose: "work",
  workflows: [workflow],
};
const offer = (step = "write", version = source.version) => ({
  steps: [{ workflow, step }],
  modelGroups: true,
  packageVersions: { [workflow]: version },
  leaseMs: 60_000,
});
const resetsAt = Date.UTC(2100, 0, 1);

const Group = Schema.Struct({ active: Schema.Unknown, choices: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)) });
const Activity = Schema.Struct({ modelGroups: Schema.Struct({ writing: Group, checking: Group, rewriting: Group }) });
const Taken = Schema.Struct({ run: Schema.String, task: Schema.Struct({ id: Schema.String }) });
const takenOf = Schema.decodeUnknownSync(Taken);
const refused = expect.objectContaining({ status: "refused" });

const start = async (isLocal: boolean) => {
  const installed = isLocal
    ? []
    : [
        {
          ...PLAIN,
          mount: "provider",
          identity: { system: "fixture", name: "Fixture", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } },
          modelGroups: true,
        },
      ];
  const workflows = [definition(isLocal)];
  const workerModelResources: WorkerModelResources = isLocal ? { [workflow]: ["primary", "backup", "judge"] } : {};
  const components = componentsGeneric();
  const app = convexTest(
    defineSchema({
      ...workerTables,
      ...resourceTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization,
            policy: createTeamPolicy(organization, []),
            connectors: [],
            components: {},
          }),
        ),
      "./convex/workflows.ts": () =>
        Promise.resolve(
          workflowFunctions({
            workflowNames: [workflow],
            workflows,
            components,
            workerModelResources,
            connectors: { organization, installed },
            otherUses: [],
          }),
        ),
      "./convex/workflowView.ts": () => Promise.resolve(workflowViewFunctions({ organization, workflows, components })),
      "./convex/workers.ts": () =>
        Promise.resolve(
          workerFunctions({
            ...WORKER_ACCESS_DEFAULTS,
            maybeAuthorizeSession: Option.some(authorizeWorkerSession()),
            organization,
            module: "workers",
            workerModelResources,
            maybeWorkerScopedPool: Option.none(),
            requirePackageVersionFor: [],
            workflows: workflowReferences,
          }),
        ),
    },
  );
  const component = app.registerComponent<ComponentApi>(workflow, platformSchema, platformModules);
  const capacity = new Map([
    ["one", true],
    ["two", true],
    ["three", true],
  ]);
  const probes: Array<string> = [];
  const calls: Array<string> = [];
  const args = { connection: v.string(), organization: v.string(), id: v.string() };
  /** The first account has used up its week, the second says nothing of its allowance, and the third has the classifier. */
  const windowsOf = new Map<string, unknown>([
    ["one", [{ window: "Weekly", remainingPercent: 0, resetsAt, private: "never return me" }]],
    ["two", NULL],
    ["three", []],
  ]);
  const read = queryGeneric({
    args: { ...args, model: v.string() },
    handler: (_ctx, { connection, id, organization: org, model }) => {
      probes.push(connection);
      const isAllowed = capacity.has(connection) && org === organization;
      if (!isAllowed || (connection === "three" ? id !== JUDGE.model || model !== id : model !== "opus" || id !== "account")) return NULL;
      return {
        available: Option.contains(Option.fromUndefinedOr(capacity.get(connection)), true),
        secret: "never return me",
        ...(connection === "one" ? { plan: "Claude Max" } : {}),
        windows: windowsOf.get(connection),
      };
    },
  });
  if (!isLocal)
    app.registerComponent("provider", defineSchema({}), {
      "./provider/_generated/api.ts": () => Promise.resolve({}),
      "./provider/connection.ts": () =>
        Promise.resolve({
          types: queryGeneric({ args: {}, handler: () => [generator, classifier] }),
          schema: queryGeneric({
            args: {},
            handler: () => [
              {
                provider: "agentic",
                resourceTypes: [
                  {
                    name: "generative-inference",
                    module: "inference",
                    requires: { create: "generate", get: "generate", list: "generate", update: "generate", remove: "generate" },
                    spec: { type: "object", value: {} },
                    operations: [{ name: "generate", requires: "generate", args: {}, idArguments: [] }],
                  },
                ],
              },
              {
                provider: "classifier",
                resourceTypes: [
                  {
                    name: "classifier",
                    module: "classifiers",
                    requires: { create: "classify", get: "classify", list: "classify", update: "classify", remove: "classify" },
                    spec: { type: "object", value: {} },
                    operations: [{ name: "classify", requires: "classify", args: {}, idArguments: [] }],
                  },
                ],
              },
            ],
          }),
          forOrganization: queryGeneric({
            args: { organization: v.string() },
            handler: (_ctx, input) => (input.organization === organization ? ["one", "two", "three"].map((connection) => ({ connection })) : []),
          }),
          allow: mutationGeneric({
            args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) },
            handler: () => NULL,
          }),
        }),
      "./provider/inference.ts": () =>
        Promise.resolve({
          capacity: read,
          generate: actionGeneric({
            args: { ...args, model: v.string() },
            handler: (_ctx, input) => {
              calls.push(input.connection);
              return input.model;
            },
          }),
        }),
      "./provider/classifiers.ts": () =>
        Promise.resolve({
          capacity: read,
          classify: actionGeneric({
            args: { ...args, state: v.any(), questions: v.any() },
            handler: (_ctx, input) => {
              calls.push(input.connection);
              return input.id;
            },
          }),
        }),
    });
  const change = (name: string, more: object): Promise<unknown> => app.mutation(makeFunctionReference<"mutation">(`workflows:${name}`), { workflow, ...more });
  await app.action(makeFunctionReference<"action">("workflows:register"), {});
  const bind = (resource: string, connection: string, instance = "account") =>
    change("bindResource", { resource, connection: `provider:${connection}`, instance });
  const create = (event = "arrive") => change("createTask", { event, fields: {} });
  const finish = (run: string) => change("complete", { run, endState: "done" });
  /** What one member reads. */
  const asMember =
    (subject: string) =>
    async (name: string, more: object = {}): Promise<unknown> => {
      const sessionToken = await seedSyncedCallerToken(
        app.run.bind(app),
        syncedCaller({
          ...SYNCED_CALLER_DEFAULTS,
          accountId: subject,
          organization,
          isAdmin: false,
        }),
        organization,
      );
      return app.query(makeFunctionReference<"query">(name), {
        workflow,
        sessionToken,
        ...more,
      });
    };
  const member = asMember("owner");
  const activity = (read = member) => read("workflowView:activityRuntime", { asOf: Date.now() });
  const groups = async () => Schema.decodeUnknownSync(Activity)(await activity()).modelGroups;
  /** A worker's takes, and its run's calls on a resource. */
  const worker = (who: object) => {
    const merged = isTestSyncedCaller(who) ? who : { ...identity, ...who };
    return {
      take: async (request: object = offer()): Promise<unknown> => {
        if (isTestSyncedCaller(merged)) {
          const sessionToken = await seedSyncedCallerToken(app.run.bind(app), merged, organization);
          return app.mutation(makeFunctionReference<"mutation">("workers:take"), { ...request, sessionToken });
        }
        return app.withIdentity(merged).mutation(makeFunctionReference<"mutation">("workers:take"), {
          ...request,
        });
      },
      call: async (run: string, resource: string, data: object, isDecision = false): Promise<unknown> => {
        const baseArgs = {
          run,
          resource,
          module: isDecision ? "classifiers" : "inference",
          function: isDecision ? "classify" : "generate",
          args: data,
        };
        if (isTestSyncedCaller(merged)) {
          const sessionToken = await seedSyncedCallerToken(app.run.bind(app), merged, organization);
          return app.action(makeFunctionReference<"action">("workers:resourceCall"), { ...baseArgs, sessionToken });
        }
        return app.withIdentity(merged).action(makeFunctionReference<"action">("workers:resourceCall"), baseArgs);
      },
    };
  };
  const rowsOf = (table: "modelRunClaims" | "workerModelReports") => app.run(({ db }) => db.query(table).withIndex("by_creation_time").take(256));
  return { app, component, capacity, probes, calls, change, bind, create, finish, asMember, member, activity, groups, worker, rowsOf, ...worker({}) };
};

const first = (choices: ReadonlyArray<object>) => Option.getOrThrow(Array.head(choices));

test("what a member sees and what a run takes agree on the next model, on accounts in use, and on the very model a run may ask", async () => {
  const f = await start(false);
  await f.bind("backup", "two");
  await f.create();
  expect((await f.groups()).writing.active).toBe(1);
  await f.bind("primary", "one");
  f.capacity.set("one", false);
  f.probes.length = 0;
  const shown = await f.activity();
  const { writing, rewriting } = Schema.decodeUnknownSync(Activity)(shown).modelGroups;
  expect(writing).toEqual(rewriting);
  expect(writing).toMatchObject({
    active: 1,
    choices: [
      { name: "opus", connector: "Fixture", subscription: { id: 0, plan: "Claude Max" }, windows: [{ window: "Weekly", remainingPercent: 0, resetsAt }] },
      { name: "opus", connector: "Fixture", subscription: { id: 1 }, windows: NULL },
    ],
  });
  expect(f.probes.toSorted()).toEqual(["one", "two"]);
  expect(JSON.stringify(Schema.decodeUnknownSync(Schema.Struct({ modelGroups: Schema.Unknown }))(shown))).not.toMatch(
    /provider:|never return me|primary|backup|account/,
  );
  expect(await f.rowsOf("modelRunClaims")).toEqual([]);
  await expect(
    f.app.withIdentity(legacyWorkerJwt).query(makeFunctionReference<"query">("workflowView:activityRuntime"), {
      workflow,
      asOf: Date.now(),
    }),
  ).rejects.toThrow();

  expect(await f.take({ ...offer(), modelGroups: false, modelPriority: true })).toEqual(NULL);
  const taken = await f.take();
  const {
    run,
    task: { id },
  } = takenOf(taken);
  expect(taken).toMatchObject({ modelChoice: { ...BACKUP, connector: "Fixture" } });
  expect((await f.groups()).writing.active).toEqual(NULL);
  f.capacity.set("one", true);
  expect((await f.groups()).writing.active).toBe(0);
  for (const data of [{}, { model: "other" }, { model: "opus", id: "account" }]) expect(await f.call(run, "backup", data)).toEqual(refused);
  expect(await f.call(run, "primary", { model: "opus" })).toEqual(refused);
  expect(await f.call(run, "backup", { model: "opus" })).toBe("opus");
  f.capacity.delete("two");
  expect(await f.call(run, "backup", { model: "opus" })).toEqual(refused);
  expect(Option.getOrThrow(Array.get((await f.groups()).writing.choices, 1))).not.toHaveProperty("connector");
  await f.bind("backup", "one");
  expect(await f.call(run, "backup", { model: "opus" })).toEqual(refused);
  expect(f.calls).toEqual(["two"]);

  const history = Schema.decodeUnknownSync(Schema.Struct({ stepRuns: Schema.Array(Schema.Struct({ modelChoice: Schema.Unknown })) }))(
    await f.member("workflowView:task", { task: id }),
  );
  expect(history.stepRuns).toEqual([{ modelChoice: { model: "opus", connector: "Fixture" } }]);
  await f.finish(run);
  const requirements = await f.member("workflows:requirements");
  expect(requirements).toContainEqual(expect.objectContaining({ name: "primary", use: { status: "unused" } }));
  expect(requirements).toContainEqual(expect.objectContaining({ name: "backup", use: expect.objectContaining({ status: "worked" }) }));
});

test("one read of a member tells each step's use of the model its run took", async () => {
  const f = await start(false);
  await f.bind("primary", "one");
  await f.bind("backup", "two");
  await f.bind("judge", "three", JUDGE.model);
  await expect(
    f.app.withIdentity(legacyWorkerJwt).query(makeFunctionReference<"query">("workflows:requirements"), {
      workflow,
      sessionToken: "jive_org_unknown",
    }),
  ).rejects.toThrow("WorkflowAccessRefused");
  for (const [event, step] of [
    ["arrive", "write"],
    ["check", "check"],
  ] as const) {
    await f.create(event);
    await f.finish(takenOf(await f.take(offer(step))).run);
  }
  const rows = await f.member("workflows:requirements");
  expect(rows).toContainEqual(expect.objectContaining({ name: "primary", use: expect.objectContaining({ status: "worked", step: "write" }) }));
  expect(rows).toContainEqual(expect.objectContaining({ name: "backup", use: { status: "unused" } }));
  expect(rows).toContainEqual(expect.objectContaining({ name: "judge", use: expect.objectContaining({ status: "worked", step: "check" }) }));
  expect(JSON.stringify(rows)).not.toContain("modelChoice");
});

describe("a run whose lease ran out", () => {
  beforeEach(() => {
    setSystemTime(new Date(1_800_000_000_000));
  });
  afterEach(() => {
    setSystemTime();
  });

  test("leaves its account free and may no longer ask the model, before the platform has cleaned up", async () => {
    const f = await start(false);
    await f.bind("primary", "one");
    await f.create();
    const { run } = takenOf(await f.take());
    setSystemTime(new Date(1_800_000_061_000));
    expect((await f.groups()).writing.active).toBe(0);
    expect(await f.call(run, "primary", { model: "opus" })).toEqual(refused);
    expect(f.calls).toEqual([]);
  });
});

test("a classifier is the very model that is named, by a grant of this run, and a call can name no other", async () => {
  const f = await start(false);
  await f.create("check");
  await f.bind("judge", "three", "wrong");
  expect(await f.take(offer("check"))).toEqual(NULL);
  await f.bind("judge", "three", JUDGE.model);
  const taken = await f.take(offer("check"));
  const { run } = takenOf(taken);
  expect(taken).toMatchObject({ modelChoice: { ...JUDGE, connector: "Fixture" } });
  expect(first((await f.groups()).checking.choices)).toMatchObject({ windows: [] });
  const data = { state: {}, questions: {} };
  for (const other of [{ model: "other" }, { id: JUDGE.model }, { caller: {} }, { organization: "other" }])
    expect(await f.call(run, "judge", { ...data, ...other }, true)).toEqual(refused);
  expect(await f.call(run, "judge", data, true)).toBe(JUDGE.model);
  await f.finish(run);
  await f.create("check");
  expect(await f.take(offer("check"))).toMatchObject({ modelChoice: { ...JUDGE, connector: "Fixture" } });
  expect(await f.call(run, "judge", data, true)).toEqual(refused);
  expect(f.calls).toEqual(["three"]);
});

test("two models on one account are one subscription", async () => {
  const f = await start(false);
  await f.bind("primary", "one");
  await f.bind("backup", "one");
  const { writing } = await f.groups();
  expect(writing.choices.map(({ subscription }) => subscription)).toEqual([
    { id: 0, plan: "Claude Max" },
    { id: 0, plan: "Claude Max" },
  ]);
  expect(JSON.stringify(await f.groups())).not.toMatch(/provider:|connection|account/);
});

describe("models a member's own machine brings", () => {
  signAsServer();
  const managed = identity;
  const windows = [
    { window: "Weekly", remainingPercent: 65, resetsAt },
    { window: "5-hour", remainingPercent: 10 },
  ];
  const offers = [
    { workflow, ...BACKUP, connector: "Writer B", available: true, windows: NULL },
    { workflow, ...PRIMARY, connector: "Writer A", available: true, plan: "Claude Max", windows },
    { workflow, ...JUDGE, connector: "Judge", available: true, windows: [] },
  ];
  const request = { ...offer(), modelOffers: offers };

  test("are taken only from an authorized synced-session worker, for the version that is registered, with the classifier the step needs", async () => {
    const f = await start(true);
    const { take } = f.worker(managed);
    await f.create();
    await expect(
      take({
        ...request,
        steps: [{ workflow, step: "write", drainOnly: true }],
      }),
    ).rejects.toThrow();
    expect(await take({ ...request, packageVersions: { [workflow]: "1.0.0" } })).toEqual(NULL);
    for (const modelOffers of [
      [],
      offers.slice(0, 2),
      offers.slice(2),
      offers.map((one) => ({ ...one, available: one.resource !== "judge" })),
      offers.map((one) => ({ ...one, model: "unlisted" })),
      offers.map((one) => ({ ...one, connector: "/private/account" })),
      offers.map((one) => ({ ...one, plan: "person@example.org" })),
    ])
      expect(await take({ ...request, modelOffers })).toEqual(NULL);
    const taken = await take(request);
    expect(taken).toMatchObject({
      modelChoice: { ...PRIMARY, connector: "Writer A" },
      resources: {
        primary: { provider: "agentic", type: "generative-inference", connection: "worker", instance: "opus" },
        judge: { provider: "classifier", type: "classifier", connection: "worker", instance: JUDGE.model },
      },
    });
    expect(await f.worker(managed).call(takenOf(taken).run, "primary", { model: "opus" })).toEqual(refused);
  });

  test("are shown to that member alone, for as long as the report counts, and keep no other task from a worker", async () => {
    const f = await start(true);
    const { take } = f.worker(managed);
    await f.create();
    await take(request);
    expect((await f.groups()).writing).toMatchObject({
      active: 1,
      choices: [
        { connector: "Writer A", subscription: { id: 0, plan: "Claude Max" }, windows },
        { connector: "Writer B", subscription: { id: 1 }, windows: NULL },
      ],
    });
    expect(JSON.stringify(await f.activity(f.asMember("another")))).not.toContain("Writer A");
    const change = (row: object) =>
      f.app.run(async ({ db }) => {
        for (const { _id } of await db.query("workerModelReports").withIndex("by_creation_time").take(256)) await db.patch(_id, row);
      });
    await change({ version: "1.0.0" });
    expect((await f.groups()).writing.active).toEqual(NULL);
    await change({ version: source.version });
    expect((await f.groups()).writing.active).toBe(1);
    await change({ expiresAt: 0 });
    expect((await f.groups()).writing.active).toEqual(NULL);
    await f.create();
    expect(await take(offer())).toEqual(NULL);
    const { generation } = await f.app.query(f.component.tasks.migrationOwner, { workflow });
    await f.change("timerTurnDue", { event: "tick", generation });
    expect(await take({ ...offer("timer"), modelGroups: false })).toMatchObject({ step: "timer" });
  });

  test("are read by nobody but a member", async () => {
    const f = await start(true);
    const read = async (who: object) => {
      if (isTestSyncedCaller(who)) {
        const sessionToken = await seedSyncedCallerToken(f.app.run.bind(f.app), who, organization);
        return f.app.query(makeFunctionReference<"query">("workflows:modelGroups"), { workflow, sessionToken });
      }
      return f.app.withIdentity(who).query(makeFunctionReference<"query">("workflows:modelGroups"), {
        workflow,
        sessionToken: "invalid",
      });
    };
    const person = syncedCaller({
      ...SYNCED_CALLER_DEFAULTS,
      organization,
      isAdmin: false,
      accountId: "owner",
    });
    expect(await read(person)).toMatchObject({ writing: { active: NULL } });
    for (const stranger of [{ ...person, organization: "other" }, legacyWorkerJwt]) await expect(read(stranger)).rejects.toThrow("WorkflowAccessRefused");
  });

  test("are shown to nobody while another version of the workflow, its package or its graph is registered", async () => {
    const { graph } = definition(true);
    for (const registered of [
      { graph, package: { ...source, version: "1.0.0" } },
      { graph, package: { ...source, name: "another" } },
      { graph },
      { graph: { ...graph, description: "another" }, package: source },
    ]) {
      const f = await start(true);
      expect(await f.member("workflows:modelGroups")).not.toEqual(NULL);
      await f.app.mutation(f.component.workflows.register, registered);
      expect(await f.member("workflows:modelGroups")).toEqual(NULL);
    }
  });
});

test("until the new version is registered, only the old one's worker goes on with what has begun, with no model of the new", async () => {
  const f = await start(true);
  const previous = { ...source, version: "1.0.0" };
  const old = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name: workflow,
    maybePackage: Option.some(previous),
    task,
    endStates: ["done"],
    budgets: { agents: 3, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({ write: step.code(body), check: step.code(body) }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { step: "check" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
    ],
  });
  await f.app.mutation(f.component.workflows.register, { graph: old.graph, package: previous });
  await f.create();
  await f.create();
  const begun = takenOf(
    Option.getOrThrow(
      Option.fromNullOr(await f.app.mutation(f.component.worker.take, { worker: "existing", leaseMs: 60_000, steps: [{ workflow, step: "write" }] })),
    ),
  );
  await f.app.mutation(f.component.worker.complete, { workflow, run: begun.run, endState: "done" });
  const legacy = (step: string) => f.take({ ...offer(step, previous.version), modelGroups: false });
  expect(await legacy("write")).toEqual(NULL);
  expect(await f.take({ ...offer("check"), modelOffers: [{ workflow, ...JUDGE, connector: "Judge", available: true }] })).toEqual(NULL);
  const resumed = await legacy("check");
  expect(takenOf(resumed).task.id).toBe(begun.task.id);
  expect(resumed).not.toHaveProperty("resources");
  expect(resumed).not.toHaveProperty("modelChoice");
  expect(await f.rowsOf("modelRunClaims")).toEqual([]);
});
