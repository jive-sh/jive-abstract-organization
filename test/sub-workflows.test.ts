import { describe, expect, test } from "bun:test";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { componentsGeneric, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Order, Schema } from "effect";
import { componentFunction } from "../app/connectors/component-function";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";
import { NULL } from "./callers";
import { platformModules, platformSchema } from "./platform-component";
import schema from "./sub-workflows/convex/schema";

/**
 * Parent and child workflows of an organization, run through the workflow platform's real component under convex-test:
 * `workflowFunctions` registers them with its hooks, the parent's component schedules `startSubWorkflowTasks`, the
 * child's schedules `subWorkflowTaskEnded`, and a worker's `take` and `complete` drive the child's code step.
 */
const NAMES = ["answerQuestion", "delegate", "askEach", "delegateToMissing", "timed", "timedWithResource"] as const;
const Fields = Schema.Record(Schema.String, Schema.Unknown);
const Task = Schema.Struct({
  fields: Fields,
  places: Schema.Array(Schema.Struct({ place: Schema.String })),
});
const Child = Schema.Struct({
  run: Schema.String,
  task: Schema.Struct({ id: Schema.String, fields: Fields }),
});

const start = async () => {
  const app = convexTest(schema, {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflows.ts": () => import("./sub-workflows/convex/workflows"),
    "./convex/workflowView.ts": () => import("./sub-workflows/convex/workflowView"),
    "./convex/orphans.ts": () => import("./sub-workflows/convex/orphans"),
  });
  const components = new Map(NAMES.map((name) => [name, app.registerComponent<ComponentApi>(name, platformSchema, platformModules)]));
  const component = (name: (typeof NAMES)[number]) => Option.getOrThrow(Option.fromUndefinedOr(components.get(name)));
  /** Runs every scheduled function now due, and the ones those schedule, until none is left. */
  const settle = () => app.finishAllScheduledFunctions(() => {});
  const act = async (name: string, args: object = {}): Promise<unknown> => {
    const answer: unknown = await app.action(makeFunctionReference<"action">(name), { ...args });
    await settle();
    return answer;
  };
  const change = async (name: string, args: object): Promise<unknown> => {
    const answer: unknown = await app.mutation(makeFunctionReference<"mutation">(`workflows:${name}`), { ...args });
    await settle();
    return answer;
  };
  const read = (name: string, args: object): Promise<unknown> => app.query(makeFunctionReference<"query">(`workflows:${name}`), { ...args });
  const createTask = async (workflow: string, fields: object) => Schema.decodeUnknownSync(Schema.String)(await change("createTask", { workflow, fields }));
  const taskOf = async (workflow: string, task: string) => Schema.decodeUnknownSync(Task)(await read("task", { workflow, task }));
  /** Where a task's flows are now: `step:<id>`, `end:<state>` or `line:<id>`. */
  const placesOf = async (workflow: string, task: string) => (await taskOf(workflow, task)).places.map(({ place }) => place);
  /** A worker takes the next task waiting in front of a step: of the child's code step, where nothing else is said. */
  const take = (workflow = "answerQuestion"): Promise<unknown> =>
    app.mutation(makeFunctionReference<"mutation">("workflows:take"), { worker: "worker-1", steps: [{ workflow, step: "work" }], leaseMs: 60_000 });
  const takeChild = async () => Schema.decodeUnknownSync(Child)(await take());
  const completeChild = (run: string, endState: string, more: object = {}) => change("complete", { workflow: "answerQuestion", run, endState, ...more });
  const ownerToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: "acme",
    accountId: "account",
    isAdmin: true,
  });
  const asOwner = {
    read: (name: string, args: object = {}): Promise<unknown> =>
      app.query(makeFunctionReference<"query">(`workflowView:${name}`), {
        ...args,
        sessionToken: ownerToken,
      }),
    pause: (paused: boolean): Promise<unknown> =>
      app.mutation(makeFunctionReference<"mutation">("workflowView:setWorkflowPause"), { paused, sessionToken: ownerToken }),
  };
  await act("workflows:register");
  return { app, component, settle, act, change, read, createTask, taskOf, placesOf, take, takeChild, completeChild, asOwner };
};

test("registering records a workflow's package, and a member reads the version that is registered", async () => {
  const { app, component, asOwner } = await start();
  const source = { name: "questions", version: "1.0.0", repository: "https://github.com/example/questions" };
  const withPackage = (version: string) =>
    expect.objectContaining({ name: "answerQuestion", registered: expect.objectContaining({ package: { ...source, version } }) });
  expect(await asOwner.read("list")).toContainEqual(withPackage("1.0.0"));
  const { workflows } = component("answerQuestion");
  const { graph } = Option.getOrThrow(Option.fromNullOr(await app.query(workflows.get, { workflow: "answerQuestion" })));
  await app.mutation(workflows.register, { graph, package: { ...source, version: "1.0.1" } });
  expect(await asOwner.read("list")).toContainEqual(withPackage("1.0.1"));
});

test("a member sees the same task move from the queue into a running step", async () => {
  const { asOwner, createTask, takeChild } = await start();
  const activity = () => asOwner.read("activityRuntime", { workflow: "answerQuestion", asOf: Date.now() });
  const id = await createTask("answerQuestion", { name: "Where?" });
  expect(await activity()).toMatchObject({ workflow: { queued: [{ id }], running: [] } });
  expect((await takeChild()).task.id).toBe(id);
  expect(await activity()).toMatchObject({ workflow: { queued: [], running: [{ id }] }, steps: { work: { running: [{ id }] } } });
});

test("a timer's turn starts only when its workflow's resources are bound and its first step has room", async () => {
  const { app, component, settle, take } = await start();
  const turn = async (workflow: "timed" | "timedWithResource") => {
    const { events, tasks } = component(workflow);
    const { generation } = await app.query(tasks.migrationOwner, { workflow });
    await app.mutation(componentFunction<"mutation">(componentsGeneric(), { mount: workflow, module: "events", name: "timerTick" }), {
      workflow,
      event: "tick",
      generation,
    });
    await settle();
    return app.query(events.skippedTimerTurns, { workflow });
  };
  const counts = (workflow: "timed" | "timedWithResource") => app.query(component(workflow).workflows.counts, { workflow });
  expect(await turn("timedWithResource")).toEqual([
    { event: "tick", reason: expect.stringContaining("resource source of timedWithResource is unbound"), skipped: 1, at: expect.any(Number) },
  ]);
  expect(await counts("timedWithResource")).toMatchObject({ lines: [{ tasks: 0 }, { tasks: 0 }] });

  expect(await turn("timed")).toEqual([]);
  expect(await take("timed")).toMatchObject({ task: { fields: {} } });
  expect(await turn("timed")).toEqual([{ event: "tick", reason: "work uses 1 of its cpu budget of 1", skipped: 1, at: expect.any(Number) }]);
  expect(await counts("timed")).toMatchObject({ lines: [{ tasks: 0 }, { tasks: 0 }], steps: [{ step: "work", tasks: 1 }] });
});

describe("a sub-workflow step", () => {
  test("starts nothing in any workflow while the owner has paused them, also once they are registered again", async () => {
    const { act, asOwner, completeChild, createTask, placesOf, settle, take, takeChild } = await start();
    const begun = await createTask("delegate", { name: "already started" });
    const { run, task } = await takeChild();
    expect(task.fields["name"]).toBe("already started");
    await asOwner.pause(true);
    await completeChild(run, "done");
    expect(await placesOf("delegate", begun)).toEqual(["end:done"]);

    const parent = await createTask("delegate", { name: "waiting to start" });
    await act("workflows:register");
    expect(await placesOf("delegate", parent)).not.toContain("step:ask");
    expect(await take()).toEqual(NULL);
    const queued = await createTask("answerQuestion", { name: "already queued" });
    expect(await take()).toEqual(NULL);

    await asOwner.pause(false);
    await settle();
    expect(await placesOf("delegate", parent)).toEqual(["step:ask"]);
    const next = await takeChild();
    await completeChild(next.run, "done");
    expect([next.task.id, (await takeChild()).task.id]).toContain(queued);
  });

  test("hands its task to the child workflow, whose end resumes the parent with the fields it returns", async () => {
    const { completeChild, createTask, placesOf, read, takeChild, taskOf } = await start();
    const parent = await createTask("delegate", { name: "what is six times seven" });
    expect(await placesOf("delegate", parent)).toEqual(["step:ask"]);
    const { run, task } = await takeChild();
    expect(task.fields).toEqual({ name: "what is six times seven" });
    expect(await read("task", { workflow: "answerQuestion", task: task.id })).toMatchObject({
      parent: { workflow: "delegate", step: "ask", task: parent, entryIndex: 0 },
    });

    await completeChild(run, "done", { fields: { name: "what is six times seven", result: "42" } });
    expect(await placesOf("delegate", parent)).toEqual(["end:done"]);
    expect((await taskOf("delegate", parent)).fields).toEqual({ name: "what is six times seven", result: "42" });
  });

  test("ends as the child ended, whichever way that is", async () => {
    const { completeChild, createTask, placesOf, takeChild, taskOf } = await start();
    const parent = await createTask("delegate", { name: "a question it declines" });
    await completeChild((await takeChild()).run, "declined");
    expect(await placesOf("delegate", parent)).toEqual(["end:declined"]);
    expect((await taskOf("delegate", parent)).fields).toEqual({ name: "a question it declines" });
  });

  test("waits on while its child is parked where a change resumes it, and ends once the child ends for good", async () => {
    const { change, completeChild, createTask, placesOf, takeChild } = await start();
    const parent = await createTask("delegate", { name: "needs an answer" });
    const {
      run,
      task: { id },
    } = await takeChild();
    await completeChild(run, "needsAnswer");
    expect(await placesOf("answerQuestion", id)).toEqual(["end:waiting"]);
    expect(await placesOf("delegate", parent)).toEqual(["step:ask"]);
    await change("setTaskFields", { workflow: "answerQuestion", task: id, fields: { answer: "yes" } });
    expect(await placesOf("answerQuestion", id)).toEqual(["end:done"]);
    expect(await placesOf("delegate", parent)).toEqual(["end:done"]);
  });

  test("leaves the parent where it ended when its child is opened again later, with a note of it", async () => {
    const { app, change, completeChild, component, createTask, placesOf, takeChild, taskOf } = await start();
    const parent = await createTask("delegate", { name: "asked twice" });
    const first = await takeChild();
    await completeChild(first.run, "done", { fields: { name: "asked twice", result: "first" } });
    expect(await placesOf("delegate", parent)).toEqual(["end:done"]);

    await change("requeueTask", { workflow: "answerQuestion", task: first.task.id, event: "arrive", note: "answer it again" });
    const second = await takeChild();
    expect(second.task.id).toBe(first.task.id);
    await completeChild(second.run, "done", { fields: { name: "asked twice", result: "second" } });
    expect(await placesOf("delegate", parent)).toEqual(["end:done"]);
    expect((await taskOf("delegate", parent)).fields["result"]).toBe("first");
    const notes: unknown = await app.query(component("delegate").tasks.notes, { task: parent });
    expect(JSON.stringify(notes)).toContain(`answerQuestion task ${first.task.id} ended again, \\"done\\", after this task had moved on`);
  });
});

describe("a child that is asked for again", () => {
  const Waiting = Schema.Struct({ page: Schema.Array(Schema.Struct({ task: Schema.String })) });
  const Parent = Schema.Struct({ parent: Schema.Struct({ flow: Schema.String }) });

  test("is made once, whether the hook runs twice or the sweep sends it", async () => {
    const { act, change, createTask, read } = await start();
    const parent = await createTask("delegate", { name: "made once" });
    const waiting = async () =>
      Schema.decodeUnknownSync(Waiting)(
        await read("tasksAt", { workflow: "answerQuestion", place: { inFrontOf: "work" }, paginationOpts: { numItems: 10, cursor: NULL } }),
      ).page.map(({ task }) => task);
    const children = await waiting();
    const {
      parent: { flow },
    } = Schema.decodeUnknownSync(Parent)(await read("task", { workflow: "answerQuestion", task: Option.getOrThrow(Array.head(children)) }));
    await change("startSubWorkflowTasks", {
      parent: { workflow: "delegate", step: "ask", task: parent, flow },
      workflow: "answerQuestion",
      entries: [{ entryIndex: 0, fields: { name: "made once" }, files: [] }],
    });
    expect(await act("workflows:sweepSubWorkflowTasks", { olderThanMs: 0 })).toEqual([
      { workflow: "delegate", restarted: 0, continued: 0 },
      { workflow: "askEach", restarted: 0, continued: 0 },
    ]);
    expect(await waiting()).toEqual(children);
  });

  test("is not made once its parent has left the step", async () => {
    const { change, completeChild, createTask, read, take, takeChild } = await start();
    const parent = await createTask("delegate", { name: "left" });
    const {
      run,
      task: { id },
    } = await takeChild();
    const {
      parent: { flow },
    } = Schema.decodeUnknownSync(Parent)(await read("task", { workflow: "answerQuestion", task: id }));
    await completeChild(run, "declined");
    await change("startSubWorkflowTasks", {
      parent: { workflow: "delegate", step: "ask", task: parent, flow },
      workflow: "answerQuestion",
      entries: [{ entryIndex: 1, fields: { name: "left" }, files: [] }],
    });
    expect(await take()).toEqual(NULL);
  });
});

describe("an each step", () => {
  test("starts one child per entry, more than one transaction makes, and collects the fields of those that end in its collect end state", async () => {
    const { completeChild, createTask, placesOf, take, taskOf } = await start();
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const parent = await createTask("askEach", { questions: names.map((name) => ({ name })), answers: [] });
    const asked: Array<unknown> = [];
    for (const _ of names) {
      // The child's budget runs one step at a time, so each is finished before the next is taken.
      expect(await placesOf("askEach", parent)).toEqual(["step:askAll"]);
      const {
        run,
        task: { fields },
      } = Schema.decodeUnknownSync(Child)(await take());
      const { name } = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(fields);
      asked.push(name);
      await (name === "c" ? completeChild(run, "declined") : completeChild(run, "done", { fields: { ...fields, result: `answer ${name}` } }));
    }
    expect(await take()).toEqual(NULL);
    expect(asked.toSorted()).toEqual(names);
    expect(await placesOf("askEach", parent)).toEqual(["end:asked"]);
    const Answers = Schema.Struct({ answers: Schema.Array(Schema.Struct({ name: Schema.String, result: Schema.String })) });
    const { answers } = Schema.decodeUnknownSync(Answers)((await taskOf("askEach", parent)).fields);
    expect(Array.sortWith(answers, ({ name }) => name, Order.String)).toEqual(
      ["a", "b", "d", "e", "f", "g"].map((name) => ({ name, result: `answer ${name}` })),
    );
  });

  test("waits on a parked child even once every other child has ended, and collects it when it ends for good", async () => {
    const { change, completeChild, createTask, placesOf, takeChild, taskOf } = await start();
    const parent = await createTask("askEach", { questions: [{ name: "a" }, { name: "b" }], answers: [] });
    const first = await takeChild();
    await completeChild(first.run, "needsAnswer");
    const second = await takeChild();
    await completeChild(second.run, "done");
    expect(await placesOf("askEach", parent)).toEqual(["step:askAll"]);
    await change("setTaskFields", { workflow: "answerQuestion", task: first.task.id, fields: { answer: "yes" } });
    expect(await placesOf("askEach", parent)).toEqual(["end:asked"]);
    expect((await taskOf("askEach", parent)).fields["answers"]).toEqual([second.task.fields, { ...first.task.fields, answer: "yes" }]);
  });

  test("over an empty list ends at once, starting no child", async () => {
    const { createTask, placesOf, take } = await start();
    const parent = await createTask("askEach", { questions: [], answers: [] });
    expect(await placesOf("askEach", parent)).toEqual(["end:asked"]);
    expect(await take()).toEqual(NULL);
  });
});

test("an organization with a sub-workflow step whose workflow it doesn't install registers none, and is told which", async () => {
  const { act, app, component } = await start();
  await expect(act("orphans:register")).rejects.toThrow("step hand of delegateToMissing runs notInstalled, which this organization does not install");
  expect(Option.fromNullOr(await app.query(component("delegateToMissing").workflows.get, { workflow: "delegateToMissing" }))).toEqual(Option.none());
});
