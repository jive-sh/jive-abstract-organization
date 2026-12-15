import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, internalMutationGeneric, makeFunctionReference } from "convex/server"
import { v } from "convex/values"
import { Schema } from "effect"
import { lineIdOf, manualEntryQueue, type PlaceRef, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { workflowAdmissionTables } from "../app/workflows/admission"
import { workflowFunctions, workflowInstallation } from "../app/workflows/functions"
import { resourceTables } from "../app/workflows/resources"
import { workflowTaskWriter, type TaskWriteAuthority } from "../app/workflows/task-writes"
import { workflowViewFunctions } from "../app/workflows/view"
import { timed, timedWithResource } from "./sub-workflows/definitions"

const definition = ({ name, submitted }: { name: string; submitted: "task" | "request" }) => Workflow.make({
  name,
  task: TaskSchema.make({ fields: Schema.Struct({ version: Schema.String }) }),
  budgets: { agents: 0, cpu: 1 },
  endStates: ["done"],
  events: { arrive: { kind: "task" }, submitted: { kind: submitted }, changed: { kind: "change", field: "version" } },
  steps: (step) => ({
    build: step.code({ endStates: ["ready"], run: function* () { return { endState: "ready" as const } } }),
    review: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "build" } },
    { from: { event: "submitted" }, to: { step: "build" } },
    { from: { event: "changed" }, to: { step: "build" } },
    { from: { step: "build", endState: "ready" }, to: { step: "review" } },
    { from: { step: "review", endState: "done" }, to: { end: "done" } },
  ],
})
const release = definition({ name: "release", submitted: "request" })
const multiple = definition({ name: "multiple", submitted: "task" })
const organization = "acme"
const person = { issuer: WORKER_ISSUER, subject: "account", organization, role: "owner" }
const create = { _tag: "Create", workflow: release.name, fields: { version: "1.2.0" } }
const move = (task: string) => ({ _tag: "MoveTo", workflow: release.name, task, step: "review" })
const write = makeFunctionReference<"mutation">("fixture:write")
const read = makeFunctionReference<"query">("workflows:task")

async function fixture() {
  const path = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
  const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(path)]
    .filter((file) => !file.endsWith(".test.ts")).map((file) => [`./component/${file}`, () => import(path + file)]))
  const workflows = [release, multiple, timed, timedWithResource]
  const installation = {
    workflowNames: workflows.map(({ name }) => name), workflows, components: componentsGeneric(),
    connectors: { organization, installed: [] },
  }
  const owners = new Set([person.subject])
  const rights = new Set<string>()
  const checks: string[] = []
  const authority: TaskWriteAuthority = {
    async allows(input) {
      checks.push(input.write._tag)
      return input.organization === organization && owners.has(input.account) && rights.has(input.write._tag)
    },
  }
  const writer = workflowTaskWriter({ ...installation, authority })
  const t = convexTest(defineSchema({ ...resourceTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workflows.ts": async () => workflowFunctions(installation),
    "./convex/workflowView.ts": async () => workflowViewFunctions({ organization, workflows, components: installation.components }),
    "./convex/fixture.ts": async () => ({
      write: internalMutationGeneric({ args: { request: v.any() }, handler: (ctx, { request }) => writer({ ctx, request }) }),
    }),
  })
  const schema = (await import(path + "schema.ts")).default
  for (const name of installation.workflowNames) t.registerComponent(name, schema, modules)
  await t.action(makeFunctionReference<"action">("workflows:register"), {})
  return {
    t, owners, rights, checks, component: workflowInstallation(installation).installed(release.name).component,
    write: (request: unknown) => t.withIdentity(person).mutation(write, { request }),
    read: (task: string) => t.query(read, { workflow: release.name, task }),
  }
}

test("a role grants no task operation, and a revoked grant cannot authorize even an unchanged move", async () => {
  const f = await fixture()
  for (const identity of [person, { ...person, role: "member", subject: "another" }]) {
    await expect(f.t.withIdentity(identity).mutation(write, { request: create })).rejects.toThrow("WorkflowAccessRefused")
  }
  f.rights.add("Create")
  const task = await f.write({ ...create, event: "submitted" })
  const before = await f.read(task)
  expect(before.places).toEqual([{ startedBy: "submitted", place: "line:event.submitted>step.build" }])
  await expect(f.write(move(task))).rejects.toThrow("WorkflowAccessRefused")
  expect(await f.read(task)).toEqual(before)
  f.rights.clear()
  f.rights.add("MoveTo")
  await expect(f.write(create)).rejects.toThrow("WorkflowAccessRefused")
  await f.write(move(task))
  const after = await f.read(task)
  expect(after).toMatchObject({ fields: create.fields, places: [{ startedBy: "submitted", place: "line:step.build.ready>step.review" }], stepRuns: [] })
  f.rights.clear()
  await expect(f.write(move(task))).rejects.toThrow("WorkflowAccessRefused")
  expect(await f.read(task)).toEqual(after)
  expect(f.checks).toEqual(["Create", "Create", "Create", "MoveTo", "Create", "MoveTo", "MoveTo"])
})

test("revoking membership stops both operations even with an unexpired identity and both grants", async () => {
  const f = await fixture()
  f.rights.add("Create")
  f.rights.add("MoveTo")
  const task = await f.write(create)
  const before = await f.read(task)
  f.owners.clear()
  for (const request of [create, move(task)]) await expect(f.write(request)).rejects.toThrow("WorkflowAccessRefused")
  expect(await f.read(task)).toEqual(before)
  expect(f.checks).toEqual(["Create", "Create", "MoveTo"])
})

test("no identity, a job, a worker, another organization and forged context fail before checking a grant", async () => {
  const f = await fixture()
  f.rights.add("Create")
  await expect(f.t.mutation(write, { request: create })).rejects.toThrow("WorkflowAccessRefused")
  for (const identity of [{ ...person, organization: "other" }, { ...person, device: "machine", purpose: "work" }, { ...person, issuer: "https://token.actions.githubusercontent.com" }]) {
    await expect(f.t.withIdentity(identity).mutation(write, { request: create })).rejects.toThrow("WorkflowAccessRefused")
  }
  await expect(f.write({ ...create, account: "someone-else" })).rejects.toThrow("InvalidTaskWrite")
  await expect(f.write({ ...create, parent: {} })).rejects.toThrow("InvalidTaskWrite")
  expect(f.checks).toEqual([])
})

test("task schema, event kind, installed resources and pause still govern authorized commands", async () => {
  const f = await fixture()
  f.rights.add("Create")
  f.rights.add("MoveTo")
  const task = await f.write(create)
  expect((await f.read(task)).places[0].startedBy).toBe("arrive")
  await expect(f.write({ ...create, workflow: multiple.name })).rejects.toThrow("UnknownEvent")
  expect(await f.write({ ...create, workflow: multiple.name, event: "submitted" })).toEqual(expect.any(String))
  await expect(f.write({ ...create, fields: { version: 7 } })).rejects.toThrow("InvalidTaskFields")
  for (const event of ["changed", "unknown"]) await expect(f.write({ ...create, event })).rejects.toThrow("UnknownEvent")
  await expect(f.write({ ...create, workflow: timed.name, event: "tick", fields: {} })).rejects.toThrow("UnknownEvent")
  for (const request of [create, move(task)]) {
    await expect(f.write({ ...request, workflow: timedWithResource.name })).rejects.toThrow("ResourceUnbound")
  }
  await f.t.run(async (ctx) => { await ctx.db.insert("workflowAdmission", { paused: true }) })
  await expect(f.write(create)).rejects.toThrow("WorkflowPaused")
  await expect(f.write(move(task))).rejects.toThrow("WorkflowPaused")
  expect((await f.read(task)).places[0].startedBy).toBe("arrive")
})

test("the organization counts manual entries once alongside normal arrivals, even after an input is removed", async () => {
  const f = await fixture()
  f.rights.add("Create")
  f.rights.add("MoveTo")
  const workflow = release.name
  const normal = await f.write(create)
  const manual = await f.write({ ...create, event: "submitted" })
  const destination = { ...move(manual), step: "build" }
  expect(await f.write(destination)).toBeNull()
  expect(await f.write(destination)).toBeNull()

  const member = f.t.withIdentity({ ...person, role: "member" })
  const list = async () => {
    const rows = await member.query(makeFunctionReference<"query">("workflowView:list"), {})
    expect(rows).toEqual(await member.query(makeFunctionReference<"query">("workflows:list"), {}))
    expect(rows).toEqual(await f.t.query(makeFunctionReference<"query">("workflows:installedWorkflows"), {}))
    expect(rows.map((row: { name: string }) => row.name)).toEqual([workflow, multiple.name, timed.name, timedWithResource.name])
    return rows[0].registered
  }
  const tasksAt = (place: PlaceRef) => member.query(makeFunctionReference<"query">("workflowView:tasksAt"), {
    workflow, place, paginationOpts: { cursor: null, numItems: 10 },
  })
  const { line } = manualEntryQueue("build")
  const counts = await member.query(makeFunctionReference<"query">("workflowView:counts"), { workflow })
  expect(counts.lines.filter((row: { line: string }) => row.line === line)).toEqual([{ line, tasks: 1 }])
  const item = expect.objectContaining({ task: manual, startedBy: "submitted", fields: create.fields, enteredAt: expect.any(Number) })
  expect((await tasksAt({ line })).page).toEqual([item])
  expect((await tasksAt({ inFrontOf: "build" })).page).toEqual([expect.objectContaining({ task: normal }), item])
  expect(await list()).toMatchObject({ queued: 2, inSteps: 0, ends: [{ end: "done", tasks: 0 }], runLimit: { inProgress: 1 } })

  // The new graph has one input to build and parks completed builds at an end state that also feeds review.
  const lines = [
    { from: { event: "arrive" }, to: { step: "build" } },
    { from: { event: "submitted" }, to: { step: "review" } },
    { from: { step: "build", endState: "ready" }, to: { end: "ready" } },
    { from: { end: "ready" }, to: { step: "review" } },
    { from: { step: "review", endState: "done" }, to: { end: "done" } },
  ]
  await f.t.mutation(f.component.workflows.register, { graph: {
    ...release.graph, events: release.graph.events.filter((event) => event.id !== "changed"), endStates: ["ready", "done"],
    lines: lines.map((line) => ({ ...line, id: lineIdOf(line) })),
  } })
  expect(await list()).toMatchObject({ queued: 2, inSteps: 0, runLimit: { inProgress: 1 } })
  const take = () => f.t.mutation(makeFunctionReference<"mutation">("workflows:take"), {
    worker: "worker", steps: [{ workflow, step: "build" }], leaseMs: 60_000,
  })
  const first = await take()
  expect(first.task.id).toBe(normal)
  await f.t.mutation(makeFunctionReference<"mutation">("workflows:complete"), { workflow, run: first.run, endState: "ready" })
  const ends = [{ end: "ready", tasks: 1 }, { end: "done", tasks: 0 }]
  expect(await list()).toMatchObject({ queued: 1, inSteps: 0, ends, runLimit: { inProgress: 2 } })
  expect((await tasksAt({ inFrontOf: "review" })).page).toEqual([expect.objectContaining({ task: normal })])
  expect((await tasksAt({ inFrontOf: "build" })).page).toEqual([item])
  expect((await take()).task.id).toBe(manual)
  expect((await tasksAt({ line })).page).toEqual([])
  expect(await list()).toMatchObject({ queued: 0, inSteps: 1, ends, runLimit: { inProgress: 2 } })
})

test("a manual move to a step with several inputs keeps the original arrival and uses a separate queue", async () => {
  const f = await fixture()
  f.rights.add("Create")
  f.rights.add("MoveTo")
  const task = await f.write(create)
  const before = await f.read(task)
  const request = { ...move(task), step: "build" }
  await expect(f.write({ ...request, queue: "arrive" })).rejects.toThrow("InvalidTaskWrite")
  expect(await f.read(task)).toEqual(before)
  expect(await f.write(request)).toBeNull()
  const moved = await f.read(task)
  expect(moved.places).toEqual([{ startedBy: "arrive", place: expect.any(String) }])
  const paginationOpts = { cursor: null, numItems: 10 }
  for (const line of release.graph.lines.filter((line) => "event" in line.from)) {
    const queue = await f.t.query(f.component.places.tasksAt, { workflow: release.name, place: { line: line.id }, paginationOpts })
    expect(queue.page).toEqual([])
  }
  const queue = await f.t.query(f.component.places.tasksAt, { workflow: release.name, place: { inFrontOf: "build" }, paginationOpts })
  expect(queue.page).toEqual([expect.objectContaining({ task, startedBy: "arrive", fields: create.fields })])
  const taken = await f.t.mutation(makeFunctionReference<"mutation">("workflows:take"), {
    worker: "worker", steps: [{ workflow: release.name, step: "build" }], leaseMs: 60_000,
  })
  expect(taken.task.id).toBe(task)
  const active = await f.read(task)
  expect(await f.write(move(task))).toEqual({ status: "active", step: "build" })
  expect(await f.read(task)).toEqual(active)
  await f.t.mutation(f.component.workflows.register, { graph: { ...release.graph, description: "updated" } })
  for (const request of [create, move(task)]) await expect(f.write(request)).rejects.toThrow("WorkflowNotRegistered")
  expect(await f.read(task)).toEqual(active)
})
