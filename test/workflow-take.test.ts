import { describe, expect, setSystemTime, test } from "bun:test";
import type { WorkflowGraph } from "@jive-sh/workflow-platform";
import { Option, Predicate, Record, Schema } from "effect";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NULL, ORGANIZATION } from "./callers";
import { BOUND, graphOf, RESOURCES, review, SERVER, start, type Server } from "./workflow-server";

/**
 * What a worker is given: the task that has waited longest in front of a step it may run, with what the step's resources
 * are bound to and the model its run may use. Which model that is, and why, is in workflow-resources.test.ts.
 */
const generate = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
const judge = Option.getOrThrow(Record.get(RESOURCES, "judge"));
const WRITE = { workflow: "review", step: "write" };
const COUNT = { workflow: "tally", step: "count" };
const BOTH: Server = { ...SERVER, waiting: { review: 2, tally: 1 } };
/** An agent's step without a group of models, as the platform registered it before there were groups. */
const AGENT: Server = {
  ...SERVER,
  isAgent: true,
  resources: { spare: generate, judge, opus: generate },
  lists: ["opus", "judge", "spare"],
  bindings: [BOUND.opus, BOUND.spare, BOUND.judge],
};
const WRITER = {
  writer: {
    kind: "agent",
    choices: [
      { resource: "opus", model: "big" },
      { resource: "spare", model: "small" },
    ],
  },
};
const GROUPED: Server = {
  ...AGENT,
  resources: { opus: generate, spare: generate },
  lists: ["opus", "spare"],
  bindings: [BOUND.opus, BOUND.spare],
  maybeGroup: Option.some("writer"),
  groups: WRITER,
};

const take = async (server: Server, steps: ReadonlyArray<object>, more: object = {}) => {
  const started = await start(server);
  const ask = (again: object = {}) =>
    started.change("take", { worker: "laptop", leaseMs: 1000, steps, modelPriority: true, modelGroups: true, managed: true, ...more, ...again });
  const answer = await ask();
  return { ...started, ask, answer };
};
const from = (workflow: string) => expect.objectContaining({ workflow });

describe("the task a worker is given", () => {
  test("is the one that has waited longest, of every workflow it asks for", async () => {
    expect((await take(BOTH, [WRITE, COUNT])).answer).toEqual(from("tally"));
    expect((await take({ ...BOTH, waiting: { review: 1, tally: 2 } }, [COUNT, WRITE])).answer).toEqual(from("review"));
    const { answer, asked } = await take(BOTH, [WRITE]);
    expect(answer).toEqual(from("review"));
    expect(asked("take")).toEqual([{ worker: "laptop", leaseMs: 1000, steps: [WRITE] }]);
  });

  test("is the first it asks for of two that have waited as long", async () => {
    const both = { ...BOTH, waiting: { review: 1, tally: 1 } };
    expect([(await take(both, [WRITE, COUNT])).answer, (await take(both, [COUNT, WRITE])).answer]).toEqual([from("review"), from("tally")]);
  });

  test("is none where none waits, or it asks for no step the workflow has", async () => {
    for (const [server, steps] of [
      [{ ...BOTH, waiting: {} }, [WRITE, COUNT]],
      [BOTH, []],
      [BOTH, [{ ...WRITE, step: "gone" }]],
    ] as const) {
      const { answer, calls } = await take(server, steps);
      expect(answer).toEqual(NULL);
      expect(calls).toEqual([]);
    }
    await expect(take(BOTH, [{ workflow: "gone", step: "x" }])).rejects.toMatchObject({ data: { tag: "WorkflowNotRegistered" } });
  });

  test("comes with what its step's resources are bound to, and no other's", async () => {
    const { workflow: _workflow, resource: _resource, ...code } = BOUND.code;
    expect((await take({ ...SERVER, lists: ["code"] }, [WRITE])).answer).toHaveProperty("resources", { code });
    expect((await take(BOTH, [COUNT])).answer).toEqual({ ...COUNT, run: "new", task: { id: "t1" } });
  });

  test("is never of a workflow with an unbound resource, which keeps no other workflow's from it", async () => {
    const unbound = { ...BOTH, bindings: [BOUND.code], waiting: { review: 1, tally: 2 } };
    const { answer, calls } = await take(unbound, [WRITE]);
    expect(answer).toEqual(NULL);
    expect(calls).toEqual([]);
    expect((await take(unbound, [WRITE, COUNT])).answer).toEqual(from("tally"));
  });
});

describe("while the spending limit holds", () => {
  const spent = (used: number) => ({ limit: { limit: 95, setAt: 1 }, reading: { used, readAt: 10 } });
  const HELD: Server = { ...AGENT, waiting: { review: 1, tally: 2 }, spending: [spent(95)] };

  test("a worker is given code steps, and no agent's", async () => {
    expect((await take(HELD, [WRITE])).answer).toEqual(NULL);
    expect((await take(HELD, [WRITE, COUNT])).answer).toEqual(from("tally"));
    expect((await take({ ...HELD, spending: [spent(94)] }, [WRITE, COUNT])).answer).toEqual(from("review"));
    expect((await take({ ...HELD, spending: [{ reading: { used: 1000, readAt: 10 } }] }, [WRITE])).answer).toEqual(from("review"));
  });

  test("a worker that asks for no agent's step doesn't read the limit, whose readings then never make it try again", async () => {
    const twice = { ...HELD, spending: [spent(95), spent(95)] };
    expect((await take(twice, [COUNT])).answer).toEqual(from("tally"));
    await expect(take(twice, [WRITE, COUNT])).rejects.toThrow();
  });
});

describe("an agent's step that names its models and no group", () => {
  const using = (resource: string) => expect.objectContaining({ modelResource: resource });
  const Taken = Schema.Struct({ modelResource: Schema.String });

  test("uses the first with room, asked as the workflow, and no classifier", async () => {
    const { answer, app } = await take(AGENT, [WRITE]);
    expect(answer).toEqual(using("opus"));
    expect(await app.run(({ db }) => db.query("modelRunClaims").withIndex("by_creation_time").take(256))).toMatchObject([
      { workflow: "review", run: "new", resource: "opus", connection: "models:a1", instance: "one" },
    ]);
    expect((await take({ ...AGENT, capacity: (instance) => ({ available: instance !== "one" }) }, [WRITE])).answer).toEqual(using("spare"));
    const none = await take({ ...AGENT, capacity: (instance) => ({ available: instance === "jev" }) }, [WRITE]);
    expect(none.answer).toEqual(NULL);
    expect(none.calls).toEqual([]);
  });

  test("leaves an account to the live run that holds it, and takes it over once that run has ended", async () => {
    const held: Server = { ...AGENT, claims: [{ run: "r1" }], runs: { r1: { status: "running" } } };
    expect((await take(held, [WRITE])).answer).toEqual(using("spare"));
    const { answer, app } = await take({ ...held, runs: { r1: { status: "ended" } } }, [WRITE]);
    expect(answer).toEqual(using("opus"));
    expect(await app.run(({ db }) => db.query("modelRunClaims").withIndex("by_creation_time").take(256))).toHaveLength(1);
  });

  test("is given to no worker that can't use the account picked for it", async () => {
    expect((await take(AGENT, [WRITE], { modelPriority: false })).answer).toEqual(NULL);
    expect((await take(GROUPED, [WRITE], { modelGroups: false })).answer).toEqual(NULL);
    expect((await take(GROUPED, [WRITE], { modelPriority: false })).answer).toMatchObject({ modelChoice: { resource: "opus", model: "big" } });
  });

  test("probes no account while no task waits for it", async () => {
    const asked: Array<string> = [];
    const idle = {
      waiting: {},
      capacity: (instance: string) => {
        asked.push(instance);
        return { available: true };
      },
    };
    for (const server of [AGENT, GROUPED]) expect((await take({ ...server, ...idle }, [WRITE])).answer).toEqual(NULL);
    expect(asked).toEqual([]);
  });

  test("comes with what the step is bound to beside the models it could have used", async () => {
    const { answer } = await take(GROUPED, [WRITE]);
    expect(answer).toMatchObject({ modelResource: "opus" });
    expect(Object.keys(Schema.decodeUnknownSync(Schema.Struct({ resources: Schema.Record(Schema.String, Schema.Unknown) }))(answer).resources)).toEqual([
      "opus",
    ]);
    expect(Schema.is(Taken)((await take({ ...SERVER, lists: ["code"] }, [WRITE])).answer)).toBe(false);
  });

  test.each([
    { name: "another model", gives: { modelChoice: { resource: "opus", model: "small", connector: "The claude" } } },
    { name: "another connector's", gives: { modelChoice: { resource: "opus", model: "big", connector: "Another" } } },
    { name: "another resource", gives: { modelChoice: { resource: "spare", model: "big", connector: "The claude" } } },
    { name: "none", gives: {} },
  ])("is taken back when the component gave the run $name", async ({ gives }) => {
    await expect(take({ ...GROUPED, gives: () => ({ ...WRITE, ...gives }) }, [WRITE])).rejects.toThrow("The claimed model differs from the authorized choice.");
  });
});

describe("a workflow whose own workers bring its models", () => {
  const LOCAL: Server = { ...GROUPED, workerModels: ["opus", "spare"], bindings: [] };
  const offers = [{ workflow: "review", resource: "opus", model: "big", connector: "Codex", available: true }];
  const report = (more: object = {}) => ({ workflow: "review", version: "1.0.0", account: "me", device: "laptop", offers, ...more });
  const reporting = (...reports: ReadonlyArray<object>) => ({ modelReports: reports });
  const reportsOf = async ({ app }: Pick<Awaited<ReturnType<typeof take>>, "app">) =>
    app.run(({ db }) => db.query("workerModelReports").withIndex("by_creation_time").take(256));

  test("gives its tasks to a worker that reports its models and the version that is registered", async () => {
    const taken = await take(LOCAL, [WRITE], reporting(report()));
    expect(taken.answer).toMatchObject({ modelChoice: { resource: "opus", model: "big", connector: "Codex" } });
    expect(await reportsOf(taken)).toMatchObject([report()]);
  });

  test("keeps the newest report of each account for three minutes, and none of a worker that may bring no models", async () => {
    setSystemTime(new Date(1_000_000));
    try {
      const taken = await take({ ...LOCAL, waiting: {} }, [WRITE], reporting(report()));
      setSystemTime(new Date(2_000_000));
      await taken.ask(reporting(report({ offers: [] })));
      await taken.ask(reporting(report({ account: "you" })));
      expect(await reportsOf(taken)).toMatchObject([
        { account: "me", offers: [], expiresAt: 2_180_000 },
        { account: "you", offers, expiresAt: 2_180_000 },
      ]);
    } finally {
      setSystemTime();
    }
    for (const flag of [{ managed: false }, { modelGroups: false }]) {
      const taken = await take(LOCAL, [WRITE], { ...reporting(report()), ...flag });
      expect(taken.answer).toEqual(NULL);
      expect(await reportsOf(taken)).toEqual([]);
    }
  });

  test.each([
    { name: "nothing", server: LOCAL, reports: [] },
    { name: "another version", server: LOCAL, reports: [report({ version: "0.9.0" })] },
    { name: "models for another device", server: LOCAL, reports: [report({ device: "other" })] },
    { name: "models of another workflow", server: LOCAL, reports: [report({ workflow: "tally" })] },
    { name: "a workflow that isn't registered", server: { ...LOCAL, registered: () => NULL }, reports: [report()] },
    {
      name: "a workflow registered from another package",
      server: { ...LOCAL, registered: (usual: object) => ({ ...usual, package: { name: "another", version: "1.0.0" } }) },
      reports: [report()],
    },
    {
      name: "a workflow registered from another repository",
      server: { ...LOCAL, registered: (usual: object) => ({ ...usual, package: { name: "review-workflow", version: "1.0.0", repository: "elsewhere" } }) },
      reports: [report()],
    },
    {
      name: "a workflow registered with another graph",
      server: { ...LOCAL, registered: (usual: object, graph: WorkflowGraph) => ({ ...usual, graph: { ...graph, description: "another" } }) },
      reports: [report()],
    },
  ])("gives nothing to a worker that reports $name", async ({ server, reports }) => {
    const taken = await take(server, [WRITE], reporting(...reports));
    expect(taken.answer).toEqual(NULL);
    expect(taken.calls).toEqual([]);
    expect(await reportsOf(taken)).toEqual([]);
  });

  test("gives no task of its other steps either to a worker that reports nothing", async () => {
    const CHECK = { workflow: "review", step: "check" };
    expect((await take(LOCAL, [CHECK])).answer).toEqual(NULL);
    expect((await take(LOCAL, [CHECK], reporting(report()))).answer).toEqual(from("review"));
  });

  test("skips rewriting workerModelReports when unchanged within half its TTL, renews after half TTL, and writes immediately on change", async () => {
    setSystemTime(new Date(1_000_000));
    try {
      const taken = await take({ ...LOCAL, waiting: {} }, [WRITE], reporting(report()));
      expect(await reportsOf(taken)).toMatchObject([{ account: "me", expiresAt: 1_180_000 }]);
      setSystemTime(new Date(1_005_000));
      await taken.ask(reporting(report()));
      expect(await reportsOf(taken)).toMatchObject([{ account: "me", expiresAt: 1_180_000 }]);
      setSystemTime(new Date(1_089_999));
      await taken.ask(reporting(report()));
      expect(await reportsOf(taken)).toMatchObject([{ account: "me", expiresAt: 1_180_000 }]);
      setSystemTime(new Date(1_090_000));
      await taken.ask(reporting(report()));
      expect(await reportsOf(taken)).toMatchObject([{ account: "me", expiresAt: 1_270_000 }]);
      setSystemTime(new Date(1_091_000));
      await taken.ask(reporting(report({ offers: [] })));
      expect(await reportsOf(taken)).toMatchObject([{ account: "me", offers: [], expiresAt: 1_271_000 }]);
    } finally {
      setSystemTime();
    }
  });

  test("batches oldestTakeable to one component call when idle and avoids redundant prechecks on a single waiting step", async () => {
    const CHECK = { workflow: "review", step: "check" };
    const idle = await take({ ...GROUPED, waiting: {} }, [WRITE, CHECK]);
    expect(idle.answer).toEqual(NULL);
    expect(idle.oldestTakeableCalls).toHaveLength(1);
    const single = await take(GROUPED, [WRITE]);
    expect(single.answer).toMatchObject({ modelChoice: { resource: "opus", model: "big" } });
    expect(single.oldestTakeableCalls).toHaveLength(1);
    expect(single.asked("take")).toHaveLength(1);
  });

  test("takes no report of a workflow the worker asks no step of", async () => {
    expect(await reportsOf(await take(LOCAL, [COUNT], reporting(report())))).toEqual([]);
  });

  describe("while it is still registered as it was before them", () => {
    const old =
      (change: (graph: WorkflowGraph) => object = () => ({})) =>
      (usual: object, graph: WorkflowGraph) => {
        const before = {
          ...graph,
          steps: graph.steps.map((step) => {
            const { modelGroup: _modelGroup, access: _access, ...rest } = step;
            return { ...rest, kind: "code" as const };
          }),
        };
        Reflect.deleteProperty(before, "modelGroups");
        Reflect.deleteProperty(before, "resources");
        return { ...usual, package: { name: "review-workflow", version: "0.9.0" }, graph: { ...before, ...change(before) } };
      };
    const DRAINING: Server = { ...LOCAL, registered: old() };
    const before = reporting(report({ version: "0.9.0" }));

    test("lets a worker of that version finish what has begun, and gives it none of the new models", async () => {
      const { answer, asked, ...taken } = await take(DRAINING, [WRITE], before);
      expect(asked("take")).toEqual([{ worker: "laptop", leaseMs: 1000, steps: [{ ...WRITE, drainOnly: true }] }]);
      expect(answer).toEqual({ ...WRITE, drainOnly: true, run: "new", task: { id: "t1" } });
      expect(await reportsOf(taken)).toEqual([]);
      expect((await take({ ...DRAINING, registered: old(() => ({ resources: {} })) }, [WRITE], before)).answer).toEqual(from("review"));
    });

    test("gives nothing to a worker of a version before that one", async () => {
      expect((await take(DRAINING, [WRITE], reporting(report({ version: "0.8.0" })))).answer).toEqual(NULL);
    });

    const withStep = (more: object) => old(({ steps }) => ({ steps: steps.map((step) => ({ ...step, ...more })) }));
    test.each([
      { name: "has models of its own", server: { ...DRAINING, registered: old(() => ({ modelGroups: {} })) } },
      { name: "has resources of its own", server: { ...DRAINING, registered: old(() => ({ resources: { code: generate } })) } },
      { name: "runs the step on a machine", server: { ...DRAINING, registered: withStep({ machine: { resource: "machines" } }) } },
      { name: "gives the step resources", server: { ...DRAINING, registered: withStep({ access: { services: [], resources: ["code"] } }) } },
      { name: "doesn't have the step", server: { ...DRAINING, registered: old(() => ({ steps: [] })) } },
      {
        name: "is replaced by one with a resource its workers don't bring",
        server: { ...DRAINING, resources: { ...DRAINING.resources, judge }, bindings: [BOUND.judge] },
      },
    ])("gives nothing where the graph it is registered with $name", async ({ server }) => {
      const { answer, calls } = await take(server, [WRITE], before);
      expect(answer).toEqual(NULL);
      expect(calls).toEqual([]);
    });

    test("holds an agent's step of the old graph back at the spending limit too", async () => {
      const spending = [{ limit: { limit: 1, setAt: 1 }, reading: { used: 1, readAt: 1 } }];
      expect((await take({ ...DRAINING, spending }, [WRITE], before)).answer).toEqual(from("review"));
      expect((await take({ ...DRAINING, registered: withStep({ kind: "agent" }), spending }, [WRITE], before)).answer).toEqual(NULL);
    });
  });
});

describe("a machine the launcher started", () => {
  const machine = {
    image: "worker",
    command: ["run"],
    cpus: 1,
    memoryGib: 1,
    timeoutSeconds: 60,
    network: { kind: "none" as const },
    filesystems: [],
    module: "review-workflow/workflows",
  };
  const onMachine = (graph: WorkflowGraph): WorkflowGraph => ({
    ...graph,
    steps: graph.steps.map((step) => (step.id === "write" ? { ...step, machine } : step)),
  });
  const device = "compute:pool/w1";
  const RESOURCED = { machines: Option.getOrThrow(Record.get(RESOURCES, "machines")), opus: generate, spare: generate };
  const MACHINE: Server = {
    ...GROUPED,
    resources: RESOURCED,
    lists: ["machines", "opus", "spare"],
    bindings: [BOUND.machines, BOUND.opus, BOUND.spare],
    define: (usual) => ({ ...usual, graph: onMachine(usual.graph) }),
    registered: (usual, graph) => ({ ...usual, graph: onMachine(graph) }),
  };
  /** What the platform calls the machine a step is due, which the launch of one is kept with. */
  const isFunction = (value: unknown): value is (input: object) => Promise<unknown> => Predicate.isFunction(value);
  const Platform = Schema.Struct({ boundMachines: Schema.declare(isFunction) });
  const Due = Schema.Struct({ byStep: Schema.ReadonlyMap(Schema.String, Schema.Struct({ identity: Schema.String })) });
  const Manifest = Schema.Struct({ version: Schema.String });
  const launched = async (server: Server): Promise<Server> => {
    const { boundMachines } = Schema.decodeUnknownSync(Platform)(
      await import(fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/src/compute/bindings.ts", import.meta.url))),
    );
    const definition = server.define({ ...review, graph: graphOf(server) });
    const { read } = await start(server);
    const due = await boundMachines({
      definition,
      maybeRegistered: Option.fromNullOr(await read("workflow", { workflow: "review" })),
      requirements: await read("resourceRequirements", { workflow: "review" }),
      mount: "compute",
      maybeScopedPool: Option.some("pool"),
      holdAgents: false,
      maybeModelAvailable: Option.none(),
      maybeModelChoiceAvailable: Option.none(),
    });
    const { identity } = Option.getOrThrow(Option.fromUndefinedOr(Schema.decodeUnknownSync(Due)(due).byStep.get("write")));
    // Since 6.3.0 a launch is its step's only while it runs the platform version this server runs.
    const { version: platformVersion } = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))(
      readFileSync(fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/package.json", import.meta.url)), "utf8"),
    );
    const { module, ...rest } = machine;
    return {
      ...server,
      launches: [
        {
          step: "write",
          deadline: Date.now() + 600_000,
          receipt: { organization: ORGANIZATION, pool: "pool", getBound: "a", removeBound: "b" },
          assignment: { mount: "compute", module, machine: rest, identity, platformVersion },
        },
      ],
    };
  };

  test("is given its step's tasks while its launch runs, as long as compute is on for this organization", async () => {
    const server = await launched(MACHINE);
    expect((await take(server, [WRITE], { worker: device })).answer).toMatchObject({ workflow: "review", modelResource: "opus" });
    for (const off of [
      { ...server, launches: [] },
      { ...server, preparation: [] },
      { ...server, preparation: [{ active: false, workerScopedPool: "pool" }] },
      { ...server, preparation: [{ organization: "another", workerScopedPool: "pool" }] },
    ]) {
      expect((await take(off, [WRITE], { worker: device })).answer).toEqual(NULL);
    }
    for (const steps of [[], [{ workflow: "", step: "write" }], [WRITE, COUNT], [{ ...WRITE, step: "check" }]])
      expect((await take(server, steps, { worker: device })).answer).toEqual(NULL);
  });

  test("brings no models of its own", async () => {
    const server = await launched({ ...MACHINE, workerModels: ["opus", "spare"], bindings: [BOUND.machines] });
    const offers = [{ workflow: "review", resource: "opus", model: "big", connector: "Codex", available: true }];
    const taken = await take(server, [WRITE], { worker: device, modelReports: [{ workflow: "review", version: "1.0.0", account: "me", device, offers }] });
    expect(taken.answer).toEqual(NULL);
    expect(await taken.app.run(({ db }) => db.query("workerModelReports").withIndex("by_creation_time").take(256))).toEqual([]);
  });
});
