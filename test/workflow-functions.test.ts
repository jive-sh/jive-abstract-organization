import { describe, expect, test } from "bun:test";
import { installWorkflows, workflowInstallation } from "@jive-sh/workflow-platform";
import { componentsGeneric } from "convex/server";
import { Option, Predicate, Record, Schema } from "effect";
import { ConnectorInventory } from "../app/connectors/inventory";
import { workflowFunctions } from "../app/workflows/functions";
import { ORGANIZATION_BOUND_CALL_PROVIDERS } from "../app/workflows/resource-call";
import { JOBS, member, NULL, ORGANIZATION, owner, STRANGERS } from "./callers";
import { BOUND, CODE_ID, functionsOf, graphOf, refused, RESOURCES, review, SERVER, start, tally, type Server } from "./workflow-server";

/** Who may call an organization's workflow functions, and what each does to its tasks. What a take gives a worker is in workflow-take.test.ts. */
const UNBOUND: Server = { ...SERVER, bindings: [] };
const CODE = { workflow: "review", resource: "code" };
const READS = [
  { name: "list", args: {} },
  { name: "requirements", args: { workflow: "review" } },
  { name: "checkNeeds", args: { workflows: [] } },
];
const CHANGES = [
  { name: "bind", args: { ...CODE, connection: "github:g1", instance: "acme/app" } },
  { name: "unbind", args: CODE },
];

describe("the functions people call", () => {
  const OUTSIDE = [...STRANGERS, ...JOBS];
  test.each(READS.flatMap((call) => OUTSIDE.map((stranger) => ({ ...call, ...stranger, caller: stranger.name, name: call.name }))))(
    "$name refuses $caller",
    async ({ name, args, maybeIdentity }) => {
      const { as, calls } = await start(SERVER);
      await expect(as(maybeIdentity).read(name, args)).rejects.toMatchObject(
        refused("WorkflowAccessRefused", "Only a member of this organization may read its workflows."),
      );
      expect(calls).toEqual([]);
    },
  );

  const NOT_OWNERS = [...OUTSIDE, { name: "a member who is no owner", maybeIdentity: Option.some(member) }];
  test.each(CHANGES.flatMap((call) => NOT_OWNERS.map((caller) => ({ ...call, caller: caller.name, maybeIdentity: caller.maybeIdentity }))))(
    "$name refuses $caller",
    async ({ name, args, maybeIdentity }) => {
      const { as, calls, rows } = await start(SERVER);
      const before = await rows();
      await expect(as(maybeIdentity).change(name, args)).rejects.toMatchObject(
        refused("WorkflowAccessRefused", "Only an owner of this organization may change its workflows."),
      );
      expect(await rows()).toEqual(before);
      expect(calls).toEqual([]);
    },
  );

  test("answer a member and an owner what the server's own code reads", async () => {
    const { as, read } = await start(SERVER);
    for (const identity of [member, owner]) {
      const { read: asPerson } = as(Option.some(identity));
      expect(await asPerson("list")).toEqual(await read("installedWorkflows"));
      expect(await asPerson("requirements", { workflow: "review" })).toEqual(await read("resourceRequirements", { workflow: "review" }));
    }
    await expect(as(Option.some(member)).read("requirements", { workflow: "gone" })).rejects.toMatchObject(
      refused("WorkflowNotRegistered", "workflow gone is not installed in this organization"),
    );
  });

  test("bind and unbind a resource for an owner, as the server's own code does", async () => {
    const { owner: asOwner, rows, grantsOn } = await start(UNBOUND);
    const model = { workflow: "review", resource: "opus" };
    expect(await asOwner.change("bind", { ...model, connection: "models:a1", instance: "one" })).toEqual(NULL);
    expect(await rows()).toEqual([BOUND.opus]);
    expect(await asOwner.change("unbind", model)).toEqual(NULL);
    expect(await rows()).toEqual([]);
    expect(grantsOn("a1")).toEqual(Option.none());
  });

  test("refuse an owner's binding of a repository it isn't bound to yet, naming the deploy", async () => {
    const { owner: asOwner, rows } = await start(UNBOUND);
    await expect(asOwner.change("bind", { ...CODE, connection: "github:g1", instance: "acme/app" })).rejects.toMatchObject(
      refused(
        "ResourcePinRequired",
        "resource code of review is reached by its immutable id, which the deploy reads from its connector: bind it in the organization's manifest and deploy",
      ),
    );
    expect(await rows()).toEqual([]);
  });

  test("say of a workflow that isn't installed which of its needs the organization's connectors meet", async () => {
    const { as } = await start(SERVER);
    const checkNeeds = (...resources: ReadonlyArray<object>) => as(Option.some(member)).read("checkNeeds", { workflows: [{ name: "new", resources }] });
    const repository = { name: "source", provider: "git-host", type: "repository" };
    const connections = ["github:g1", "github:g2"].map((connection) => ({ connection, system: "github" }));
    expect(await checkNeeds(repository, { ...repository, name: "file", type: "file" }, { ...repository, name: "board", provider: "task-board" })).toEqual([
      {
        name: "new",
        resources: [
          { ...repository, connectorInstalled: true, connections },
          { ...repository, name: "file", type: "file", connectorInstalled: true, connections: [] },
          { ...repository, name: "board", provider: "task-board", connectorInstalled: false, connections: [] },
        ],
      },
    ]);
    expect(await checkNeeds()).toEqual([{ name: "new", resources: [] }]);
  });

  test("are the only ones a browser may call, and provisionResource is removed", () => {
    const isPublic = (fn: unknown): boolean => Predicate.hasProperty(fn, "isPublic") && fn.isPublic === true;
    const fns = functionsOf(SERVER);
    expect("provisionResource" in fns).toBe(false);
    expect(
      Object.entries(fns)
        .filter(([, fn]) => isPublic(fn))
        .map(([name]) => name)
        .toSorted(),
    ).toEqual(["bind", "checkNeeds", "list", "requirements", "unbind"]);
  });
});

describe("an organization's list of workflows", () => {
  const input = {
    workflowNames: ["review", "tally"],
    workflows: [review, tally],
    components: componentsGeneric(),
    workerModelResources: {},
    connectors: { organization: ORGANIZATION, installed: [] },
    otherUses: [],
  };

  test("installs each workflow's component once, under its own name", () => {
    const used: Array<object> = [];
    installWorkflows({ app: { use: (_component, options) => used.push(options) }, component: "platform", workflowNames: ["review", "tally"] });
    expect(used).toEqual([{ name: "review" }, { name: "tally" }]);
  });

  test("never names one twice, neither for the components nor for the functions", () => {
    const used: Array<object> = [];
    expect(() =>
      installWorkflows({ app: { use: (_component, options) => used.push(options) }, component: "platform", workflowNames: ["review", "tally", "review"] }),
    ).toThrow("the organization lists review more than once; each workflow is installed once");
    expect(used).toEqual([]);
    expect(() => workflowFunctions({ ...input, workflowNames: ["tally", "review", "tally"], workflows: [tally, review, tally] })).toThrow(
      "the organization lists tally more than once",
    );
  });

  test("needs a component for each", () => {
    expect(() => workflowFunctions({ ...input, components: { review: {} } })).toThrow(
      "tally has no component; convex.config.ts installs it with installWorkflows",
    );
  });

  test.each([
    { name: "a definition it doesn't name", workflowNames: ["review"], message: "tally is not in installed.ts's workflowNames" },
    { name: "a name without a definition", workflowNames: ["review", "tally", "triage"], message: "triage has no definition" },
    { name: "both", workflowNames: ["review", "triage"], message: "triage has no definition; tally is not in installed.ts's workflowNames" },
  ])("is refused with $name", ({ workflowNames, message }) => {
    const differs = expect.objectContaining(refused("WorkflowListsDiffer", `installed.ts and installedWorkflows.ts list different workflows: ${message}`));
    expect(() => workflowFunctions({ ...input, workflowNames })).toThrow(differs);
  });

  test("may name them in another order", () => {
    expect(() => workflowFunctions({ ...input, workflowNames: ["tally", "review"] })).not.toThrow();
  });

  test("costs a workflow without resources no read of a table or connector", async () => {
    const fail = (): never => {
      throw new Error("read");
    };
    const { resources } = workflowInstallation({
      organization: ORGANIZATION,
      workflowNames: input.workflowNames,
      workflows: input.workflows,
      components: input.components,
      workerModelResources: input.workerModelResources,
      otherUses: input.otherUses,
      inventory: new ConnectorInventory({ ...input.connectors, components: input.components }),
      boundCalls: ORGANIZATION_BOUND_CALL_PROVIDERS,
    });
    expect(await resources.findUnboundReason({ db: { query: fail }, runQuery: fail }, "tally")).toEqual(Option.none());
  });
});

describe("registering the workflows", () => {
  const HOOKS = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end" };

  test("gives each component its graph, its package and the pause, with the hooks", async () => {
    const { change, asked, app } = await start(SERVER);
    for (const workflow of ["review", "tally"]) expect(await change("registerOne", { workflow, hooks: HOOKS })).toEqual(NULL);
    expect(asked("register")).toEqual([
      { graph: graphOf(SERVER), hooks: HOOKS, paused: false, package: Option.getOrThrow(review.package) },
      { graph: tally.graph, hooks: HOOKS, paused: false },
    ]);
    await app.run(({ db }) => db.insert("workflowAdmission", { paused: true }));
    await change("registerOne", { workflow: "tally", hooks: HOOKS });
    expect(asked("register").at(-1)).toMatchObject({ paused: true });
  });

  test("gives a component the review settings of its workflow, where it has them", async () => {
    const settings = { step: "write", revision: "again", approval: "accepted", rejection: "declined", failure: "failed" };
    const { change, asked } = await start({ ...SERVER, define: (usual) => ({ ...usual, maybeReview: Option.some(settings) }) });
    await change("registerOne", { workflow: "review", hooks: HOOKS });
    expect(asked("register")).toEqual([expect.objectContaining({ review: settings })]);
  });

  test("takes a workflow built before its package was recorded", async () => {
    const { change, asked } = await start({
      ...SERVER,
      define: (usual) => {
        const older = { ...usual };
        Reflect.deleteProperty(older, "package");
        return older;
      },
    });
    await change("registerOne", { workflow: "review", hooks: HOOKS });
    expect(asked("register")).toEqual([{ graph: graphOf(SERVER), hooks: HOOKS, paused: false }]);
  });

  test("registers every remaining workflow when one workflow's registration is refused, then fails naming the refusal (#9)", async () => {
    const { act, asked } = await start({
      ...SERVER,
      registerRefuses: { review: { tag: "SkillRefinementInProgress", message: "wait for active run" } },
    });
    await expect(act("register")).rejects.toMatchObject(
      refused(
        "WorkflowRegistrationRefused",
        "1 of 2 workflows kept their old registration, and every other one registered: review (SkillRefinementInProgress: wait for active run)",
      ),
    );
    expect(asked("register")).toEqual([expect.objectContaining({ graph: graphOf(SERVER) }), expect.objectContaining({ graph: tally.graph })]);
  });
});

describe("a task", () => {
  const TASK = {
    fields: { name: "one", more: "kept" },
    files: [
      { name: "a.md", ref: "old" },
      { name: "b.md", ref: "kept" },
    ],
  };
  const KNOWN: Server = { ...SERVER, tasks: { t1: TASK } };
  const missing = refused("TaskNotFound", "task gone of tally does not exist");
  const invalid = { data: { tag: "InvalidTaskFields", message: expect.stringContaining("fields of a tally task are invalid") } };
  const without = (reason: string) => refused("ResourceUnbound", `review starts nothing: ${reason}`);

  test("is made in its workflow's component, once its fields fit the workflow's", async () => {
    const { change, asked } = await start(SERVER);
    const files = [{ name: "a.md", ref: "one" }];
    expect(await change("createTask", { workflow: "tally", event: "arrive", fields: { name: "one", other: 1 }, files })).toBe("made");
    expect(asked("create")).toEqual([{ workflow: "tally", event: "arrive", fields: { name: "one" }, files }]);
    await expect(change("createTask", { workflow: "tally", fields: { name: 7 } })).rejects.toMatchObject(invalid);
    await expect(change("createTask", { workflow: "gone", fields: {} })).rejects.toMatchObject(
      refused("WorkflowNotRegistered", "workflow gone is not installed in this organization"),
    );
    expect(asked("create")).toHaveLength(1);
  });

  test("is made without reading how its workflow's resources were last used", async () => {
    const { change } = await start({
      ...SERVER,
      get recent(): never {
        throw new Error("the runs were read");
      },
    });
    expect(await change("createTask", { workflow: "review", fields: {} })).toBe("made");
  });

  test("is neither made nor sent back while a resource of its workflow is unbound, which the refusal names", async () => {
    const { change, calls } = await start({
      ...UNBOUND,
      tasks: { t1: TASK },
      resources: { code: { provider: "git-host", type: "repository", permissions: [] }, judge: Option.getOrThrow(Record.get(RESOURCES, "judge")) },
    });
    const both = without(
      "resource code of review is unbound (the organization bound it to nothing); resource judge of review is unbound (the organization bound it to nothing)",
    );
    await expect(change("createTask", { workflow: "review", fields: {} })).rejects.toMatchObject(both);
    await expect(change("requeueTask", { workflow: "review", task: "t1", event: "arrive", note: "again" })).rejects.toMatchObject(both);
    expect(calls).toEqual([]);
  });

  test("starts again as soon as the connector has its connection back, which the binding kept", async () => {
    const { change } = await start({
      ...SERVER,
      bindings: [{ ...BOUND.code, connection: "github:g9" }],
      resources: { code: { provider: "git-host", type: "repository", permissions: [] } },
    });
    await expect(change("createTask", { workflow: "review", fields: {} })).rejects.toMatchObject(
      without("resource code of review is unbound (its connection github:g9 is no longer one of the organization's)"),
    );
    await change("bindResource", { ...CODE, connection: "github:g2", instance: "acme/app", immutableId: CODE_ID });
    expect(await change("createTask", { workflow: "review", fields: {} })).toBe("made");
  });

  test("is sent back with a note, and with some of its fields changed where they are given", async () => {
    const { change, asked } = await start(KNOWN);
    const again = { task: "t1", event: "arrive", note: "again" };
    expect(await change("requeueTask", { workflow: "tally", ...again })).toEqual(NULL);
    for (const fields of [{ name: "two" }, {}]) await change("requeueTask", { workflow: "tally", ...again, fields });
    expect(asked("requeue")).toEqual([again, { ...again, fields: { name: "two" } }, { ...again, fields: { name: "one" } }]);
    await expect(change("requeueTask", { workflow: "tally", ...again, task: "gone" })).rejects.toMatchObject(missing);
    await expect(change("requeueTask", { workflow: "tally", ...again, fields: { name: 7 } })).rejects.toMatchObject(invalid);
    expect(asked("requeue")).toHaveLength(3);
  });

  test("keeps the fields a change leaves out", async () => {
    const { change, asked } = await start(KNOWN);
    expect(await change("setTaskFields", { workflow: "tally", task: "t1", fields: {} })).toEqual(NULL);
    await change("setTaskFields", { workflow: "tally", task: "t1", fields: { name: "two" } });
    expect(asked("setFields")).toEqual([
      { task: "t1", fields: { name: "one" } },
      { task: "t1", fields: { name: "two" } },
    ]);
    await expect(change("setTaskFields", { workflow: "tally", task: "gone", fields: {} })).rejects.toMatchObject(missing);
    await expect(change("setTaskFields", { workflow: "tally", task: "t1", fields: { name: 7 } })).rejects.toMatchObject(invalid);
    expect(asked("setFields")).toHaveLength(2);
  });
});

describe("the tasks a sub-workflow step waits for", () => {
  const parent = { workflow: "review", step: "write", task: "t1", flow: "f1" };
  const entry = (entryIndex: number, name: unknown = String(entryIndex)) => ({ entryIndex, fields: { name }, files: [] });
  const hand = (...entries: ReadonlyArray<object>) => ({ parent, workflow: "tally", entries });

  test("are made once each in the other workflow, and recorded on the parent", async () => {
    const { change, asked } = await start({ ...SERVER, recorded: { 0: {}, 1: { task: "made before" } } });
    expect(await change("startSubWorkflowTasks", hand(entry(0), entry(1), entry(2)))).toEqual(NULL);
    expect(asked("create")).toEqual([{ workflow: "tally", fields: { name: "0" }, files: [], parent: { ...parent, entryIndex: 0 } }]);
    expect(asked("recordSubWorkflowTask")).toEqual([{ flow: "f1", entryIndex: 0, task: "made" }]);
  });

  test("have fields their workflow takes", async () => {
    const { change, calls } = await start({ ...SERVER, recorded: { 0: {} } });
    await expect(change("startSubWorkflowTasks", hand(entry(0, 7)))).rejects.toMatchObject({ data: { tag: "InvalidTaskFields" } });
    expect(calls).toEqual([]);
  });

  test("are told to the parent when they end", async () => {
    const { change, asked } = await start(SERVER);
    const ended = { task: "t9", workflow: "tally", endState: "done", fields: { name: "one" } };
    expect(await change("subWorkflowTaskEnded", { parent: { ...parent, entryIndex: 2 }, ...ended })).toEqual(NULL);
    expect(asked("subWorkflowTaskEnded")).toEqual([{ ...ended, flow: "f1", entryIndex: 2 }]);
  });
});

describe("a run's result", () => {
  const running = { status: "running", workflow: "review", step: "write", task: "t1" };
  const TASKS = {
    t1: { fields: { name: "own" }, files: [] },
    t2: {
      fields: { name: "one" },
      files: [
        { name: "a.md", ref: "old" },
        { name: "b.md", ref: "kept" },
      ],
    },
  };
  const WRITING: Server = { ...SERVER, runs: { r1: running }, tasks: TASKS, maybeTasks: Option.some({ read: ["tally"], write: ["tally", "review"] }) };
  const done = { workflow: "review", run: "r1", endState: "done" };
  const other = { workflow: "tally", task: "t2", note: "see this" };
  const by = { workflow: "review", step: "write", task: "t1" };

  test("ends the run in its component, with its fields and listed items as its workflow keeps them", async () => {
    const { change, asked } = await start(SERVER);
    const more = { run: "r1", endState: "done", note: "n", files: [{ name: "a.md", ref: "one" }] };
    expect(
      await change("complete", { workflow: "tally", ...more, fields: { name: "one", other: 1 }, listed: [{ name: "a", other: 1 }, { name: "b" }] }),
    ).toEqual(NULL);
    await change("complete", { workflow: "tally", run: "r1", endState: "done" });
    expect(asked("complete")).toEqual([
      { workflow: "tally", ...more, fields: { name: "one" }, listed: [{ name: "a" }, { name: "b" }] },
      { workflow: "tally", run: "r1", endState: "done" },
    ]);
    for (const wrong of [{ fields: { name: 7 } }, { listed: [{ name: "a" }, {}] }])
      await expect(change("complete", { workflow: "tally", ...more, ...wrong })).rejects.toMatchObject({ data: { tag: "InvalidTaskFields" } });
    expect(asked("complete")).toHaveLength(2);
  });

  test("writes to other tasks, whose other fields and files stay", async () => {
    const { change, asked } = await start(WRITING);
    await change("complete", {
      ...done,
      others: [{ ...other, fields: { name: "two" }, files: [{ name: "a.md", ref: "new" }], requeue: { event: "arrive" } }, { ...other, fields: {} }, other],
    });
    expect(asked("writeOther")).toEqual([
      {
        task: "t2",
        note: "see this",
        by,
        fields: { name: "two" },
        files: [
          { name: "b.md", ref: "kept" },
          { name: "a.md", ref: "new" },
        ],
        requeue: { event: "arrive" },
      },
      { task: "t2", note: "see this", by, fields: { name: "one" } },
      { task: "t2", note: "see this", by },
    ]);
    expect(asked("complete")).toEqual([done]);
  });

  test("says which other tasks it skipped, and why", async () => {
    const { change, asked } = await start({ ...WRITING, writes: "it is in a step" });
    await change("complete", { ...done, others: [{ ...other, workflow: "review", task: "t1" }, { ...other, task: "gone" }, other, { ...other, task: "t1" }] });
    expect(asked("complete")).toEqual([
      {
        ...done,
        skippedOthers: [
          { workflow: "review", task: "t1", reason: "it is the run's own task, whose result is the run's own outcome" },
          { workflow: "tally", task: "gone", reason: "there is no such task in tally" },
          { workflow: "tally", task: "t2", reason: "it is in a step" },
          { workflow: "tally", task: "t1", reason: "it is in a step" },
        ],
      },
    ]);
    expect(asked("writeOther")).toHaveLength(2);
  });

  test.each([
    {
      name: "its step lists no workflow to write",
      maybeTasks: Option.none(),
      message: "step write of review may not write tasks of tally: its access lists no workflow to write",
    },
    {
      name: "its step may only read them",
      maybeTasks: Option.some({ read: ["tally"], write: [] }),
      message: "step write of review may not write tasks of tally: its access lists no workflow to write",
    },
    {
      name: "its step may write only another's",
      maybeTasks: Option.some({ read: [], write: ["review", "drafts"] }),
      message: "step write of review may not write tasks of tally: its access lets it write only review, drafts",
    },
  ])("writes to no other task, and ends no run, when $name", async ({ maybeTasks, message }) => {
    const { change, calls } = await start({ ...WRITING, maybeTasks });
    await expect(change("complete", { ...done, others: [{ ...other, workflow: "review", task: "t2" }, other] })).rejects.toMatchObject({
      data: { tag: "AccessRefused" },
    });
    await expect(change("complete", { ...done, others: [other] })).rejects.toMatchObject(refused("AccessRefused", message));
    expect(calls).toEqual([]);
  });

  test("writes to no other task with fields its workflow refuses", async () => {
    const { change, calls } = await start(WRITING);
    await expect(change("complete", { ...done, others: [{ ...other, fields: { name: 7 } }] })).rejects.toMatchObject({ data: { tag: "InvalidTaskFields" } });
    expect(calls).toEqual([]);
  });

  const ENDED = [
    { run: "gone", state: "missing" },
    { run: "old", state: "failed" },
  ];
  test.each(ENDED)("reaches another task from no run that is $state", async ({ run, state }) => {
    const { change, read, calls } = await start({ ...WRITING, runs: { r1: running, old: { ...running, status: "failed" } } });
    const stopped = refused("StepRunNotRunning", `run ${run} of review is ${state}, not running`);
    await expect(change("complete", { ...done, run, others: [other] })).rejects.toMatchObject(stopped);
    await expect(read("findTasks", { workflow: "review", run, in: "tally", limit: 5 })).rejects.toMatchObject(stopped);
    expect(calls).toEqual([]);
  });

  test("finds the tasks of a workflow its step may read, and of no other", async () => {
    const { read, asked } = await start(WRITING);
    const wanted = { where: { name: "one" }, at: { step: "count" }, limit: 5 };
    expect(await read("findTasks", { workflow: "review", run: "r1", in: "tally", ...wanted })).toEqual([{ taskId: "t1", fields: {}, workflow: "tally" }]);
    expect(asked("find")).toEqual([{ workflow: "tally", ...wanted }]);
    await expect(read("findTasks", { workflow: "review", run: "r1", in: "review", limit: 5 })).rejects.toMatchObject(
      refused("AccessRefused", "step write of review may not read tasks of review: its access lets it read only tally"),
    );
  });

  test("reads its access from the graph that is registered, where its workflow's own workers bring models", async () => {
    const own: Server = {
      ...WRITING,
      resources: { judge: Option.getOrThrow(Record.get(RESOURCES, "judge")) },
      groups: { judging: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] } },
      workerModels: ["judge"],
    };
    const find = async (server: Server) => (await start(server)).read("findTasks", { workflow: "review", run: "r1", in: "tally", limit: 5 });
    expect(await find(own)).toHaveLength(1);
    await expect(find({ ...own, registered: (usual, graph) => ({ ...usual, graph: { ...graph, steps: [] } }) })).rejects.toMatchObject({
      data: { tag: "AccessRefused" },
    });
    expect(await find({ ...WRITING, registered: () => NULL })).toHaveLength(1);
  });

  test("fails and is kept alive in its component", async () => {
    const { change, asked } = await start(SERVER);
    const failure = { run: "r1", error: "boom", outside: { service: "claude", reason: "busy" } };
    expect(await change("fail", { workflow: "tally", ...failure })).toEqual(NULL);
    expect(await change("heartbeat", { workflow: "tally", run: "r1", leaseMs: 5 })).toEqual(NULL);
    expect([asked("fail"), asked("heartbeat")]).toEqual([[failure], [{ run: "r1", leaseMs: 5 }]]);
  });
});

describe("a timer's turn", () => {
  const tick = { workflow: "review", event: "arrive", generation: 7 };
  const HELD = [{ limit: { limit: 95, setAt: 1 }, reading: { used: 95, readAt: 10 } }];
  const turn = async (server: Server) => {
    const { change, calls } = await start(server);
    expect(await change("timerTurnDue", tick)).toEqual(NULL);
    return calls;
  };

  test("starts once every resource is bound", async () => {
    expect(await turn(SERVER)).toEqual([{ name: "startTimerTurn", args: tick }]);
    expect(await turn({ ...SERVER, bindings: Object.values(BOUND).filter(({ resource }) => resource !== "code") })).toEqual([
      {
        name: "refuseTimerTurn",
        args: { ...tick, reason: "review starts nothing: resource code of review is unbound (the organization bound it to nothing)" },
      },
    ]);
  });

  test("that begins with an agent waits while the spending limit holds", async () => {
    const agent: Server = { ...SERVER, isAgent: true };
    expect(await turn({ ...agent, spending: HELD })).toEqual([
      { name: "refuseTimerTurn", args: { ...tick, reason: "the organization's spending limit holds agent steps" } },
    ]);
    expect(await turn({ ...SERVER, spending: HELD })).toEqual([{ name: "startTimerTurn", args: tick }]);
    expect(await turn({ ...agent, spending: [{ limit: { limit: 95, setAt: 1 }, reading: { used: 94, readAt: 10 } }] })).toEqual([
      { name: "startTimerTurn", args: tick },
    ]);
  });
});

describe("the organization's own code", () => {
  test("binds a resource by its declaration, where it says which one it means", async () => {
    const { change, rows } = await start(UNBOUND);
    const args = { ...CODE, connection: "github:g1", instance: "acme/app", immutableId: CODE_ID };
    for (const wrong of [
      { provider: "compute", type: "repository" },
      { provider: "git-host", type: "file" },
      { provider: "git-host" },
      { type: "repository" },
      { provider: "git-host", type: "repository", resource: "gone" },
    ]) {
      await expect(change("bindResource", { ...args, ...wrong })).rejects.toThrow("Named resource does not match the workflow declaration");
    }
    expect(await rows()).toEqual([]);
    await change("bindResource", { ...args, provider: "git-host", type: "repository" });
    expect(await rows()).toEqual([BOUND.code]);
  });

  test("reads every workflow's budgets, and none for one that isn't registered", async () => {
    const { read } = await start({ ...SERVER, registered: () => NULL });
    expect(await read("budgets")).toEqual([
      { workflow: "review", budgets: NULL },
      { workflow: "tally", budgets: { agents: 0, cpu: 1 } },
    ]);
  });

  test("changes budgets and queues, prunes and removes in the components", async () => {
    const { change, act, asked } = await start(SERVER);
    const front = { workflow: "tally", tasks: ["t1"], note: "first" };
    expect(await change("moveToFront", front)).toEqual({ moved: ["t1"], notWaiting: [] });
    await change("setBudgets", { workflow: "tally", budgets: { agents: 0, cpu: 2 } });
    expect(await act("prune", { now: 7 })).toEqual([
      { workflow: "review", runs: 1 },
      { workflow: "tally", runs: 1 },
    ]);
    await act("prune");
    await act("remove");
    expect([asked("moveToFront"), asked("setBudgets"), asked("remove")]).toEqual([
      [front],
      [{ workflow: "tally", budgets: { agents: 0, cpu: 2 } }],
      [{ workflow: "review" }, { workflow: "tally" }],
    ]);
    expect(asked("pruneNow")).toEqual([{ workflow: "review", now: 7 }, { workflow: "tally", now: 7 }, { workflow: "review" }, { workflow: "tally" }]);
  });

  test("records what is spent, which decides whether the limit holds", async () => {
    const { change, read } = await start({ ...SERVER, spending: [{ limit: { limit: 95, setAt: 1 } }] });
    const record = (report: object) => change("recordSpendingReading", { read: report });
    expect(await record({ kind: "read", reading: { used: 96, readAt: 10 } })).toEqual(NULL);
    await record({ kind: "failed", failure: { error: "the usage endpoint answered 500", at: 20 } });
    expect(await read("spendingLimit")).toEqual({
      limit: { limit: 95, setAt: 1 },
      reading: { used: 96, readAt: 10 },
      failedSince: { error: "the usage endpoint answered 500", at: 20 },
      holds: true,
    });
    await record({ kind: "read", reading: { used: 3, readAt: 30, resetsAt: 40 } });
    await record({ kind: "read", reading: { used: 99, readAt: 20 } });
    await record({ kind: "failed", failure: { error: "late", at: 25 } });
    expect(await read("spendingLimit")).toMatchObject({ reading: { used: 3, readAt: 30, resetsAt: 40 }, failedSince: NULL, holds: false });
  });
});

describe("the counts of a workflow", () => {
  const generate = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
  const AGENT: Server = {
    ...SERVER,
    isAgent: true,
    resources: { opus: generate, spare: generate, code: Option.getOrThrow(Record.get(RESOURCES, "code")) },
    lists: ["opus", "spare"],
    bindings: [BOUND.opus, BOUND.spare, BOUND.code],
  };
  const GROUPED: Server = {
    ...AGENT,
    maybeGroup: Option.some("writer"),
    groups: {
      writer: {
        kind: "agent",
        choices: [
          { resource: "opus", model: "big" },
          { resource: "spare", model: "small" },
        ],
      },
    },
  };
  const full = { capacity: () => ({ available: false }) };
  const Counts = Schema.Struct({ steps: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]) });
  const stepOf = async (server: Server) => Schema.decodeUnknownSync(Counts)(await (await start(server)).read("counts", { workflow: "review" })).steps[0];
  const usual = { step: "write", tasks: 0 };
  const modelPriority = ["one", "two"];
  const blockedReason = "Waiting for model account capacity";

  test("say which accounts an agent's step tries, and that it waits for one while none has room", async () => {
    expect(await stepOf(AGENT)).toEqual({ ...usual, modelPriority });
    expect(await stepOf({ ...AGENT, ...full })).toEqual({ ...usual, modelPriority, blockedReason });
    expect(await stepOf({ ...AGENT, capacity: (instance) => ({ available: instance === "two" }) })).toEqual({ ...usual, modelPriority });
    expect(await stepOf(GROUPED)).toEqual(usual);
    expect(await stepOf({ ...GROUPED, ...full })).toEqual({ ...usual, blockedReason });
  });

  test.each([
    { name: "nothing waits", more: { waiting: {} } },
    { name: "the spending limit holds agents back", more: { spending: [{ limit: { limit: 1, setAt: 1 }, reading: { used: 1, readAt: 1 } }] } },
  ])("name no wait for an account where $name", async ({ more }) => {
    expect(await stepOf({ ...AGENT, ...full, ...more })).toEqual({ ...usual, modelPriority });
    expect(await stepOf({ ...GROUPED, ...full, ...more })).toEqual(usual);
  });

  test("name no wait for an account where another resource is unbound, or the worker brings the model", async () => {
    expect(await stepOf({ ...AGENT, ...full, bindings: [BOUND.opus, BOUND.spare] })).toEqual({ ...usual, modelPriority });
    expect(await stepOf({ ...AGENT, ...full, bindings: [BOUND.opus, BOUND.code] })).toEqual(usual);
    expect(await stepOf({ ...GROUPED, ...full, workerModels: ["opus"] })).toEqual(usual);
  });

  test("are the component's own for a workflow without models", async () => {
    expect(await stepOf({ ...SERVER, bindings: [] })).toEqual(usual);
  });
});
