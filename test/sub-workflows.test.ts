import { beforeEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { componentsGeneric, makeFunctionReference, queryGeneric } from "convex/server"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import schema from "./sub-workflows/convex/schema"

/**
 * Parent and child workflows of an organization, run through the workflow platform's real component under convex-test:
 * `workflowFunctions` registers them with its hooks, the parent's component schedules `startSubWorkflowTasks`, the
 * child's schedules `subWorkflowTaskEnded`, and a worker's `take` and `complete` drive the child's code step.
 */
const platformComponent = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
const componentModules: Record<string, () => Promise<any>> = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(platformComponent)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./component/${path}`, () => import(platformComponent + path)]),
)
componentModules["./component/testTimers.ts"] = async () => ({
  generation: queryGeneric({
    args: {},
    handler: async (ctx) => (await ctx.db.query("workflows").unique())?.timerGeneration,
  }),
})
const platformSchema = (await import(platformComponent + "schema.ts")).default
const appModules: Record<string, () => Promise<any>> = {
  "./convex/_generated/api.ts": async () => ({}),
  "./convex/schema.ts": () => import("./sub-workflows/convex/schema"),
  "./convex/workflows.ts": () => import("./sub-workflows/convex/workflows"),
  "./convex/workflowView.ts": () => import("./sub-workflows/convex/workflowView"),
  "./convex/orphans.ts": () => import("./sub-workflows/convex/orphans"),
}

const mutation = (name: string) => makeFunctionReference<"mutation">(`workflows:${name}`)
const query = (name: string) => makeFunctionReference<"query">(`workflows:${name}`)

let t: ReturnType<typeof convexTest>

/** Runs every scheduled function now due, and the ones those schedule, until none is left. */
const settle = () => t.finishAllScheduledFunctions(() => {})
const createTask = async (workflow: string, fields: unknown): Promise<string> => {
  const id = await t.mutation(mutation("createTask"), { workflow, fields })
  await settle()
  return id
}
const taskOf = (workflow: string, id: string): Promise<any> => t.query(query("task"), { workflow, task: id })
/** Where a task's flows are now: `step:<id>`, `end:<state>` or `line:<id>`. */
const placesOf = async (workflow: string, id: string) => (await taskOf(workflow, id)).places.map((place: { place: string }) => place.place)
/** A worker takes the next task waiting in front of the child's code step. */
const takeChild = async (): Promise<{ readonly run: string; readonly task: { readonly id: string; readonly fields: any } } | null> =>
  t.mutation(mutation("take"), { worker: "worker-1", steps: [{ workflow: "answerQuestion", step: "work" }], leaseMs: 60_000 })
const completeChild = async (run: string, endState: string, fields?: unknown) => {
  await t.mutation(mutation("complete"), { workflow: "answerQuestion", run, endState, ...(fields !== undefined ? { fields } : {}) })
  await settle()
}

beforeEach(async () => {
  t = convexTest(schema, appModules)
  for (const name of ["answerQuestion", "delegate", "askEach", "delegateToMissing", "timed", "timedWithResource"]) t.registerComponent(name, platformSchema, componentModules)
  await t.action(makeFunctionReference<"action">("workflows:register"), {})
  await settle()
})

test("registration records the workflow package and the member list reads the registered version", async () => {
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "account", organization: "acme", role: "member" })
  const list = () => member.query(makeFunctionReference<"query">("workflowView:list"), {})
  const source = { name: "questions", version: "1.0.0", repository: "https://github.com/example/questions" }
  expect(await list()).toContainEqual(expect.objectContaining({ name: "answerQuestion", registered: expect.objectContaining({ package: source }) }))
  const component = componentsGeneric().answerQuestion!
  const registered = await t.query(component.workflows.get as any, { workflow: "answerQuestion" })
  await t.mutation(component.workflows.register as any, { graph: registered.graph, package: { ...source, version: "1.0.1" } })
  expect(await list()).toContainEqual(expect.objectContaining({ name: "answerQuestion", registered: expect.objectContaining({ package: { ...source, version: "1.0.1" } }) }))
})

test("a member reads the installed graph, counts, task pages and retained run note through the public views", async () => {
  const member = t.withIdentity({ issuer: WORKER_ISSUER, subject: "account", organization: "acme", role: "member" })
  const view = (name: string) => makeFunctionReference<"query">(`workflowView:${name}`)
  const workflow = "answerQuestion"
  const task = await createTask(workflow, { name: "first question" })
  expect(await member.query(view("workflow"), { workflow })).toMatchObject({ graph: { name: workflow }, version: expect.any(String) })
  const taken = await takeChild()
  expect(taken?.task.id).toBe(task)
  expect(await member.query(view("counts"), { workflow })).toMatchObject({ steps: [{ step: "work", tasks: 1 }] })
  const page = { workflow, place: { step: "work" }, paginationOpts: { numItems: 100, cursor: null } }
  expect(await member.query(view("tasksAt"), page)).toMatchObject({ page: [{ task }], isDone: true })
  await t.mutation(mutation("complete"), { workflow, run: taken!.run, endState: "done", note: "answered" })
  expect(await member.query(view("task"), { workflow, task })).toMatchObject({
    id: task, workflow, fields: { name: "first question" }, stepRuns: [{ step: "work", note: "answered" }],
  })
  expect(await member.query(view("task"), { workflow, task: "missing" })).toBeNull()
  const second = await createTask(workflow, { name: "second question" })
  const third = await createTask(workflow, { name: "third question" })
  const first = await member.query(view("taskIds"), { workflow, paginationOpts: { numItems: 2, cursor: null } })
  expect(first).toMatchObject({ page: [task, second], isDone: false })
  const next = { workflow, paginationOpts: { numItems: 2, cursor: first.continueCursor } }
  await expect(t.query(view("taskIds"), next)).rejects.toThrow("Only a member of this organization")
  expect(await member.query(view("taskIds"), next)).toMatchObject({ page: [third], isDone: true })
})

test("the organization admits a timer turn only when its resource bindings and first step allow it", async () => {
  const timer = async (workflow: "timed" | "timedWithResource") => {
    const component = componentsGeneric()[workflow]!
    const generation = await t.query(component.testTimers.generation as any, {})
    expect(generation).toEqual(expect.any(Number))
    await t.mutation(component.events.timerTick as any, { workflow, event: "tick", generation })
    await settle()
    return t.query(component.events.skippedTimerTurns as any, { workflow })
  }
  const take = (workflow: string) => t.mutation(mutation("take"), { worker: "worker-1", steps: [{ workflow, step: "work" }], leaseMs: 60_000 })
  const counts = (workflow: string) => t.query(componentsGeneric()[workflow]!.workflows.counts as any, { workflow })

  expect(await timer("timedWithResource")).toEqual([
    { event: "tick", reason: expect.stringContaining("resource source of timedWithResource is unbound"), skipped: 1, at: expect.any(Number) },
  ])
  expect(await counts("timedWithResource")).toMatchObject({ lines: [{ tasks: 0 }, { tasks: 0 }] })

  expect(await timer("timed")).toEqual([])
  expect(await take("timed")).toMatchObject({ task: { fields: {} } })
  expect(await timer("timed")).toEqual([
    { event: "tick", reason: "work uses 1 of its cpu budget of 1", skipped: 1, at: expect.any(Number) },
  ])
  expect(await counts("timed")).toMatchObject({ lines: [{ tasks: 0 }, { tasks: 0 }], steps: [{ step: "work", tasks: 1 }] })
})

describe("a sub-workflow step", () => {
  test("the owner's stop holds admission across components and survives re-registration", async () => {
    const owner = t.withIdentity({ issuer: WORKER_ISSUER, subject: "account", organization: "acme", role: "owner" })
    const setPause = (paused: boolean) => owner.mutation(makeFunctionReference<"mutation">("workflowView:setWorkflowPause"), { paused })

    const first = await createTask("delegate", { name: "already started" })
    const taken = await takeChild()
    expect(taken?.task.fields.name).toBe("already started")
    await setPause(true)
    await completeChild(taken!.run, "done")
    expect(await placesOf("delegate", first)).toEqual(["end:done"])

    const second = await createTask("delegate", { name: "waiting to start" })
    await t.action(makeFunctionReference<"action">("workflows:register"), {})
    await settle()
    expect(await placesOf("delegate", second)).not.toContain("step:ask")
    expect(await takeChild()).toBeNull()

    const child = await createTask("answerQuestion", { name: "already queued" })
    expect(await takeChild()).toBeNull()
    await setPause(false)
    await settle()
    expect(await placesOf("delegate", second)).toEqual(["step:ask"])
    const next = await takeChild()
    expect(next).not.toBeNull()
    await completeChild(next!.run, "done")
    expect([next!.task.id, (await takeChild())?.task.id]).toContain(child)
  })

  test("hands its task to the child workflow, and the child's end resumes the parent with the fields it returns", async () => {
    const parent = await createTask("delegate", { name: "what is six times seven" })
    expect(await placesOf("delegate", parent)).toEqual(["step:ask"])

    const taken = await takeChild()
    expect(taken?.task.fields).toEqual({ name: "what is six times seven" })
    const child = await taskOf("answerQuestion", taken!.task.id)
    expect(child.parent).toMatchObject({ workflow: "delegate", step: "ask", task: parent, entryIndex: 0 })

    await completeChild(taken!.run, "done", { name: "what is six times seven", result: "42" })
    expect(await placesOf("delegate", parent)).toEqual(["end:done"])
    expect((await taskOf("delegate", parent)).fields).toEqual({ name: "what is six times seven", result: "42" })
  })

  test("ends with the child's end state, whichever it is", async () => {
    const parent = await createTask("delegate", { name: "a question it declines" })
    const taken = await takeChild()
    await completeChild(taken!.run, "declined")
    expect(await placesOf("delegate", parent)).toEqual(["end:declined"])
    expect((await taskOf("delegate", parent)).fields).toEqual({ name: "a question it declines" })
  })

  test("waits on while its child is parked at an end a change event resumes, and ends once the child ends for good", async () => {
    const parent = await createTask("delegate", { name: "needs an answer" })
    const taken = await takeChild()
    await completeChild(taken!.run, "needsAnswer")
    expect(await placesOf("answerQuestion", taken!.task.id)).toEqual(["end:waiting"])
    expect(await placesOf("delegate", parent)).toEqual(["step:ask"])

    await t.mutation(mutation("setTaskFields"), { workflow: "answerQuestion", task: taken!.task.id, fields: { answer: "yes" } })
    await settle()
    expect(await placesOf("answerQuestion", taken!.task.id)).toEqual(["end:done"])
    expect(await placesOf("delegate", parent)).toEqual(["end:done"])
  })

  test("keeps a child re-opened after the parent moved on as a note on the parent, and leaves the parent where it ended", async () => {
    const parent = await createTask("delegate", { name: "asked twice" })
    const first = await takeChild()
    await completeChild(first!.run, "done", { name: "asked twice", result: "first" })
    expect(await placesOf("delegate", parent)).toEqual(["end:done"])

    await t.mutation(mutation("requeueTask"), { workflow: "answerQuestion", task: first!.task.id, event: "arrive", note: "answer it again" })
    await settle()
    const second = await takeChild()
    expect(second?.task.id).toBe(first!.task.id)
    await completeChild(second!.run, "done", { name: "asked twice", result: "second" })

    expect(await placesOf("delegate", parent)).toEqual(["end:done"])
    expect((await taskOf("delegate", parent)).fields.result).toBe("first")
    const notes = await t.query(componentsGeneric().delegate!.tasks.notes as any, { task: parent })
    expect(JSON.stringify(notes)).toContain(`answerQuestion task ${first!.task.id} ended again, \\"done\\", after this task had moved on`)
  })
})

describe("sending a hook again", () => {
  test("makes no second child for an entry whose child was already made, from the hook itself or from the sweep", async () => {
    const parent = await createTask("delegate", { name: "made once" })
    const waiting = async () =>
      (await t.query(query("tasksAt"), { workflow: "answerQuestion", place: { inFrontOf: "work" }, paginationOpts: { numItems: 10, cursor: null } })).page
    const [child] = await waiting()
    const { flow } = (await taskOf("answerQuestion", child.task)).parent

    await t.mutation(mutation("startSubWorkflowTasks"), {
      parent: { workflow: "delegate", step: "ask", task: parent, flow },
      workflow: "answerQuestion",
      entries: [{ entryIndex: 0, fields: { name: "made once" }, files: [] }],
    })
    expect(await t.action(makeFunctionReference<"action">("workflows:sweepSubWorkflowTasks"), { olderThanMs: 0 })).toEqual([
      { workflow: "delegate", restarted: 0, continued: 0 },
      { workflow: "askEach", restarted: 0, continued: 0 },
    ])
    await settle()
    expect((await waiting()).map((one: { task: string }) => one.task)).toEqual([child.task])
  })
})

describe("an each step", () => {
  test("starts one child per entry, more than one transaction makes, and collects the fields of those that end in its collect end state", async () => {
    const questions = ["a", "b", "c", "d", "e", "f", "g"].map((name) => ({ name }))
    const parent = await createTask("askEach", { questions, answers: [] })

    const taken = []
    for (let next = await takeChild(); next !== null; next = await takeChild()) {
      taken.push(next)
      // The child's budget runs one step at a time, so each is finished before the next is taken.
      const declined = next.task.fields.name === "c"
      expect(await placesOf("askEach", parent)).toEqual(["step:askAll"])
      await completeChild(next.run, declined ? "declined" : "done", declined ? undefined : { ...next.task.fields, result: `answer ${next.task.fields.name}` })
    }
    expect(taken.map((one) => one.task.fields.name).sort()).toEqual(["a", "b", "c", "d", "e", "f", "g"])

    expect(await placesOf("askEach", parent)).toEqual(["end:asked"])
    const answers = (await taskOf("askEach", parent)).fields.answers
    expect(answers.map((answer: { name: string }) => answer.name).sort()).toEqual(["a", "b", "d", "e", "f", "g"])
    expect(answers.find((answer: { name: string }) => answer.name === "d")).toEqual({ name: "d", result: "answer d" })
  })

  test("waits on a parked child even once every other child has ended, and collects it when it ends for good", async () => {
    const parent = await createTask("askEach", { questions: [{ name: "a" }, { name: "b" }], answers: [] })
    const first = await takeChild()
    await completeChild(first!.run, "needsAnswer")
    const second = await takeChild()
    await completeChild(second!.run, "done")
    expect(await placesOf("askEach", parent)).toEqual(["step:askAll"])

    await t.mutation(mutation("setTaskFields"), { workflow: "answerQuestion", task: first!.task.id, fields: { answer: "yes" } })
    await settle()
    expect(await placesOf("askEach", parent)).toEqual(["end:asked"])
    expect((await taskOf("askEach", parent)).fields.answers).toEqual([second!.task.fields, { ...first!.task.fields, answer: "yes" }])
  })

  test("over an empty list ends at once, starting no child", async () => {
    const parent = await createTask("askEach", { questions: [], answers: [] })
    expect(await placesOf("askEach", parent)).toEqual(["end:asked"])
    expect(await takeChild()).toBeNull()
  })
})

describe("registration", () => {
  test("refuses an organization whose sub-workflow step names a workflow it does not install, saying which", async () => {
    await expect(t.action(makeFunctionReference<"action">("orphans:register"), {})).rejects.toThrow(
      "step hand of delegateToMissing runs notInstalled, which this organization does not install",
    )
    expect(await t.query(componentsGeneric().delegateToMissing!.workflows.get as any, { workflow: "delegateToMissing" })).toBeNull()
  })
})
