import { describe, expect, test } from "bun:test"
import { AgentRunner, computeLauncherTables, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { convexTest } from "convex-test"
import { Array, Option, Record, Schema } from "effect"
import type { InstalledConnector } from "../app/connectors/inventory"
import { workflowAdmissionTables } from "../app/workflows/admission"
import { workflowFunctions } from "../app/workflows/functions"
import { permittedOffers, type ModelReport } from "../app/workflows/model-offers"
import { resourceTables } from "../app/workflows/resources"
import { spendingLimitTables } from "../app/workflows/spending-limit"
import { NULL, ORGANIZATION } from "./callers"
import { PLAIN } from "./github-pipeline"

/**
 * What the organization binds its workflows' resources to, what that grants, and which model a run may take: over a
 * workflow and three connectors whose answers are made here and whose calls are recorded.
 */
const SHARE = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const OTHER_SHARE = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const base = Workflow.make({
  name: "review", package: { name: "review-workflow", version: "1.0.0" },
  task: TaskSchema.make({ fields: Schema.Struct({}) }), endStates: ["done"], budgets: { agents: 1, cpu: 1 }, events: { arrive: { kind: "task" } },
  steps: (step) => ({
    write: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }),
    check: step.code({ endStates: ["done"], run: function* () { return { endState: "done" as const } } }),
  }),
  lines: [{ from: { event: "arrive" }, to: { step: "write" } }, { from: { step: "write", endState: "done" }, to: { step: "check" } }, { from: { step: "check", endState: "done" }, to: { end: "done" } }],
})
type Resources = Readonly<Record<string, { readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>>
const RESOURCES: Resources = {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
  data: { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
  code: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
  opus: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  spare: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  judge: { provider: "classifier", type: "classifier", permissions: ["classify"] },
}
const WRITER = { writer: { kind: "agent" as const, choices: [{ resource: "opus", model: "big" }, { resource: "spare", model: "small" }] } }
const JUDGING = { judging: { kind: "decision" as const, choices: [{ resource: "judge", model: "jev" }] } }

const bound = (resource: keyof typeof RESOURCES, connection: string, instance: string, more: object = {}) => {
  const { provider, type } = Option.getOrThrow(Record.get(RESOURCES, resource))
  return { workflow: "review", resource, provider, type, connection, instance, ...more }
}
const BOUND = {
  machines: bound("machines", "compute:c1", "pool"), data: bound("data", "compute:c1", "pool/data"), code: bound("code", "github:g1", "acme/app"),
  opus: bound("opus", "models:a1", "one"), spare: bound("spare", "models:a1", "two"), judge: bound("judge", "models:a1", "jev"),
}
interface Server {
  readonly resources: Resources
  /** What the first step uses: resources, and one of a group's models. The second uses nothing. */
  readonly lists: ReadonlyArray<string>
  readonly maybeGroup: Option.Option<string>
  readonly groups: object
  readonly bindings: ReadonlyArray<object>
  readonly computeSystem: string
  readonly preparation: ReadonlyArray<object>
  readonly launches: ReadonlyArray<object>
  /** The runs the workflow's component knows, by id, and the newest runs of every step. */
  readonly runs: Readonly<Record<string, object>>
  readonly recent: ReadonlyArray<object>
  readonly claims: ReadonlyArray<object>
  /** What a connector says of an instance's capacity. */
  readonly capacity: (instance: string) => object
  readonly provides: ReadonlyArray<{ readonly provider: string; readonly type: string }>
  readonly workerModels: ReadonlyArray<string>
}
const SERVER: Server = {
  resources: RESOURCES, lists: Object.keys(RESOURCES), maybeGroup: Option.none(), groups: {}, bindings: Object.values(BOUND), computeSystem: "digitalocean",
  preparation: [{ organization: ORGANIZATION, mount: "compute", active: true, workerScopedPool: "pool" }], launches: [], runs: {}, recent: [], claims: [],
  capacity: () => ({ available: true }), provides: [{ provider: "agentic", type: "generative-inference" }, { provider: "classifier", type: "classifier" }], workerModels: [],
}
/** A server whose first step's agent takes one of the writer's models. */
const WRITING: Server = { ...SERVER, maybeGroup: Option.some("writer"), groups: { ...WRITER, ...JUDGING }, lists: ["opus", "spare"] }

const connector = (mount: string, system: string): InstalledConnector => ({
  ...PLAIN, mount, identity: { system, name: `The ${system}`, reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } }, modelGroups: mount === "models",
})
const start = async (server: Server) => {
  const calls: Array<{ readonly name: string; readonly args: unknown }> = []
  const graph = {
    ...base.graph, resources: Record.map(server.resources, (declared) => ({ ...declared, permissions: [...declared.permissions] })), modelGroups: { ...server.groups },
    steps: base.graph.steps.map((step) => step.id === "write" && Option.isSome(server.maybeGroup)
      ? { ...step, kind: "agent" as const, modelGroup: server.maybeGroup.value, access: { services: [AgentRunner.AgentRunner.key], resources: [...server.lists] } }
      : { ...step, access: { services: [], resources: step.id === "write" ? [...server.lists] : [] } }),
  }
  const workflows = workflowFunctions({
    workflowNames: ["review"], workflows: [{ ...base, graph }], components: componentsGeneric(), workerModelResources: { review: [...server.workerModels] },
    connectors: { organization: ORGANIZATION, installed: [connector("compute", server.computeSystem), connector("github", "github"), connector("models", "claude")] },
  })
  const app = convexTest(defineSchema({ ...resourceTables, ...computeLauncherTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}), "./convex/workflows.ts": () => Promise.resolve(workflows),
  })
  const recording = (name: string, answer: (args: Readonly<Record<string, unknown>>) => unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => { calls.push({ name, args }); return answer(args) }
  const answering = (answer: (args: Readonly<Record<string, unknown>>) => unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => answer(args)
  app.registerComponent("review", defineSchema({}), {
    "./review/_generated/api.ts": () => Promise.resolve({}),
    "./review/worker.ts": () => Promise.resolve({
      runOf: queryGeneric(answering(({ run }) => Option.getOrElse(Record.get(server.runs, String(run)), () => NULL))),
      oldestTakeable: mutationGeneric(answering(() => 1)),
      take: mutationGeneric(recording("take", ({ steps }) => {
        const [step] = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)))(steps)
        return { run: "new", task: { id: "t1" }, ...step }
      })),
    }),
    "./review/workflows.ts": () => Promise.resolve({
      get: queryGeneric(answering(() => ({ graph, version: "v", budgets: {}, package: { name: "review-workflow", version: "1.0.0" } }))),
      register: mutationGeneric(answering(() => NULL)),
    }),
    "./review/steps.ts": () => Promise.resolve({ recentRuns: queryGeneric(answering(({ step }) => step === "write" ? [...server.recent] : [])) }),
  })
  const accounts = (mount: string, types: ReadonlyArray<object>, ...connections: ReadonlyArray<string>) => ({
    [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
    [`./${mount}/connection.ts`]: () => Promise.resolve({
      types: queryGeneric({ args: {}, handler: () => [...types] }),
      forOrganization: queryGeneric(answering(({ organization }) => organization === ORGANIZATION
        ? connections.map((connection) => ({ connection, account: { id: "team", name: "Team" }, resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })) })) : [])),
      allow: mutationGeneric(recording("allow", () => NULL)),
    }),
  })
  app.registerComponent("compute", defineSchema({}), accounts("compute", [{ provider: "compute", type: "worker", permissions: ["run"] }, { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] }], "c1", "c2"))
  app.registerComponent("github", defineSchema({}), accounts("github", [{ provider: "git-host", type: "repository" }], "g1", "g2"))
  const capacity = answering(({ id }) => server.capacity(String(id)))
  app.registerComponent("models", defineSchema({}), {
    ...accounts("models", server.provides, "a1", "a2"),
    "./models/inference.ts": () => Promise.resolve({ capacity: queryGeneric(capacity) }), "./models/classifiers.ts": () => Promise.resolve({ capacity: queryGeneric(capacity) }),
  })
  await app.run(async ({ db }) => {
    for (const row of server.bindings) await db.insert("resourceBindings", { ...BOUND.code, ...row })
    for (const row of server.preparation) await db.insert("computePreparation", { organization: ORGANIZATION, mount: "compute", active: true, ...row })
    for (const row of server.claims) await db.insert("modelRunClaims", { workflow: "review", run: "r1", resource: "opus", connection: "models:a1", instance: "one", binding: OPUS, ...row })
    for (const row of server.launches) await db.insert("computeLaunches", { worker: "pool/w1", workflow: "review", holder: "workflow:review", connection: "c1", resource: "machines", state: "running", startedAt: 0, deadline: 0, ...row })
  })
  const read = (name: string, args: object = {}): Promise<unknown> => app.query(makeFunctionReference<"query">(`workflows:${name}`), { ...args })
  const change = (name: string, args: object = {}): Promise<unknown> => app.mutation(makeFunctionReference<"mutation">(`workflows:${name}`), { ...args })
  const rows = async () => (await app.run(({ db }) => db.query("resourceBindings").collect())).map(({ _id, _creationTime, ...row }) => row)
  const grantsOn = (connection: string) => Option.map(Array.findLast(calls, ({ name, args }) => name === "allow" && isOn(connection, args)), ({ args }) => args)
  return { app, calls, read, change, rows, grantsOn }
}
const isOn = (connection: string, args: unknown): boolean => Option.exists(Schema.decodeUnknownOption(Schema.Struct({ connection: Schema.String }))(args), (one) => one.connection === connection)
const OPUS = { connection: "models:a1", provider: "agentic", type: "generative-inference", instance: "one" }
const grant = (resourceType: string, instance: string, permission: string, more: object = {}) => ({ resourceType, instance, permission, ...more })
const given = (...grants: ReadonlyArray<object>) => Option.some(expect.objectContaining({ organization: ORGANIZATION, holder: "workflow:review", grants }))
const refused = (tag: string, message: string) => ({ data: { tag, message: expect.stringContaining(message) } })

describe("a binding", () => {
  const stateOf = async (server: Server, resource: string) => Array.findFirst(
    Schema.decodeUnknownSync(Schema.Array(Schema.StructWithRest(Schema.Struct({ name: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)])))(await (await start(server)).read("resourceRequirements", { workflow: "review" })),
    ({ name }) => name === resource,
  )
  const only = (row: object): Server => ({ ...SERVER, bindings: [row] })
  const compute = "the compute resource is unavailable on the organization's connection"

  test("holds while its connection provides what the workflow declares", async () => {
    for (const [resource, { connection, provider, type, instance }] of Object.entries(BOUND)) {
      expect(await stateOf(SERVER, resource)).toEqual(Option.some(expect.objectContaining({ status: "bound", binding: { connection, provider, type, instance } })))
    }
    expect(await stateOf(only({ ...BOUND.data, immutableId: SHARE }), "data")).toEqual(Option.some(expect.objectContaining({ status: "bound", binding: expect.objectContaining({ immutableId: SHARE }) })))
  })

  test.each([
    { name: "nothing is bound", server: { ...SERVER, bindings: [] }, resource: "code", reason: "the organization bound it to nothing" },
    { name: "it was bound as another type", server: only({ ...BOUND.code, provider: "agentic", type: "generative-inference" }), resource: "code", reason: "it is bound as a agentic generative-inference, and the workflow now declares a git-host repository" },
    { name: "its connection has ended", server: only({ ...BOUND.code, connection: "github:gone" }), resource: "code", reason: "its connection github:gone is no longer one of the organization's" },
    { name: "its connector no longer provides it", server: { ...only(BOUND.judge), provides: [{ provider: "agentic", type: "generative-inference" }] }, resource: "judge", reason: "its connection models:a1 (claude) no longer provides a classifier classifier" },
    { name: "compute was never prepared", server: { ...SERVER, preparation: [] }, resource: "machines", reason: compute },
    { name: "compute is prepared on another connector", server: { ...SERVER, preparation: [{ mount: "otherCompute", workerScopedPool: "pool" }] }, resource: "machines", reason: compute },
    { name: "the machines are of another pool", server: only({ ...BOUND.machines, instance: "other" }), resource: "machines", reason: compute },
    { name: "the filesystem is in another pool", server: only({ ...BOUND.data, instance: "other/data" }), resource: "data", reason: compute },
    { name: "nobody may run the machines", server: { ...SERVER, resources: { ...RESOURCES, machines: { provider: "compute", type: "worker", permissions: [] } } }, resource: "machines", reason: compute },
    { name: "it asks for a permission the account doesn't have", server: { ...SERVER, resources: { ...RESOURCES, data: { provider: "compute", type: "filesystem", permissions: ["own"] } } }, resource: "data", reason: compute },
    { name: "it is pinned on a connector that knows no pins", server: { ...only({ ...BOUND.data, immutableId: SHARE }), computeSystem: "aws" }, resource: "data", reason: "the installed connector does not support the filesystem mount pin" },
  ])("doesn't hold when $name", async ({ server, resource, reason }) => {
    expect(await stateOf(server, resource)).toEqual(Option.some(expect.objectContaining({ status: "unbound", reason })))
  })

  test("may be in any pool where the organization keeps to none", async () => {
    expect(await stateOf({ ...only({ ...BOUND.machines, instance: "other" }), preparation: [{}] }, "machines")).toEqual(Option.some(expect.objectContaining({ status: "bound" })))
  })

  test("says how the resource was last used, by a run that has ended", async () => {
    const useOf = async (server: Server, resource: string) => Option.map(await stateOf(server, resource), ({ use }) => use)
    const run = (status: string, more: object) => ({ run: "r", status, ...more })
    expect(await useOf(SERVER, "code")).toEqual(Option.some({ status: "unused" }))
    const recent = [run("running", { endedAt: 9 }), run("running", {}), run("failed", { endedAt: 5, error: "boom" }), run("ended", { endedAt: 3, endState: "done" })]
    expect(await useOf({ ...SERVER, recent }, "code")).toEqual(Option.some({ status: "failed", at: 5, by: "step", name: "write", reason: "boom" }))
    expect(await useOf({ ...SERVER, recent: recent.slice(3) }, "code")).toEqual(Option.some({ status: "worked", at: 3, step: "write", endState: "done" }))
    const chosen = [run("ended", { endedAt: 7, endState: "done", modelChoice: { resource: "spare", model: "small", connector: "The claude" } }), run("ended", { endedAt: 6, endState: "done", modelChoice: { resource: "opus", model: "big", connector: "The claude" } })]
    expect(await useOf({ ...WRITING, recent: chosen }, "opus")).toEqual(Option.some({ status: "worked", at: 6, step: "write", endState: "done" }))
    expect(await useOf({ ...WRITING, recent: chosen }, "spare")).toEqual(Option.some({ status: "worked", at: 7, step: "write", endState: "done" }))
  })
})

describe("binding a resource", () => {
  test("grants the workflow what it declares of all it is bound to on that connection, and nothing more", async () => {
    const { change, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.data] })
    await change("bindResource", { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" })
    expect(grantsOn("c1")).toEqual(given(grant("worker", "pool", "run"), grant("filesystem", "pool/data", "mount"), grant("filesystem", "pool/data", "administer")))
    expect(await rows()).toEqual([BOUND.data, BOUND.machines])
  })

  test.each([
    { name: "is on another connection", row: { ...BOUND.data, connection: "compute:c2" } }, { name: "is in another pool", row: { ...BOUND.data, instance: "other/data" } },
    { name: "is no longer what the workflow declares", row: { ...BOUND.data, type: "volume" } },
  ])("grants nothing for another of its bindings that $name", async ({ row }) => {
    const { change, grantsOn } = await start({ ...SERVER, bindings: [row] })
    await change("bindResource", { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" })
    expect(grantsOn("c1")).toEqual(given(grant("worker", "pool", "run")))
  })

  test("grants nothing for a model that was bound as something else", async () => {
    const { change, grantsOn } = await start({ ...SERVER, bindings: [{ ...BOUND.spare, provider: "classifier", type: "classifier" }] })
    await change("bindResource", { workflow: "review", resource: "opus", connection: "models:a1", instance: "one" })
    expect(grantsOn("a1")).toEqual(given(grant("generative-inference", "one", "generate")))
  })

  test("pins a mount to its share, and only the mount", async () => {
    const { change, grantsOn } = await start({ ...SERVER, bindings: [] })
    await change("bindResource", { workflow: "review", resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: SHARE })
    expect(grantsOn("c1")).toEqual(given(grant("filesystem", "pool/data", "mount", { immutableId: SHARE }), grant("filesystem", "pool/data", "administer")))
  })

  test("takes the grant away from the connection it was bound to before", async () => {
    const { change, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.code] })
    await change("bindResource", { workflow: "review", resource: "code", connection: "github:g2", instance: "Acme/App" })
    expect(grantsOn("g2")).toEqual(given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source")))
    expect(grantsOn("g1")).toEqual(given())
    expect(await rows()).toEqual([{ ...BOUND.code, connection: "github:g2" }])
    await change("unbindResource", { workflow: "review", resource: "code" })
    expect(grantsOn("g2")).toEqual(given())
    expect(await rows()).toEqual([])
  })

  const machines = { resource: "machines", connection: "compute:c1", instance: "pool" }
  test.each([
    { name: "a workflow that isn't installed", args: { ...machines, workflow: "gone" }, tag: "WorkflowNotRegistered", message: "workflow gone is not installed" },
    { name: "a resource it doesn't declare", args: { ...machines, resource: "gone" }, tag: "ResourceNotDeclared", message: "review declares no resource gone" },
    { name: "a connection that isn't the organization's", args: { ...machines, connection: "compute:c9" }, tag: "ConnectionNotTheOrganizations", message: "compute:c9 is not one of the organization's connections" },
    { name: "a connection of another type", args: { ...machines, connection: "github:g1" }, tag: "ResourceTypeMismatch", message: "github:g1 (github) provides git-host repository" },
    { name: "every instance", args: { ...machines, instance: "*" }, tag: "ResourceInstanceInvalid", message: "never to every one" }, { name: "no instance", args: { ...machines, instance: " " }, tag: "ResourceInstanceInvalid", message: "never to none" },
    { name: "another pool", args: { ...machines, instance: "other" }, tag: "ResourceInstanceInvalid", message: "unavailable on this connection" },
    { name: "a pin on what is no mount", args: { ...machines, immutableId: SHARE }, tag: "ResourcePinInvalid", message: "can pin only a declared DigitalOcean filesystem mount" },
    { name: "a pin that is no share's id", args: { resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: "x" }, tag: "ResourcePinInvalid", message: "to a share UUID" },
  ])("is refused for $name, and grants nothing", async ({ args, tag, message }) => {
    const { change, calls, rows } = await start({ ...SERVER, bindings: [] })
    await expect(change("bindResource", { workflow: "review", ...args })).rejects.toMatchObject(refused(tag, message))
    expect(calls).toEqual([])
    expect(await rows()).toEqual([])
  })

  test("is refused for a model the workflow's own worker provides", async () => {
    const { change, calls } = await start({ ...WRITING, bindings: [], workerModels: ["opus"] })
    await expect(change("bindResource", { workflow: "review", resource: "opus", connection: "models:a1", instance: "one" })).rejects.toMatchObject(refused("ResourceTypeMismatch", "Worker-provided models cannot be bound to a connector."))
    expect(calls).toEqual([])
  })

  test("is refused where two mounts of one share pin different ones", async () => {
    const { change } = await start({ ...SERVER, resources: { ...RESOURCES, twin: { provider: "compute", type: "filesystem", permissions: ["mount"] } }, bindings: [{ ...BOUND.data, immutableId: SHARE }] })
    for (const pin of [{}, { immutableId: OTHER_SHARE }]) {
      await expect(change("bindResource", { workflow: "review", resource: "twin", connection: "compute:c1", instance: "pool/data", ...pin })).rejects.toMatchObject(refused("ResourcePinConflict", "must agree on the immutable share ID"))
    }
    await change("bindResource", { workflow: "review", resource: "twin", connection: "compute:c1", instance: "pool/data", immutableId: SHARE })
  })

  test("waits for a machine that was started before machines kept receipts, and for no other", async () => {
    const bind = async (launch: object) => (await start({ ...SERVER, launches: [launch] })).change("bindResource", { workflow: "review", ...machines })
    for (const state of ["starting", "running"]) await expect(bind({ state })).rejects.toMatchObject(refused("ComputeDrainRequired", "Drain legacy workers"))
    for (const other of [{ state: "ended" }, { holder: "workflow:other" }, { connection: "c2" }, { workflow: "other" }]) await bind(other)
  })
})

describe("a replaced connection", () => {
  test("takes its bindings along, with their grants, and no other connection's", async () => {
    const { change, grantsOn, rows } = await start({ ...SERVER, bindings: [BOUND.code, BOUND.opus] })
    expect(await change("moveBindings", { from: "github:g1", to: "github:g2" })).toBe(1)
    expect(await rows()).toEqual([{ ...BOUND.code, connection: "github:g2" }, BOUND.opus])
    expect(grantsOn("g2")).toEqual(given(grant("repository", "acme/app", "read"), grant("repository", "acme/app", "write-source")))
    expect(grantsOn("g1")).toEqual(given())
    expect(grantsOn("a1")).toEqual(Option.none())
  })

  test("takes a binding along that the workflow no longer declares, granting nothing for it", async () => {
    const left = { ...BOUND.data, resource: "gone" }
    const { change, grantsOn, rows } = await start({ ...SERVER, bindings: [left, { ...BOUND.code, provider: "agentic" }] })
    expect(await change("moveBindings", { from: "compute:c1", to: "compute:c2" })).toBe(1)
    expect(await change("moveBindings", { from: "github:g1", to: "github:g2" })).toBe(1)
    expect(await rows()).toEqual([{ ...left, connection: "compute:c2" }, { ...BOUND.code, provider: "agentic", connection: "github:g2" }])
    expect([grantsOn("c1"), grantsOn("c2"), grantsOn("g1"), grantsOn("g2")]).toEqual([given(), Option.none(), Option.none(), Option.none()])
  })

  test("leaves the grants of a removed declaration until the workflow is registered again", async () => {
    const { change, grantsOn } = await start({ ...SERVER, resources: { code: Option.getOrThrow(Record.get(RESOURCES, "code")) }, lists: ["code"], bindings: [BOUND.machines] })
    await change("registerOne", { workflow: "review", hooks: { startSubWorkflowTasks: "a", subWorkflowTaskEnded: "b" } })
    expect(grantsOn("c1")).toEqual(given())
  })
})

describe("what a workflow can't start without", () => {
  const unbound = async (server: Server) => Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ resource: Schema.String })))(await (await start(server)).read("unboundResources")).map(({ resource }) => resource)

  test("is each resource that isn't bound, but no model another may stand in for or its worker provides", async () => {
    expect(await unbound({ ...SERVER, bindings: [BOUND.code] })).toEqual(["machines", "data", "opus", "spare", "judge"])
    expect(await unbound({ ...WRITING, resources: { opus: OPUS_DECLARED, spare: OPUS_DECLARED }, bindings: [] })).toEqual([])
    expect(await unbound({ ...WRITING, lists: ["opus", "spare", "judge"], bindings: [BOUND.machines, BOUND.data, BOUND.code] })).toEqual(["judge"])
    expect(await unbound({ ...WRITING, lists: ["opus", "spare", "judge"], bindings: [BOUND.machines, BOUND.data, BOUND.code], workerModels: ["judge"] })).toEqual([])
  })
})
const OPUS_DECLARED = { provider: "agentic", type: "generative-inference", permissions: ["generate"] }

describe("the resource a run calls", () => {
  const running = { run: "r1", status: "running", workflow: "review", step: "write" }
  const CHOICE = { resource: "opus", model: "big", connector: "The claude" }
  const taken: Server = { ...WRITING, lists: ["opus", "spare", "judge", "code", "machines"], runs: { r1: { ...running, modelChoice: CHOICE } }, claims: [{ model: "big" }] }
  const ofRun = async (server: Server, args: object) => await (await start(server)).read("resourceOfRun", { workflow: "review", step: "write", run: "r1", ...args })
  const no = (reason: string) => ({ status: "refused", reason: expect.stringContaining(reason) })

  test("is one its step lists, and the model it took as the connector still offers it", async () => {
    const { workflow: _workflow, resource: _resource, ...code } = BOUND.code
    expect(await ofRun({ ...SERVER, runs: { r1: running } }, { resource: "code" })).toEqual({ status: "bound", bound: code })
    expect(await ofRun(taken, { resource: "opus" })).toEqual({ status: "bound", bound: OPUS, model: "big", modelInstance: "one" })
  })

  test.each([
    { name: "one its step doesn't list", server: { ...SERVER, lists: ["opus"], runs: { r1: running } }, resource: "code", reason: "does not list the resource code in its access" },
    { name: "one the workflow doesn't declare", server: { ...SERVER, lists: ["gone"], runs: { r1: running } }, resource: "gone", reason: "review declares no resource gone" },
    { name: "the machines it runs on", server: { ...SERVER, runs: { r1: running } }, resource: "machines", reason: "is the machines the step runs on" },
    { name: "one that isn't bound", server: { ...SERVER, bindings: [], runs: { r1: running } }, resource: "code", reason: "is unbound: the organization bound it to nothing" },
    { name: "a model its worker provides", server: { ...taken, workerModels: ["opus"] }, resource: "opus", reason: "A worker-provided model has no connector operations." },
    { name: "a model its step doesn't name", server: { ...taken, groups: { writer: { kind: "agent", choices: [{ resource: "opus", model: "small" }] }, ...JUDGING } }, resource: "opus", reason: "no longer authorized or available" },
    { name: "a model with no room left", server: { ...taken, capacity: () => ({ available: false }) }, resource: "opus", reason: "no longer authorized or available" },
    { name: "a model of a connector that has another name now", server: { ...taken, runs: { r1: { ...running, modelChoice: { ...CHOICE, connector: "Another" } } } }, resource: "opus", reason: "no longer authorized or available" },
    { name: "another model than it took", server: taken, resource: "spare", reason: "the run did not take this inference resource" },
    { name: "a model bound elsewhere since", server: { ...taken, bindings: [{ ...BOUND.opus, instance: "two" }] }, resource: "opus", reason: "binding changed after the run took it" },
  ])("is never $name", async ({ server, resource, reason }) => {
    expect(await ofRun(server, { resource })).toEqual(no(reason))
  })

  test("is none for a step the workflow doesn't have, or a run that has ended", async () => {
    expect(await ofRun(SERVER, { resource: "code", step: "gone" })).toEqual(no("review has no step gone"))
    expect(await ofRun({ ...SERVER, runs: { r1: { ...running, status: "ended" } } }, { resource: "code" })).toEqual(no("does not belong to the current run"))
  })
})

describe("the model a run takes", () => {
  const take = async (server: Server, more: object = {}) => {
    const { change, app } = await start(server)
    const answer = await change("take", { worker: "laptop", steps: [{ workflow: "review", step: "write" }], leaseMs: 1000, modelGroups: true, managed: true, ...more })
    return { answer, claims: await app.run(({ db }) => db.query("modelRunClaims").collect()) }
  }
  const chose = (resource: string, model: string) => expect.objectContaining({ modelChoice: { resource, model, connector: "The claude" }, modelResource: resource })
  const MODELS = [BOUND.opus, BOUND.spare]
  const ready: Server = { ...WRITING, resources: { opus: OPUS_DECLARED, spare: OPUS_DECLARED }, groups: WRITER, bindings: MODELS }

  test("is the first of its step's with room, whose account no live run holds, and that account is its own from then on", async () => {
    const { answer, claims } = await take(ready)
    expect(answer).toEqual(chose("opus", "big"))
    expect(claims).toMatchObject([{ workflow: "review", run: "new", resource: "opus", model: "big", connection: "models:a1", instance: "one", binding: OPUS }])
    expect((await take({ ...ready, capacity: (instance) => ({ available: instance !== "one" }) })).answer).toEqual(chose("spare", "small"))
    const held = { ...ready, claims: [{ run: "r1" }], runs: { r1: { status: "running" } } }
    expect((await take(held)).answer).toEqual(chose("spare", "small"))
    const ended = await take({ ...held, runs: { r1: { status: "ended" } } })
    expect(ended.answer).toEqual(chose("opus", "big"))
    expect(ended.claims).toHaveLength(1)
  })

  test.each([
    { name: "may not generate", server: { ...ready, resources: { opus: { ...OPUS_DECLARED, permissions: [] }, spare: OPUS_DECLARED } } }, { name: "isn't bound", server: { ...ready, bindings: [BOUND.spare] } },
    { name: "is bound elsewhere than it was declared", server: { ...ready, bindings: [{ ...BOUND.opus, provider: "classifier", type: "classifier" }, BOUND.spare] } },
  ])("is never one that $name", async ({ server }) => {
    expect((await take(server)).answer).toEqual(chose("spare", "small"))
  })

  test("is a classifier only where it is bound to the very model the step names", async () => {
    const judging: Server = { ...WRITING, resources: { judge: Option.getOrThrow(Record.get(RESOURCES, "judge")) }, groups: JUDGING, maybeGroup: Option.some("judging"), lists: ["judge"] }
    expect((await take({ ...judging, bindings: [BOUND.judge] })).answer).toEqual(chose("judge", "jev"))
    expect((await take({ ...judging, bindings: [{ ...BOUND.judge, instance: "other" }] })).answer).toEqual(NULL)
    expect((await take({ ...judging, resources: { judge: { provider: "classifier", type: "classifier", permissions: [] } }, bindings: [BOUND.judge] })).answer).toEqual(NULL)
  })

  describe("on the worker's own account", () => {
    const offer = (resource: string, model: string, more: object = {}) => ({ workflow: "review", resource, model, connector: "Codex", available: true, ...more })
    const report = (...offers: ReadonlyArray<object>) => ({ modelReports: [{ workflow: "review", version: "1.0.0", account: "me", device: "laptop", offers }] })
    const local: Server = {
      ...WRITING, resources: { opus: OPUS_DECLARED, judge: Option.getOrThrow(Record.get(RESOURCES, "judge")) }, groups: { writer: { kind: "agent", choices: [{ resource: "opus", model: "big" }] }, ...JUDGING },
      lists: ["opus", "judge"], bindings: [BOUND.judge], workerModels: ["opus", "judge"],
    }
    const both = [offer("opus", "big"), offer("judge", "jev")]

    test("comes with the classifiers its step needs, all from that worker", async () => {
      const { answer, claims } = await take(local, report(...both))
      const own = { opus: { provider: "agentic", type: "generative-inference", connection: "worker", instance: "big" }, judge: { provider: "classifier", type: "classifier", connection: "worker", instance: "jev" } }
      expect(answer).toMatchObject({ modelChoice: { resource: "opus", model: "big", connector: "Codex" }, resources: own })
      expect(claims).toMatchObject([{ resource: "opus", connection: JSON.stringify(["worker", "me", "laptop"]), instance: "opus" }])
    })

    test.each([
      { name: "has no classifier", server: local, offers: [offer("opus", "big")] },
      { name: "has two classifiers", server: { ...local, groups: { ...local.groups, judging: { kind: "decision", choices: [{ resource: "judge", model: "jev" }, { resource: "judge", model: "other" }] } } }, offers: [...both, offer("judge", "other")] },
      { name: "says its classifier is unavailable", server: local, offers: [offer("opus", "big"), offer("judge", "jev", { available: false })] },
      { name: "has a writer beside the organization's classifier", server: { ...local, workerModels: ["opus"] }, offers: both }, { name: "says its writer is unavailable", server: local, offers: [offer("opus", "big", { available: false }), offer("judge", "jev")] },
    ])("is none when the worker $name", async ({ server, offers }) => {
      expect((await take(server, report(...offers))).answer).toEqual(NULL)
    })
  })
})

test("a member sees one allowance for the models on one account, and which of them a run holds", async () => {
  const windowsOf = (instance: string) => ({ available: true, windows: [{ window: instance, remainingPercent: 10 }] })
  const { read } = await start({ ...WRITING, resources: { opus: OPUS_DECLARED, spare: OPUS_DECLARED }, groups: WRITER, capacity: windowsOf, claims: [{ run: "r1" }], runs: { r1: { status: "running" } }, bindings: [BOUND.opus, BOUND.spare] })
  const shown = await read("modelGroups", { workflow: "review" })
  const windows = [{ window: "one", remainingPercent: 10 }]
  expect(shown).toMatchObject({ writer: { active: 1, choices: [{ name: "big", windows, subscription: { id: 0 } }, { name: "small", windows, subscription: { id: 0 } }] } })
  expect(JSON.stringify(shown)).not.toMatch(/models:|connection|a1/)
})

describe("the models a worker offers", () => {
  const graph = { ...base.graph, modelGroups: { ...WRITER } }
  const offer = { workflow: "review", resource: "opus", model: "big", connector: "Codex", available: true }
  const full = { ...offer, plan: "Max", windows: [{ window: "Weekly", remainingPercent: 0 }, { window: "Daily", remainingPercent: 100 }, { window: "Unknown", remainingPercent: NULL }] }

  test("are taken where the workflow names them and its workers may provide them", () => {
    const small = { ...offer, resource: "spare", model: "small", windows: NULL }
    expect(permittedOffers(graph, ["opus", "spare"], [full, small])).toEqual([full, small])
  })

  const WRONG: ReadonlyArray<{ readonly name: string; readonly offers: ModelReport["offers"] }> = [
    { name: "a resource its workers don't provide", offers: [{ ...offer, resource: "spare", model: "small" }] }, { name: "a model the workflow doesn't name", offers: [{ ...offer, model: "small" }] },
    { name: "another workflow", offers: [{ ...offer, workflow: "other" }] }, { name: "one model twice", offers: [offer, offer] }, { name: "a connector named by a path", offers: [{ ...offer, connector: "/private/account" }] },
    { name: "a connector without a name", offers: [{ ...offer, connector: " " }] }, { name: "a plan that is an address", offers: [{ ...offer, plan: "person@example.org" }] },
    { name: "more than all of an allowance", offers: [{ ...offer, windows: [{ window: "Weekly", remainingPercent: 101 }] }] }, { name: "less than none", offers: [{ ...offer, windows: [{ window: "Weekly", remainingPercent: -1 }] }] },
    { name: "a window named over two lines", offers: [{ ...offer, windows: [{ window: "a\nb", remainingPercent: 1 }] }] },
  ]
  test.each([...WRONG])("are refused for $name", ({ offers }) => {
    expect(permittedOffers(graph, ["opus"], offers)).toEqual([])
  })
})
