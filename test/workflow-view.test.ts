import { describe, expect, test } from "bun:test";
import {
  AgentRunner,
  TaskSchema,
  Workflow,
  proposalTables,
  recordSpendingReading,
  spendingLimitTables,
  spendingReadArgs,
  workflowAdmissionTables,
} from "@jive-sh/workflow-platform";
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Record, Schema } from "effect";
import { proposalFunctions, workflowViewFunctions } from "../app/workflows/functions";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { JOBS, member, NULL, ORGANIZATION, owner, STRANGERS } from "./callers";
import { isTestSyncedCaller, seedSyncedCallerToken } from "./synced-session-fixture";

/** What a member sees of the organization's workflows, and what an owner sets, over components that record what they are asked. */
const define = (name: string) =>
  Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (step) => ({
      work: step.code({
        ...Workflow.STEP_DEFAULTS,
        endStates: ["done"],
        run: function* () {
          return Workflow.outcome("done");
        },
      }),
    }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  });
const review = define("review");
const plain = define("plain");
/** A workflow whose agent takes one of the models a connector has, so only the organization knows which are free. */
const writing = {
  ...review,
  name: "writing",
  graph: {
    ...review.graph,
    name: "writing",
    resources: { model: { provider: "agentic", type: "generative-inference", permissions: ["generate"] } },
    steps: review.graph.steps.map((step) => ({ ...step, kind: "agent" as const, access: { services: [AgentRunner.AgentRunner.key], resources: ["model"] } })),
    modelGroups: {},
  },
};

const CODE_RUN = { call: 1, step: "work", startedAt: 1, transcripts: [] };
const RUN = { ...CODE_RUN, modelChoice: { model: "opus", connector: "Claude", resource: "private" } };
const RUN_LIMIT = { inProgress: 2, limit: 3, overridden: true, per: NULL };
const lineTo = (step: string) => Option.getOrThrow(Array.findFirst(review.graph.lines, ({ to }) => "step" in to && to.step === step)).id;
const SOURCE = { name: "jive-agentic-workflow-review", version: "1.2.0" };
const COUNTS = {
  lines: [
    { line: lineTo("work"), tasks: 7 },
    { line: "step.work.done>end.done", tasks: 100 },
  ],
  steps: [
    { step: "work", tasks: 2 },
    { step: "check", tasks: 3 },
  ],
  ends: [{ end: "done", tasks: 9 }],
  budgets: [{ kind: "cpu", used: 1, limit: 1 }],
  runLimit: RUN_LIMIT,
};
const ANSWERS: Readonly<Record<string, unknown>> = {
  "workflows.get": { graph: review.graph, version: "v1", package: SOURCE },
  "workflows.counts": COUNTS,
  "workflows.overview": { version: "v1", package: SOURCE, counts: COUNTS },
  "steps.activityRuntime": { asOf: 5, steps: {}, edges: {} },
  "steps.stepStats": { runs: 4 },
  "steps.stepRuns": { page: [RUN, CODE_RUN], isDone: true, continueCursor: "" },
  "places.tasksAt": { page: [], isDone: true, continueCursor: "" },
  "tasks.get": { id: "t1", stepRuns: [RUN] },
  "tasks.list": { page: [{ id: "t1", fields: { name: "one" }, at: { step: "work" } }], isDone: true, continueCursor: "" },
  "tasks.notesPage": { page: [{ workflow: "review", step: "work", note: "started", at: 1 }], isDone: true, continueCursor: "" },
  "tasks.moveTo": { status: "moved", step: "work" },
  "own.createTask": "t-new",
};

interface Call {
  readonly workflow: string;
  readonly name: string;
  readonly args: unknown;
}
const start = (changed: Readonly<Record<string, unknown>> = {}, workflows = [review, plain, writing]) => {
  const calls: Array<Call> = [];
  const answers = { ...ANSWERS, ...changed };
  const app = convexTest(
    defineSchema({
      ...workflowAdmissionTables,
      ...spendingLimitTables,
      ...proposalTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflowView.ts": () =>
        Promise.resolve(
          workflowViewFunctions({
            organization: ORGANIZATION,
            workflows,
            components: componentsGeneric(),
          }),
        ),
      "./convex/proposals.ts": () => Promise.resolve(proposalFunctions({ organization: ORGANIZATION })),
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
      "./convex/workflows.ts": () =>
        Promise.resolve({
          ...Object.fromEntries(
            ["counts", "modelGroups"].map((name) => [
              name,
              queryGeneric((_ctx, args) => {
                calls.push({ workflow: "the organization", name, args });
                return Option.getOrElse(Record.get(answers, `own.${name}`), () => NULL);
              }),
            ]),
          ),
          createTask: mutationGeneric((_ctx, args) => {
            calls.push({ workflow: "the organization", name: "createTask", args });
            return Option.getOrElse(Record.get(answers, "own.createTask"), () => NULL);
          }),
        }),
    },
  );
  for (const { name: workflow } of workflows) {
    const answering = (module: string, name: string) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
      calls.push({ workflow, name: `${module}.${name}`, args });
      return Option.getOrElse(Record.get(answers, `${module}.${name}`), () => NULL);
    };
    const reads = (module: string, ...names: ReadonlyArray<string>) => Object.fromEntries(names.map((name) => [name, queryGeneric(answering(module, name))]));
    const writes = (module: string, ...names: ReadonlyArray<string>) =>
      Object.fromEntries(names.map((name) => [name, mutationGeneric(answering(module, name))]));
    app.registerComponent(workflow, defineSchema({}), {
      [`./${workflow}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${workflow}/workflows.ts`]: () =>
        Promise.resolve({ ...reads("workflows", "get", "counts", "overview"), ...writes("workflows", "setPaused", "setRunLimit", "setBudgets") }),
      [`./${workflow}/steps.ts`]: () => Promise.resolve(reads("steps", "activityRuntime", "stepStats", "stepRuns")),
      [`./${workflow}/places.ts`]: () => Promise.resolve(reads("places", "tasksAt")),
      [`./${workflow}/tasks.ts`]: () => Promise.resolve({ ...reads("tasks", "get", "list", "notesPage"), ...writes("tasks", "moveTo") }),
    });
  }
  const as = (maybeIdentity: Option.Option<object>, internal = false) => {
    const resolveCall = async (args: object) => {
      if (internal) return { caller: app, args: { ...args } };
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        return { caller: app, args: { ...args, sessionToken } };
      }
      return {
        caller: Option.match(maybeIdentity, {
          onNone: () => app,
          onSome: (identity) => app.withIdentity(identity),
        }),
        args: { ...args, sessionToken: "invalid" },
      };
    };
    return {
      read: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.query(makeFunctionReference<"query">(name.includes(":") ? name : `workflowView:${name}`), withAuth);
      },
      set: async (name: string, args: object): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.mutation(makeFunctionReference<"mutation">(name.includes(":") ? name : `workflowView:${name}`), withAuth);
      },
    };
  };
  return { app, calls, as, member: as(Option.some(member)), owner: as(Option.some(owner)) };
};
const refused = (tag: string) => ({ data: expect.objectContaining({ tag }) });
const page = { paginationOpts: { numItems: 20, cursor: NULL } };
const NOT_OWNERS = [...STRANGERS, ...JOBS, { name: "a member", maybeIdentity: Option.some<object>(member) }];

describe("a member", () => {
  test.each([
    { name: "workflow", args: { workflow: "review" }, asks: "workflows.get" },
    { name: "counts", args: { workflow: "review" }, asks: "workflows.counts" },
    { name: "activityRuntime", args: { workflow: "review", asOf: 1_798_000_000_000 }, asks: "steps.activityRuntime" },
    { name: "tasksAt", args: { workflow: "review", place: { inFrontOf: "work" }, ...page }, asks: "places.tasksAt" },
    { name: "tasks", args: { workflow: "review", ...page }, asks: "tasks.list" },
    { name: "taskNotes", args: { workflow: "review", task: "t1", ...page }, asks: "tasks.notesPage" },
    { name: "stepStats", args: { workflow: "review", step: "work", since: 1, until: 2 }, asks: "steps.stepStats" },
  ])("reads $name of a workflow from its component, as the dashboard asks", async ({ name, args, asks }) => {
    const { member: person, calls } = start();
    expect(await person.read(name, args)).toEqual(Option.getOrThrow(Record.get(ANSWERS, asks)));
    expect(calls).toEqual([{ workflow: "review", name: asks, args }]);
  });

  const shown = { ...CODE_RUN, modelChoice: { model: "opus", connector: "Claude" } };
  test("sees which model a run used and on which connector, never the resource it was bound to", async () => {
    const { member: person, calls } = start();
    expect(await person.read("stepRuns", { workflow: "review", step: "work", ...page })).toEqual({ page: [shown, CODE_RUN], isDone: true, continueCursor: "" });
    expect(await person.read("task", { workflow: "review", task: "t1" })).toEqual({ id: "t1", stepRuns: [shown] });
    expect(calls).toEqual([
      { workflow: "review", name: "steps.stepRuns", args: { workflow: "review", step: "work", ...page } },
      { workflow: "review", name: "tasks.get", args: { task: "t1" } },
    ]);
  });

  test("is told of a task that isn't there", async () => {
    expect(await start({ "tasks.get": NULL }).member.read("task", { workflow: "review", task: "gone" })).toEqual(NULL);
  });

  test("sees each installed workflow, with the tasks waiting on its lines apart from those that ended", async () => {
    const seen = {
      version: "v1",
      package: { name: "jive-agentic-workflow-review", version: "1.2.0" },
      queued: 7,
      inSteps: 5,
      ends: [{ end: "done", tasks: 9 }],
      budgets: [{ kind: "cpu", used: 1, limit: 1 }],
      runLimit: RUN_LIMIT,
    };
    expect(await start().member.read("list")).toEqual([
      { name: "review", usesAgents: false, usesCode: true, registered: seen },
      { name: "plain", usesAgents: false, usesCode: true, registered: seen },
      { name: "writing", usesAgents: true, usesCode: false, registered: seen },
    ]);
    const older = start({ "workflows.overview": { version: "v1", counts: { lines: [], steps: [], ends: [], budgets: [] } } }, [review]);
    expect(await older.member.read("list")).toEqual([
      { name: "review", usesAgents: false, usesCode: true, registered: { version: "v1", queued: 0, inSteps: 0, ends: [], budgets: [] } },
    ]);
    const early = start({ "workflows.overview": NULL }, [review]);
    expect(await early.member.read("list")).toEqual([{ name: "review", usesAgents: false, usesCode: true, registered: NULL }]);
    expect(early.calls.map(({ name }) => name)).toEqual(["workflows.overview"]);
  });

  test("sees a workflow that uses models as the organization reads it, which knows its connectors' accounts", async () => {
    const modelGroups = { writer: [{ model: "opus" }] };
    const { member: person, calls } = start({ "own.counts": { lines: ["own"] }, "own.modelGroups": modelGroups });
    expect(await person.read("counts", { workflow: "writing" })).toEqual({ lines: ["own"] });
    expect(await person.read("activityRuntime", { workflow: "writing", asOf: 5 })).toEqual({ asOf: 5, steps: {}, edges: {}, modelGroups });
    expect(calls).toEqual([
      { workflow: "the organization", name: "counts", args: { workflow: "writing" } },
      { workflow: "writing", name: "steps.activityRuntime", args: { workflow: "writing", asOf: 5 } },
      { workflow: "the organization", name: "modelGroups", args: { workflow: "writing", sessionToken: expect.stringMatching(/^jive_org_/) } },
    ]);
    expect(await start().member.read("activityRuntime", { workflow: "writing", asOf: 5 })).toEqual({ asOf: 5, steps: {}, edges: {} });
    const unregistered = start({ "steps.activityRuntime": NULL, "own.modelGroups": modelGroups });
    expect(await unregistered.member.read("activityRuntime", { workflow: "writing", asOf: 5 })).toEqual(NULL);
    expect(unregistered.calls).toHaveLength(1);
  });

  test.each([
    { name: "workflow" },
    { name: "counts" },
    { name: "activityRuntime", args: { asOf: 1 } },
    { name: "task", args: { task: "t1" } },
    { name: "tasks", args: { ...page } },
    { name: "taskNotes", args: { task: "t1", ...page } },
  ])("reads no $name of a workflow the organization doesn't install", async ({ name, args = {} }) => {
    const { member: person, calls } = start();
    await expect(person.read(name, { workflow: "other", ...args })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    expect(calls).toEqual([]);
  });
});

test.each([...STRANGERS, ...JOBS])("$name reads nothing", async ({ maybeIdentity }) => {
  const { as, calls } = start();
  const caller = as(maybeIdentity);
  const reads: ReadonlyArray<readonly [string, object]> = [
    ["list", {}],
    ["workflow", { workflow: "review" }],
    ["activityRuntime", { workflow: "review", asOf: 1 }],
    ["counts", { workflow: "review" }],
    ["tasksAt", { workflow: "review", place: { step: "work" }, ...page }],
    ["stepStats", { workflow: "review", step: "work", since: 0 }],
    ["stepRuns", { workflow: "review", step: "work", ...page }],
    ["task", { workflow: "review", task: "t1" }],
    ["tasks", { workflow: "review", ...page }],
    ["taskNotes", { workflow: "review", task: "t1", ...page }],
    ["workflowPause", {}],
    ["spendingLimit", {}],
    ["proposals:list", { workflow: "review" }],
    ["proposals:get", { workflow: "review", ref: "pull/1" }],
  ];
  for (const [name, args] of reads) await expect(caller.read(name, args)).rejects.toMatchObject(refused("WorkflowAccessRefused"));
  expect(calls).toEqual([]);
});

describe("an owner", () => {
  test.each([
    { name: "setRunLimit", args: { workflow: "review", limit: 3 } },
    { name: "setRunLimit", args: { workflow: "review", limit: NULL } },
    { name: "setBudgets", args: { workflow: "review", budgets: { agents: 2, cpu: 0 } } },
  ])("sets a workflow's own limits: $name $args", async ({ name, args }) => {
    const { owner: person, calls } = start();
    expect(await person.set(name, args)).toEqual(NULL);
    expect(calls).toEqual([{ workflow: "review", name: `workflows.${name}`, args }]);
  });

  test.each([
    { agents: -1, cpu: 1 },
    { agents: 1, cpu: -1 },
    { agents: 1, cpu: 1.5 },
    { agents: 0.5, cpu: 1 },
  ])("sets no budget that isn't a whole number from 0: %p", async (budgets) => {
    const { owner: person, calls } = start();
    await expect(person.set("setBudgets", { workflow: "review", budgets })).rejects.toMatchObject(refused("InvalidBudgets"));
    expect(calls).toEqual([]);
  });

  test("stops every workflow at once and lets them go on, which every member sees", async () => {
    const { app, owner: person, member: other, calls } = start();
    const row = () => app.run(({ db }) => db.query("workflowAdmission").withIndex("by_creation_time").take(256));
    expect(await other.read("workflowPause")).toBe(false);
    await person.set("setWorkflowPause", { paused: false });
    expect(await row()).toEqual([]);
    for (const paused of [true, true, false]) {
      expect(await person.set("setWorkflowPause", { paused })).toEqual(NULL);
      expect(await other.read("workflowPause")).toBe(paused);
      expect(await row()).toMatchObject([{ paused }]);
      expect(calls.slice(-3)).toEqual(
        ["review", "plain", "writing"].map((workflow) => ({ workflow, name: "workflows.setPaused", args: { workflow, paused } })),
      );
    }
  });

  test("sets what the organization may spend, which every member sees", async () => {
    const { app, owner: person, member: other } = start();
    expect(await other.read("spendingLimit")).toEqual({ limit: NULL, reading: NULL, failedSince: NULL, holds: false });
    for (const limit of [95, 80]) {
      expect(await person.set("setSpendingLimit", { limit })).toEqual(NULL);
      expect(await other.read("spendingLimit")).toEqual({ limit: { limit, setAt: expect.any(Number) }, reading: NULL, failedSince: NULL, holds: false });
    }
    expect(await app.run(({ db }) => db.query("spendingLimit").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test.each([{ limit: -1 }, { limit: Number.NaN }, { limit: Number.POSITIVE_INFINITY }])("sets no spending limit of $limit", async ({ limit }) => {
    const { app, owner: person } = start();
    await expect(person.set("setSpendingLimit", { limit })).rejects.toMatchObject(refused("InvalidSpendingLimit"));
    expect(await app.run(({ db }) => db.query("spendingLimit").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("sets nothing of a workflow the organization doesn't install", async () => {
    const { owner: person, calls } = start();
    await expect(person.set("setRunLimit", { workflow: "other", limit: 1 })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(person.set("setBudgets", { workflow: "other", budgets: { agents: 1, cpu: 1 } })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(person.set("createTask", { workflow: "other", fields: { name: "x" } })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(person.set("moveTaskTo", { workflow: "other", task: "t1", step: "work" })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    expect(calls).toEqual([]);
  });

  test("creates a task through the workflow's own createTask and moves a task through its component", async () => {
    const { owner: person, calls } = start();
    expect(await person.set("createTask", { workflow: "review", fields: { name: "alpha" } })).toEqual({ task: "t-new" });
    expect(await person.set("moveTaskTo", { workflow: "review", task: "t-new", step: "work" })).toEqual({ status: "moved", step: "work" });
    expect(calls).toEqual([
      { workflow: "the organization", name: "createTask", args: { workflow: "review", event: "arrive", fields: { name: "alpha" } } },
      { workflow: "review", name: "tasks.moveTo", args: { workflow: "review", task: "t-new", step: "work" } },
    ]);
  });
});

test.each([...NOT_OWNERS])("$name sets nothing", async ({ maybeIdentity }) => {
  const { app, as, calls } = start();
  const caller = as(maybeIdentity);
  for (const [name, args] of [
    ["setWorkflowPause", { paused: true }],
    ["setRunLimit", { workflow: "review", limit: 1 }],
    ["setBudgets", { workflow: "review", budgets: { agents: 1, cpu: 1 } }],
    ["setSpendingLimit", { limit: 1 }],
    ["createTask", { workflow: "review", fields: { name: "blocked" } }],
    ["moveTaskTo", { workflow: "review", task: "t1", step: "work" }],
  ] as const)
    await expect(caller.set(name, args)).rejects.toMatchObject(refused("WorkflowAccessRefused"));
  expect(calls).toEqual([]);
  expect(
    await app.run(async ({ db }) => [
      ...(await db.query("workflowAdmission").withIndex("by_creation_time").take(256)),
      ...(await db.query("spendingLimit").withIndex("by_creation_time").take(256)),
    ]),
  ).toEqual([]);
});

describe("what the organization has spent", () => {
  type Read = (typeof spendingReadArgs.read)["type"];
  const good = (used: number, readAt: number): Read => ({ kind: "read", reading: { used, readAt } });
  const failed = (at: number): Read => ({ kind: "failed", failure: { error: "the usage endpoint answered 500", at } });
  const after = async (...reads: ReadonlyArray<Read>) => {
    const { app, owner: person, member: other } = start();
    await person.set("setSpendingLimit", { limit: 50 });
    for (const read of reads) await app.run((ctx) => recordSpendingReading(ctx, { read }));
    expect(await app.run(({ db }) => db.query("spendingLimit").withIndex("by_creation_time").take(256))).toHaveLength(1);
    return await other.read("spendingLimit");
  };

  test("holds the agent steps back at the limit, by the newest good reading", async () => {
    expect(await after(good(60, 1))).toMatchObject({ limit: { limit: 50 }, reading: { used: 60, readAt: 1 }, failedSince: NULL, holds: true });
    expect(await after(good(60, 1), good(10, 2))).toMatchObject({ reading: { used: 10 }, holds: false });
  });

  test("is judged by a new limit too", async () => {
    const { app, owner: person, member: other } = start();
    await app.run((ctx) => recordSpendingReading(ctx, { read: good(60, 1) }));
    for (const [limit, holds] of [
      [50, true],
      [70, false],
    ] as const) {
      await person.set("setSpendingLimit", { limit });
      expect(await other.read("spendingLimit")).toMatchObject({ limit: { limit }, reading: { used: 60 }, holds });
    }
  });

  test("goes on holding them when a read fails, and says since when", async () => {
    expect(await after(good(60, 1), failed(2))).toMatchObject({ reading: { used: 60 }, failedSince: { at: 2 }, holds: true });
    expect(await after(good(60, 1), failed(2), good(10, 3))).toMatchObject({ reading: { used: 10 }, failedSince: NULL, holds: false });
  });

  test("is changed by nothing older than the newest good reading", async () => {
    expect(await after(good(60, 5), good(10, 4), failed(3))).toMatchObject({ reading: { used: 60, readAt: 5 }, failedSince: NULL, holds: true });
    expect(await after(good(60, 5), good(10, 5))).toMatchObject({ reading: { used: 10 } });
  });

  test("is kept before anyone sets a limit", async () => {
    const { app, member: other } = start();
    await app.run((ctx) => recordSpendingReading(ctx, { read: failed(1) }));
    await app.run((ctx) => recordSpendingReading(ctx, { read: good(60, 2) }));
    expect(await other.read("spendingLimit")).toMatchObject({ limit: NULL, reading: { used: 60 }, failedSince: NULL, holds: false });
  });
});

describe("a proposed version of a workflow", () => {
  const graph = {
    ...review.graph,
    endStates: [...review.graph.endStates, "skipped"],
  };
  const proposal = {
    workflow: "review",
    ref: "pull/12",
    title: "Skip some",
    source: "https://github.com/acme/review/pull/12",
    graph,
  };
  const asDeployment = (server: ReturnType<typeof start>) => server.as(Option.none(), true);

  test("is put by the deployment, and replaced under the same ref", async () => {
    const server = start();
    expect(await asDeployment(server).set("proposals:put", proposal)).toEqual(NULL);
    const first = Option.getOrThrow(Array.head(await server.app.run(({ db }) => db.query("workflowProposals").withIndex("by_creation_time").take(256))));
    await asDeployment(server).set("proposals:put", { ...proposal, title: "Skip some items" });
    const rows = await server.app.run(({ db }) => db.query("workflowProposals").withIndex("by_creation_time").take(256));
    expect(rows).toMatchObject([{ title: "Skip some items", createdAt: first.createdAt }]);
    expect(await server.member.read("proposals:get", { workflow: "review", ref: "pull/12" })).toEqual({
      ...proposal,
      title: "Skip some items",
      updatedAt: expect.any(Number),
    });
    expect(await server.member.read("proposals:get", { workflow: "review", ref: "pull/13" })).toEqual(NULL);
    expect(await server.member.read("proposals:get", { workflow: "plain", ref: "pull/12" })).toEqual(NULL);
  });

  test("is listed with its workflow's others, the newest first, without its graph", async () => {
    const server = start();
    const { graph: _graph, ...summary } = proposal;
    await server.app.run(async ({ db }) => {
      for (const [ref, updatedAt] of [
        ["pull/1", 1],
        ["pull/3", 3],
        ["pull/2", 2],
      ] as const)
        await db.insert("workflowProposals", { ...proposal, ref, createdAt: 0, updatedAt });
      await db.insert("workflowProposals", { ...proposal, workflow: "plain", createdAt: 0, updatedAt: 9 });
    });
    expect(await server.member.read("proposals:list", { workflow: "review" })).toEqual(
      [3, 2, 1].map((one) => ({ ...summary, ref: `pull/${one}`, updatedAt: one })),
    );
  });

  test("is removed by the deployment, alone", async () => {
    const server = start();
    for (const ref of ["pull/1", "pull/2"]) await asDeployment(server).set("proposals:put", { ...proposal, ref });
    for (const ref of ["pull/1", "pull/1"]) expect(await asDeployment(server).set("proposals:remove", { workflow: "review", ref })).toEqual(NULL);
    expect(await server.member.read("proposals:list", { workflow: "review" })).toMatchObject([{ ref: "pull/2" }]);
  });

  test.each([
    {
      name: "a graph the platform wouldn't run",
      wrong: { graph: { ...graph, lines: [...graph.lines, { id: "event.arrive>step.missing", from: { event: "arrive" }, to: { step: "missing" } }] } },
    },
    { name: "another workflow's graph", wrong: { workflow: "plain" } },
    { name: "a ref with a space", wrong: { ref: "my branch" } },
    { name: "a ref over two lines", wrong: { ref: "a\nb" } },
    { name: "no ref", wrong: { ref: "" } },
    { name: "a ref of 201 characters", wrong: { ref: "r".repeat(201) } },
  ])("isn't stored with $name", async ({ wrong }) => {
    const server = start();
    await expect(asDeployment(server).set("proposals:put", { ...proposal, ...wrong })).rejects.toMatchObject(refused("ProposalRefused"));
    expect(await server.app.run(({ db }) => db.query("workflowProposals").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("is written by the deployment's own key alone", () => {
    const { put, remove } = proposalFunctions({ organization: ORGANIZATION });
    for (const written of [put, remove]) {
      expect(written).toHaveProperty("isInternal", true);
      expect(written).not.toHaveProperty("isPublic", true);
    }
  });
});

test("a workflow without a component can't be read, nor one listed twice", () => {
  const thrown = (make: () => unknown): unknown => {
    try {
      return make();
    } catch (error) {
      return error;
    }
  };
  expect(thrown(() => workflowViewFunctions({ organization: ORGANIZATION, workflows: [review], components: {} }))).toMatchObject(
    refused("WorkflowNotInstalled"),
  );
  expect(thrown(() => workflowViewFunctions({ organization: ORGANIZATION, workflows: [review, review], components: componentsGeneric() }))).toMatchObject(
    refused("WorkflowListedTwice"),
  );
});
