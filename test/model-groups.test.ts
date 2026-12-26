import { expect, setSystemTime, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Option, Schema } from "effect"
import { AgentRunner, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { WORKER_ACCESS_DEFAULTS, workerFunctions, workerTables, WORKER_ISSUER } from "../app/worker-access"
import { workflowReferences } from "./workflow-references"
import { workflowAdmissionTables } from "../app/workflows/admission"
import { workflowFunctions } from "../app/workflows/functions"
import type { WorkerModelResources } from "../app/workflows/model-offers"
import { resourceTables } from "../app/workflows/resources"
import { spendingLimitTables } from "../app/workflows/spending-limit"
import { workflowViewFunctions } from "../app/workflows/view"
import { PLAIN } from "./github-pipeline"

const workflow = "editing"
const organization = "acme"
const source = { name: "editing-workflow", version: "2.0.0" }
const generator = { provider: "agentic", type: "generative-inference", permissions: ["generate"] } as const
const classifier = { provider: "classifier", type: "classifier", permissions: ["classify"] } as const
const choices = [{ resource: "primary", model: "opus" }, { resource: "backup", model: "opus" }] as const
const judge = { resource: "judge", model: "jev-latest" } as const
const task = TaskSchema.make({ fields: Schema.Struct({}) })
const body = { endStates: ["done"], run: function* () { return { endState: "done" as const } } } as const
const definition = (local: boolean) => Workflow.make({
  name: workflow, package: source, task, endStates: ["done"], budgets: { agents: 3, cpu: 1 },
  resources: { backup: generator, primary: generator, judge: classifier },
  modelGroups: {
    writing: { kind: "agent", choices },
    checking: { kind: "decision", choices: [judge] },
    rewriting: { kind: "agent", choices },
  },
  events: { arrive: { kind: "task" }, check: { kind: "request" }, tick: { kind: "timer", everyMs: 300_000 } },
  steps: step => ({
    write: step.agent({ ...body, modelGroup: "writing", access: { services: [AgentRunner.AgentRunner], resources: local ? ["judge"] : [] } }),
    check: step.code({ ...body, modelGroup: "checking", activity: { kind: "decision", title: "Check", description: "Check the text" } }),
    timer: step.code(body),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "write" } }, { from: { step: "write", endState: "done" }, to: { end: "done" } },
    { from: { event: "check" }, to: { step: "check" } }, { from: { step: "check", endState: "done" }, to: { end: "done" } },
    { from: { event: "tick" }, to: { step: "timer" } }, { from: { step: "timer", endState: "done" }, to: { end: "done" } },
  ],
})
const path = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(path)]
  .filter(file => !file.endsWith(".test.ts")).map(file => [`./component/${file}`, () => import(path + file)]))
const mutation = (name: string) => makeFunctionReference<"mutation">(`workflows:${name}`)
const workerTake = makeFunctionReference<"mutation">("workers:take")
const offer = (step = "write", version = source.version) => ({
  steps: [{ workflow, step }], modelGroups: true, packageVersions: { [workflow]: version }, leaseMs: 60_000,
})
const identity = { issuer: WORKER_ISSUER, subject: "owner", device: "device", deviceName: "machine", organization, purpose: "work", workflows: [workflow] }
const runtime = makeFunctionReference<"query">("workflowView:activityRuntime")

const resetsAt = Date.UTC(2100, 0, 1)

async function fixture(local = false) {
  const installed = local ? [] : [{ ...PLAIN, mount: "provider", identity: { system: "fixture", name: "Fixture", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } }, modelGroups: true }]
  const workflows = [definition(local)]
  const workerModelResources: WorkerModelResources = local ? { [workflow]: ["primary", "backup", "judge"] } : {}
  const components = componentsGeneric()
  const app = convexTest(defineSchema({ ...workerTables, ...resourceTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/workflows.ts": async () => workflowFunctions({
      workflowNames: [workflow], workflows, components, workerModelResources, connectors: { organization, installed },
    }),
    "./convex/workflowView.ts": async () => workflowViewFunctions({ organization, workflows, components }),
    "./convex/workers.ts": async () => workerFunctions({
      ...WORKER_ACCESS_DEFAULTS, organization, module: "workers", workerModelResources, maybeWorkerScopedPool: Option.none(), requirePackageVersionFor: [],
      workflows: workflowReferences,
    }),
  })
  const component = app.registerComponent<ComponentApi>(workflow, (await import(path + "schema.ts")).default, modules)
  const capacity = new Map<string, boolean>([["one", true], ["two", true], ["three", true]])
  const probes: string[] = []
  const calls: string[] = []
  const args = { connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string() }
  const read = queryGeneric({
    args: { ...args, model: v.string() },
    handler: (_, { connection, id, caller, model }) => {
      probes.push(connection)
      if (!capacity.has(connection) || caller.organization !== organization || caller.holder !== "workflow:editing" ||
          (connection === "three" ? id !== judge.model || model !== id : model !== "opus" || id !== "account")) return null
      return {
        available: capacity.get(connection), secret: "never return me",
        ...(connection === "one" ? { plan: "Claude Max" } : {}),
        windows: connection === "one" ? [{ window: "Weekly", remainingPercent: 0, resetsAt, private: "never return me" }]
          : connection === "two" ? null : [],
      }
    },
  })
  if (!local) app.registerComponent("provider", defineSchema({}), {
    "./provider/_generated/api.ts": async () => ({}),
    "./provider/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [generator, classifier] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: (_, input) =>
        input.organization === organization ? ["one", "two", "three"].map(connection => ({ connection })) : [] }),
      allow: mutationGeneric({ args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) }, handler: () => null }),
    }),
    "./provider/inference.ts": async () => ({
      capacity: read,
      generate: actionGeneric({ args: { ...args, model: v.string() }, handler: (_, input) => {
        calls.push(input.connection)
        return input.model
      } }),
    }),
    "./provider/classifiers.ts": async () => ({
      capacity: read,
      classify: actionGeneric({ args: { ...args, state: v.any(), questions: v.any() }, handler: (_, input) => {
        calls.push(input.connection)
        return input.id
      } }),
    }),
  })
  await app.action(makeFunctionReference<"action">("workflows:register"), {})
  const bind = (resource: string, connection: string, instance = "account") =>
    app.mutation(mutation("bindResource"), { workflow, resource, connection: "provider:" + connection, instance })
  const create = (event = "arrive") => app.mutation(mutation("createTask"), { workflow, event, fields: {} })
  const worker = app.withIdentity(identity)
  const member = (subject = "owner") => app.withIdentity({ issuer: WORKER_ISSUER, organization, role: "member", subject })
  const activity = (subject?: string) => member(subject).query(runtime, { workflow, asOf: Date.now() })
  const take = (step = "write") => worker.mutation(workerTake, offer(step))
  const invoke = (run: string, resource: string, data: object, decision = false) =>
    worker.action(makeFunctionReference<"action">("workers:resourceCall"), {
      run, resource, module: decision ? "classifiers" : "inference", function: decision ? "classify" : "generate", args: data,
    })
  return { app, component, capacity, probes, calls, bind, create, worker, member, activity, take, invoke }
}

test("member readings and claims agree on fallback, recovery, busy accounts and exact model enforcement", async () => {
  const f = await fixture()
  await f.bind("backup", "two")
  await f.create()
  expect((await f.activity()).modelGroups.writing.active).toBe(1)
  await f.bind("primary", "one")
  f.capacity.set("one", false)
  f.probes.length = 0
  const { modelGroups } = await f.activity()
  expect(modelGroups.writing).toEqual(modelGroups.rewriting)
  expect(modelGroups.writing).toMatchObject({ active: 1, choices: [
    { name: "opus", connector: "Fixture", subscription: { id: 0, plan: "Claude Max" }, windows: [{ window: "Weekly", remainingPercent: 0, resetsAt }] },
    { name: "opus", connector: "Fixture", subscription: { id: 1 }, windows: null },
  ] })
  expect(f.probes.sort()).toEqual(["one", "two"])
  expect(JSON.stringify(modelGroups)).not.toMatch(/provider:|never return me|primary|backup|account/)
  expect(await f.app.run(ctx => ctx.db.query("modelRunClaims").collect())).toEqual([])
  await expect(f.worker.query(runtime, { workflow, asOf: Date.now() })).rejects.toThrow()
  expect(await f.worker.mutation(workerTake, { ...offer(), modelGroups: false, modelPriority: true })).toBeNull()
  const taken = await f.take()
  expect(taken.modelChoice).toEqual({ ...choices[1], connector: "Fixture" })
  expect((await f.activity()).modelGroups.writing.active).toBeNull()
  f.capacity.set("one", true)
  expect((await f.activity()).modelGroups.writing.active).toBe(0)
  for (const data of [{}, { model: "other" }, { model: "opus", id: "account" }]) {
    expect(await f.invoke(taken.run, "backup", data)).toMatchObject({ status: "refused" })
  }
  expect(await f.invoke(taken.run, "primary", { model: "opus" })).toMatchObject({ status: "refused" })
  expect(await f.invoke(taken.run, "backup", { model: "opus" })).toBe("opus")
  f.capacity.delete("two")
  expect(await f.invoke(taken.run, "backup", { model: "opus" })).toMatchObject({ status: "refused" })
  expect((await f.activity()).modelGroups.writing.choices[1].connector).toBeUndefined()
  await f.bind("backup", "one")
  expect(await f.invoke(taken.run, "backup", { model: "opus" })).toMatchObject({ status: "refused" })
  expect(f.calls).toEqual(["two"])
  const history = await f.member().query(makeFunctionReference<"query">("workflowView:task"), { workflow, task: taken.task.id })
  expect(history.stepRuns[0].modelChoice).toEqual({ model: "opus", connector: "Fixture" })
  await f.app.mutation(mutation("complete"), { workflow, run: taken.run, endState: "done" })
  const requirements = await f.member().query(makeFunctionReference<"query">("workflows:requirements"), { workflow })
  expect(requirements).toContainEqual(expect.objectContaining({ name: "primary", use: { status: "unused" } }))
  expect(requirements).toContainEqual(expect.objectContaining({ name: "backup", use: expect.objectContaining({ status: "worked" }) }))
})

test("one member query attributes use across steps to the selected writer and classifier", async () => {
  const f = await fixture()
  await f.bind("primary", "one")
  await f.bind("backup", "two")
  await f.bind("judge", "three", judge.model)
  const requirements = makeFunctionReference<"query">("workflows:requirements")
  await expect(f.worker.query(requirements, { workflow })).rejects.toThrow("WorkflowAccessRefused")
  for (const [event, step] of [["arrive", "write"], ["check", "check"]] as const) {
    await f.create(event)
    const taken = await f.take(step)
    await f.app.mutation(mutation("complete"), { workflow, run: taken.run, endState: "done" })
  }
  const rows = await f.member().query(requirements, { workflow })
  expect(rows).toContainEqual(expect.objectContaining({ name: "primary", use: expect.objectContaining({ status: "worked", step: "write" }) }))
  expect(rows).toContainEqual(expect.objectContaining({ name: "backup", use: { status: "unused" } }))
  expect(rows).toContainEqual(expect.objectContaining({ name: "judge", use: expect.objectContaining({ status: "worked", step: "check" }) }))
  expect(JSON.stringify(rows)).not.toContain("modelChoice")
})

test("an expired grouped lease releases its account and cannot invoke the model before scheduler cleanup", async () => {
  const f = await fixture()
  await f.bind("primary", "one")
  await f.create()
  const taken = await f.take()
  try {
    setSystemTime(Date.now() + 61_000)
    expect((await f.activity()).modelGroups.writing.active).toBe(0)
    expect(await f.invoke(taken.run, "primary", { model: "opus" })).toMatchObject({ status: "refused" })
    expect(f.calls).toEqual([])
  } finally {
    setSystemTime()
  }
})

test("a classifier requires the declared ID and a fresh grant, and callers cannot override either", async () => {
  const f = await fixture()
  await f.create("check")
  await f.bind("judge", "three", "wrong")
  expect(await f.take("check")).toBeNull()
  await f.bind("judge", "three", judge.model)
  const taken = await f.take("check")
  expect(taken.modelChoice).toEqual({ ...judge, connector: "Fixture" })
  expect((await f.activity()).modelGroups.checking.choices[0].windows).toEqual([])
  const data = { state: {}, questions: {} }
  for (const override of [{ model: "other" }, { id: judge.model }, { caller: {} }]) {
    expect(await f.invoke(taken.run, "judge", { ...data, ...override }, true)).toMatchObject({ status: "refused" })
  }
  expect(await f.invoke(taken.run, "judge", data, true)).toBe(judge.model)
  await f.app.mutation(mutation("complete"), { workflow, run: taken.run, endState: "done" })
  await f.create("check")
  expect((await f.take("check")).modelChoice).toEqual(taken.modelChoice)
  expect(await f.invoke(taken.run, "judge", data, true)).toMatchObject({ status: "refused" })
  expect(f.calls).toEqual(["three"])
})

test("two resources bound to one account report one subscription", async () => {
  const f = await fixture()
  await f.bind("primary", "one")
  await f.bind("backup", "one")
  const { modelGroups } = await f.activity()
  expect(modelGroups.writing.choices.map((choice: { subscription: object }) => choice.subscription))
    .toEqual([{ id: 0, plan: "Claude Max" }, { id: 0, plan: "Claude Max" }])
  expect(JSON.stringify(modelGroups)).not.toMatch(/provider:|connection|account/)
})

const localOffers = [
  { workflow, ...choices[1], connector: "Writer B", available: true, windows: null },
  { workflow, ...choices[0], connector: "Writer A", available: true, plan: "Claude Max", windows: [{ window: "Weekly", remainingPercent: 65, resetsAt }, { window: "5-hour", remainingPercent: 10 }] },
  { workflow, ...judge, connector: "Judge", available: true, windows: [] },
]

test("only current managed offers grant the local writer and its required classifier, with private expiring telemetry", async () => {
  const original = process.env.CONVEX_SITE_URL
  const issuer = "https://fixture.convex.site"
  process.env.CONVEX_SITE_URL = issuer
  try {
    const f = await fixture(true)
    const managed = f.app.withIdentity({ ...identity, issuer, workerKind: "managed" })
    const request = { ...offer(), modelOffers: localOffers }
    await f.create()
    expect(await f.worker.mutation(workerTake, request)).toBeNull()
    expect(await f.app.run(ctx => ctx.db.query("workerModelReports").collect())).toEqual([])
    await expect(f.app.withIdentity({ ...identity, issuer, workerKind: "managed", workflows: ["elsewhere"] })
      .mutation(workerTake, request)).rejects.toThrow()
    await expect(managed.mutation(workerTake, { ...request, steps: [{ workflow, step: "write", drainOnly: true }] })).rejects.toThrow()
    expect(await managed.mutation(workerTake, { ...request, packageVersions: { [workflow]: "1.0.0" } })).toBeNull()
    for (const modelOffers of [
      [], localOffers.slice(0, 2), localOffers.slice(2),
      localOffers.map(one => ({ ...one, available: one.resource !== "judge" })),
      localOffers.map(one => ({ ...one, model: "unlisted" })),
      localOffers.map(one => ({ ...one, connector: "/private/account" })),
      localOffers.map(one => ({ ...one, plan: "person@example.org" })),
    ]) expect(await managed.mutation(workerTake, { ...request, modelOffers })).toBeNull()
    const taken = await managed.mutation(workerTake, request)
    expect(taken.modelChoice).toEqual({ ...choices[0], connector: "Writer A" })
    expect(taken.resources).toEqual({
      primary: { provider: "agentic", type: "generative-inference", connection: "worker", instance: "opus" },
      judge: { provider: "classifier", type: "classifier", connection: "worker", instance: judge.model },
    })
    expect(await managed.action(makeFunctionReference<"action">("workers:resourceCall"), {
      run: taken.run, resource: "primary", module: "inference", function: "generate", args: { model: "opus" },
    })).toMatchObject({ status: "refused" })
    expect((await f.activity()).modelGroups.writing).toMatchObject({ active: 1, choices: [
      { connector: "Writer A", subscription: { id: 0, plan: "Claude Max" }, windows: localOffers[1]!.windows },
      { connector: "Writer B", subscription: { id: 1 }, windows: null },
    ] })
    expect(JSON.stringify(await f.activity("another"))).not.toContain("Writer A")
    await f.app.run(async ctx => {
      const report = await ctx.db.query("workerModelReports").unique()
      await ctx.db.patch(report!._id, { expiresAt: 0 })
    })
    expect((await f.activity()).modelGroups.writing.active).toBeNull()
    await f.create()
    expect(await managed.mutation(workerTake, offer())).toBeNull()
    const { generation } = await f.app.query(f.component.tasks.migrationOwner, { workflow })
    await f.app.mutation(mutation("timerTurnDue"), { workflow, event: "tick", generation })
    expect(await managed.mutation(workerTake, { ...offer("timer"), modelGroups: false })).toMatchObject({ step: "timer" })
  } finally {
    if (original === undefined) delete process.env.CONVEX_SITE_URL
    else process.env.CONVEX_SITE_URL = original
  }
})

test("while registration is held only the old package can drain non-entry work, with no new grants", async () => {
  const f = await fixture(true)
  const previous = { ...source, version: "1.0.0" }
  const old = Workflow.make({
    name: workflow, package: previous, task, endStates: ["done"], budgets: { agents: 3, cpu: 1 },
    events: { arrive: { kind: "task" } },
    steps: step => ({ write: step.code(body), check: step.code(body) }),
    lines: [
      { from: { event: "arrive" }, to: { step: "write" } },
      { from: { step: "write", endState: "done" }, to: { step: "check" } },
      { from: { step: "check", endState: "done" }, to: { end: "done" } },
    ],
  })
  await f.app.mutation(f.component.workflows.register, { graph: old.graph, package: previous })
  await f.create()
  await f.create()
  const first = await f.app.mutation(f.component.worker.take, { worker: "existing", leaseMs: 60_000, steps: [{ workflow, step: "write" }] })
  await f.app.mutation(f.component.worker.complete, { workflow, run: first!.run, endState: "done" })
  const legacy = (step: string) => f.worker.mutation(workerTake, { ...offer(step, previous.version), modelGroups: false })
  expect(await legacy("write")).toBeNull()
  expect(await f.worker.mutation(workerTake, { ...offer("check"), modelOffers: localOffers })).toBeNull()
  const resumed = await legacy("check")
  expect(resumed.task.id).toBe(first!.task.id)
  expect(resumed.resources).toBeUndefined()
  expect(resumed.modelChoice).toBeUndefined()
  expect(await f.app.run(ctx => ctx.db.query("modelRunClaims").collect())).toEqual([])
})
