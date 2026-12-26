import { beforeEach, describe, expect, test } from "bun:test"
import { getFunctionName } from "convex/server"
import { ConvexError } from "convex/values"
import { Schema } from "effect"
import { AgentRunner, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { machineLaunchUses } from "../app/compute/launcher-tables"
import { workflowFunctions } from "../app/workflows/functions"
import { installWorkflows } from "../app/workflows/install"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { legacyAgent } from "./legacy-agent"
import { PLAIN } from "./github-pipeline"

/**
 * The organization's workflow functions as Convex runs them, over a database in memory that counts what is read of it, and workflow
 * components that record each call made to them. A real backend runs the same functions in `jive-abstract-organization`'s
 * integration test.
 */
type Row = Record<string, unknown> & { readonly _id: string }
class Database {
  readonly rows = new Map<string, Array<Row>>()
  reads = 0
  private ids = 0
  query(table: string) {
    const all = () => {
      this.reads += 1
      return this.rows.get(table) ?? []
    }
    const answers = (rows: () => ReadonlyArray<Row>) => ({
      collect: async () => [...rows()],
      unique: async () => rows()[0] ?? null,
      take: async (count: number) => rows().slice(0, count),
      async *[Symbol.asyncIterator]() { yield* rows() },
    })
    return {
      ...answers(all),
      withIndex: (_name: string, range: (q: unknown) => unknown) => {
        const equal: Array<{ readonly field: string; readonly value: unknown }> = []
        const q = { eq: (field: string, value: unknown) => { equal.push({ field, value }); return q } }
        range(q)
        return answers(() => all().filter((row) => equal.every(({ field, value }) => row[field] === value)))
      },
    }
  }
  async insert(table: string, value: Record<string, unknown>) {
    this.rows.set(table, [...(this.rows.get(table) ?? []), { ...value, _id: `${table}-${(this.ids += 1)}` }])
  }
  async replace(id: string, value: Record<string, unknown>) {
    for (const [table, rows] of this.rows) this.rows.set(table, rows.map((row) => (row._id === id ? { ...value, _id: id } : row)))
  }
  async delete(id: string) {
    for (const [table, rows] of this.rows) this.rows.set(table, rows.filter((row) => row._id !== id))
  }
}

const task = TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) })
const done = function* () {
  return { endState: "done" as const }
}
const oneStep = (input: { readonly name: string; readonly resources?: Record<string, { provider: string; type: string; permissions?: Array<string> }>; readonly uses?: ReadonlyArray<string> }) =>
  Workflow.make({
    name: input.name, task, endStates: ["done"], budgets: { agents: 0, cpu: 1 },
    ...(input.resources !== undefined ? { resources: input.resources } : {}),
    events: { arrive: { kind: "task" } },
    steps: (step) => ({ work: step.code({ endStates: ["done"], ...(input.uses !== undefined ? { access: { resources: input.uses } } : {}), run: done }) }),
    lines: [{ from: { event: "arrive" }, to: { step: "work" } }, { from: { step: "work", endState: "done" }, to: { end: "done" } }],
  })

const repository = { provider: "git-host", type: "repository" }
const board = { provider: "task-board", type: "board" }
const review = oneStep({ name: "review", resources: { source: repository, board }, uses: ["source"] })
const plain = oneStep({ name: "plain" })

/** The organization this server is: the one name its connectors are asked about. */
const ORGANIZATION = "acme"

/**
 * The organization's connectors as their components answer: the types each provides and the connections each holds,
 * per organization. A connection is named `<mount>:<id>`, the id its component gives it.
 */
interface FakeConnector { types: Array<{ provider: string; type: string }>; held: Record<string, Array<string>> }
let connectors: Record<string, FakeConnector>
let inventoryReads: Array<{ readonly function: string; readonly args: any }>
/** Each `connection.allow` a connector was asked for: the holder's grants on one connection, replacing what it held. */
let grantsWritten: Array<{ readonly function: string; readonly args: any }>
/** The resource functions connectors ran, with the connection and caller this server named. */
let resourceCalls: Array<{ readonly function: string; readonly args: any }>
const installedConnectors = [{ ...PLAIN, mount: "github", identity: { system: "github", name: "github", reach: "repositoryOwner" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } } }, { ...PLAIN, mount: "jira", identity: { system: "jira", name: "jira", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } } }]
/** Gives the organization exactly these connections of a connector, as its component would after a sign-in or disconnect. */
const holds = (mount: string, ...ids: ReadonlyArray<string>) => { connectors[mount]!.held[ORGANIZATION] = [...ids] }
const github = "github:1"
const jira = "jira:1"

let db: Database
/** Runs of each step, newest first, keyed by `<workflow>.<step>`. */
let stepRuns: Record<string, Array<{ status: string; startedAt: number; endedAt?: number; endState?: string; error?: string }>>
let calls: Array<{ readonly function: string; readonly args: any }>
/** A component whose functions are named by `<component>.<module>.<function>`, so a call says which it reached. */
const componentOf = (name: string) => new Proxy({}, { get: (_target, module) => new Proxy({}, { get: (_inner, fn) => `${name}.${String(module)}.${String(fn)}` }) })
/** When each workflow's oldest task entered its queue, as its component answers `oldestTakeable`. */
const waitingSince: Record<string, number> = { review: 1, plain: 3, other: 4, thinking: 0 }
const run = async (reference: string, args: any) => {
  const [component, module, name] = reference.split(".") as [string, string, string]
  const connector = connectors[component]
  if (connector !== undefined && module === "connection" && name === "allow") {
    grantsWritten.push({ function: reference, args })
    return null
  }
  if (connector !== undefined && module === "connection") {
    inventoryReads.push({ function: reference, args })
    if (name === "types") return connector.types
    if (name === "forOrganization") return (connector.held[args.organization] ?? []).map((id) => ({ connection: id, account: { id: "a", name: "a" }, expiresAt: null }))
    throw new Error(`the binding code asked a connector for ${reference}`)
  }
  if (connector !== undefined) {
    resourceCalls.push({ function: reference, args })
    return { status: "found", resource: { id: args.id } }
  }
  calls.push({ function: reference, args })
  if (name === "oldestTakeable") return waitingSince[component]
  if (component === "reading" && module === "worker" && name === "runOf") return { workflow: component, step: "work", status: args.run === "live" ? "running" : "ended" }
  if (module === "worker" && name === "take") return { run: `run-${component}`, workflow: component, step: "work", task: { id: "task-1", fields: { name: "x" }, files: [], notes: [] } }
  if (module === "tasks" && name === "get") return { fields: { name: "x" } }
  if (module === "workflows" && name === "get") return null
  if (module === "steps" && name === "recentRuns") return (stepRuns[`${component}.${args.step}`] ?? []).slice(0, args.limit)
  return "made"
}
/** The app's generated `components`: one recording component per workflow and per connector mount. */
const components: Record<string, any> = { review: componentOf("review"), plain: componentOf("plain"), github: componentOf("github"), jira: componentOf("jira") }
const functionsOf = (workflows: Parameters<typeof workflowFunctions>[0]["workflows"], over: Record<string, any> = components) =>
  workflowFunctions({ workflowNames: workflows.map((workflow) => workflow.name), workflows, components: over, connectors: { organization: ORGANIZATION, installed: installedConnectors } })
const functions = functionsOf([review, plain])
const call = (name: keyof typeof functions, args: unknown = {}): Promise<any> => (functions[name] as any)._handler({ db, runQuery: run, runMutation: run }, args)
const appCall = (identity: Record<string, unknown> | null, name: keyof typeof functions, args: unknown = {}): Promise<any> =>
  (functions[name] as any)._handler({ db, runQuery: run, runMutation: run, auth: { getUserIdentity: async () => identity } }, args)
const member = { issuer: WORKER_ISSUER, subject: "account", organization: ORGANIZATION, role: "member" }
const owner = { ...member, role: "owner" }
const refusal = async (promise: Promise<unknown>): Promise<{ readonly tag: string; readonly message: string }> => {
  try {
    await promise
  } catch (error) {
    return (error as { data: { tag: string; message: string } }).data
  }
  throw new Error("it was not refused")
}
const create = (workflow: string) => call("createTask", { workflow, fields: { name: "x" } })
const take = (...workflows: ReadonlyArray<string>) => call("take", { worker: "w", leaseMs: 1, steps: workflows.map((workflow) => ({ workflow, step: "work" })) })
const bind = (resource: string, connection: string, instance: string, workflow = "review") => call("bindResource", { workflow, resource, connection, instance })
const bindBoth = async () => {
  await bind("source", github, "jive-sh/docs")
  await bind("board", jira, "JIVE")
}

beforeEach(() => {
  db = new Database()
  calls = []
  inventoryReads = []
  grantsWritten = []
  resourceCalls = []
  stepRuns = {}
  connectors = {
    github: { types: [{ provider: "git-host", type: "organization" }, repository], held: { [ORGANIZATION]: ["1"], other: ["9"] } },
    jira: { types: [board], held: { [ORGANIZATION]: ["1"] } },
  }
})

describe("binding a resource", () => {
  test("reads requirements and effective bindings from the organization's own workflow state and connectors", async () => {
    await bind("source", github, "jive-sh/docs")
    expect(await call("resourceRequirements", { workflow: "review" })).toEqual([
      { name: "source", ...repository, status: "bound", binding: { ...repository, connection: github, instance: "jive-sh/docs" }, use: { status: "unused" } },
      { name: "board", ...board, status: "unbound", reason: "the organization bound it to nothing" },
    ])
    holds("github")
    expect(await call("resourceRequirements", { workflow: "review" })).toEqual([
      { name: "source", ...repository, status: "unbound", reason: "its connection github:1 is no longer one of the organization's" },
      { name: "board", ...board, status: "unbound", reason: "the organization bound it to nothing" },
    ])
  })

  test("reads no resource table and asks no connector for an installed workflow with no declarations", async () => {
    expect(await call("resourceRequirements", { workflow: "plain" })).toEqual([])
    expect(db.reads).toBe(0)
    expect(inventoryReads).toEqual([])
    expect(await refusal(call("resourceRequirements", { workflow: "missing" }))).toMatchObject({ tag: "WorkflowNotRegistered" })
  })

  test("asks a connector only about this organization's connections", async () => {
    await bind("source", github, "jive-sh/docs")
    expect(inventoryReads.filter(({ function: name }) => name.endsWith(".forOrganization")).map(({ args }) => args)).toEqual([{ organization: ORGANIZATION }])
  })

  test("to a connection another organization holds in the same connector is refused, and binds nothing", async () => {
    expect(await refusal(bind("source", "github:9", "other/docs"))).toEqual({
      tag: "ConnectionNotTheOrganizations",
      message: "resource source of review can't be bound: github:9 is not one of the organization's connections",
    })
    expect(db.rows.get("resourceBindings")).toBeUndefined()
  })

  test.each([{ connection: "gitlab:1" }, { connection: "github" }, { connection: "github:" }, { connection: ":1" }])(
    "to '$connection', which names no installed connector's connection, is refused",
    async ({ connection }) => {
      expect((await refusal(bind("source", connection, "jive-sh/docs"))).tag).toBe("ConnectionNotTheOrganizations")
    },
  )

  test("to a connection of another provider is refused", async () => {
    expect(await refusal(bind("source", jira, "JIVE"))).toEqual({
      tag: "ResourceTypeMismatch", message: "resource source of review is a git-host repository, and jira:1 (jira) provides task-board board",
    })
  })

  test("to a connection with the provider but not the type is refused", async () => {
    connectors.github!.types = [{ provider: "git-host", type: "organization" }]
    expect((await refusal(bind("source", github, "jive-sh/docs"))).tag).toBe("ResourceTypeMismatch")
  })

  test("to a connection with the type of another provider is refused", async () => {
    connectors.github!.types = [{ provider: "artifact-host", type: "repository" }]
    expect((await refusal(bind("source", github, "jive-sh/docs"))).tag).toBe("ResourceTypeMismatch")
  })

  test.each([{ instance: "*" }, { instance: "" }, { instance: "  " }])("to the instance '$instance' is refused", async ({ instance }) => {
    expect((await refusal(bind("source", github, instance))).tag).toBe("ResourceInstanceInvalid")
  })

  test("the workflow does not declare is refused", async () => {
    expect((await refusal(bind("sources", github, "jive-sh/docs"))).tag).toBe("ResourceNotDeclared")
    expect((await refusal(bind("source", github, "jive-sh/docs", "plain"))).tag).toBe("ResourceNotDeclared")
    expect((await refusal(bind("source", github, "jive-sh/docs", "unknown"))).tag).toBe("WorkflowNotRegistered")
  })

  test("again replaces what it was bound to", async () => {
    await bindBoth()
    await bind("source", github, "jive-sh/server")
    expect((db.rows.get("resourceBindings") ?? []).map((row) => row.instance).sort()).toEqual(["JIVE", "jive-sh/server"])
  })
})

describe("app workflows", () => {
  test("only a verified person of this organization reads workflows or checks needs", async () => {
    for (const identity of [null, { ...member, organization: "other" }, { ...member, issuer: "https://other.example" },
      { issuer: WORKER_ISSUER, subject: "worker", organization: ORGANIZATION }]) {
      await expect(appCall(identity, "list")).rejects.toThrow("member of this organization")
      await expect(appCall(identity, "requirements", { workflow: "review" })).rejects.toThrow("member of this organization")
      await expect(appCall(identity, "checkNeeds", { workflows: [] })).rejects.toThrow("member of this organization")
    }
    expect(calls).toEqual([])
    expect(inventoryReads).toEqual([])
    expect(db.reads).toBe(0)
    expect(await appCall(member, "list")).toEqual(await call("installedWorkflows"))
    expect(await appCall(owner, "requirements", { workflow: "review" })).toEqual(await call("resourceRequirements", { workflow: "review" }))
  })

  test("reports installed providers, met types and missing connectors from the organization's own inventory", async () => {
    holds("jira")
    const resources = [
      { name: "source", ...repository }, { name: "board", ...board },
      { name: "path", provider: "git-host", type: "file" },
      { name: "sandbox", provider: "compute", type: "worker" },
    ]
    expect(await appCall(member, "checkNeeds", { workflows: [{ name: "newWorkflow", resources }] })).toEqual([{ name: "newWorkflow", resources: [
      { ...resources[0], connectorInstalled: true, connections: [{ connection: github, system: "github" }] },
      { ...resources[1], connectorInstalled: true, connections: [] },
      { ...resources[2], connectorInstalled: true, connections: [] },
      { ...resources[3], connectorInstalled: false, connections: [] },
    ] }])
    expect(inventoryReads.filter(({ function: name }) => name.endsWith(".forOrganization")).map(({ args }) => args)).toEqual([
      { organization: ORGANIZATION }, { organization: ORGANIZATION },
    ])
    inventoryReads = []
    expect(await appCall(member, "checkNeeds", { workflows: [{ name: "plain", resources: [] }] })).toEqual([{ name: "plain", resources: [] }])
    expect(inventoryReads).toEqual([])
  })

  test("only owners change bindings, and the connection must belong to this organization", async () => {
    const args = { workflow: "review", resource: "source", connection: github, instance: "jive-sh/docs" }
    await expect(appCall(member, "bind", args)).rejects.toThrow("Only an owner")
    await expect(appCall({ ...owner, organization: "other" }, "bind", args)).rejects.toThrow("Only an owner")
    await expect(appCall(owner, "bind", { ...args, connection: "github:9" })).rejects.toThrow("not one of the organization's connections")
    expect(await appCall(owner, "bind", args)).toBeNull()
    await expect(appCall(member, "unbind", { workflow: args.workflow, resource: args.resource })).rejects.toThrow("Only an owner")
    expect(await appCall(member, "requirements", { workflow: "review" })).toContainEqual({
      name: "source", ...repository, status: "bound", binding: { ...repository, connection: github, instance: "jive-sh/docs" }, use: { status: "unused" },
    })
    expect(await appCall(owner, "unbind", { workflow: args.workflow, resource: args.resource })).toBeNull()
    expect(await appCall(member, "requirements", { workflow: "review" })).toContainEqual({
      name: "source", ...repository, status: "unbound", reason: "the organization bound it to nothing",
    })
  })
})

describe("a bound resource's latest use", () => {
  const launching = workflowFunctions({ workflowNames: ["review", "plain"], workflows: [review, plain], components, connectors: { organization: ORGANIZATION, installed: installedConnectors }, otherUses: [machineLaunchUses] })
  const useOf = async (name = "source"): Promise<unknown> => {
    const read = await (launching.resourceRequirements as any)._handler({ db, runQuery: run, runMutation: run }, { workflow: "review" })
    return read.find((one: { name: string }) => one.name === name).use
  }
  const launch = (row: Record<string, unknown>) => db.insert("computeLaunches", {
    worker: "pool/m", connection: "1", holder: "workflow:review", workflow: "review", resource: "source", state: "ended", startedAt: 1, deadline: 99, ...row,
  })
  beforeEach(() => bind("source", github, "jive-sh/docs"))

  test("is unused while no step run that names it, and no machine started for it, has ended", async () => {
    stepRuns["review.work"] = [{ status: "running", startedAt: 5 }]
    await launch({ state: "running", endedAt: undefined })
    expect(await useOf()).toEqual({ status: "unused" })
  })

  test("worked when the newest ended run of a step naming it reached an end state, skipping a run still under way", async () => {
    stepRuns["review.work"] = [{ status: "running", startedAt: 9 }, { status: "ended", startedAt: 6, endedAt: 7, endState: "done" }, { status: "failed", startedAt: 2, endedAt: 3, error: "old" }]
    expect(await useOf()).toEqual({ status: "worked", at: 7, step: "work", endState: "done" })
  })

  test("failed when that run failed, with the step's own error", async () => {
    stepRuns["review.work"] = [{ status: "failed", startedAt: 6, endedAt: 7, error: "a file read back differs" }]
    expect(await useOf()).toEqual({ status: "failed", at: 7, by: "step", name: "work", reason: "a file read back differs" })
  })

  test("failed when a machine started for it ended badly after the step last worked, with how it ended", async () => {
    stepRuns["review.work"] = [{ status: "ended", startedAt: 6, endedAt: 7, endState: "done" }]
    await launch({ worker: "pool/old", endedAt: 5, result: "failed", exitCode: 1 })
    expect(await useOf()).toEqual({ status: "worked", at: 7, step: "work", endState: "done" })
    await launch({ worker: "pool/new", endedAt: 8, result: "not started: the connection was refused", exitCode: null })
    expect(await useOf()).toEqual({ status: "failed", at: 8, by: "machine", name: "pool/new", reason: "not started: the connection was refused" })
    await launch({ worker: "pool/newer", endedAt: 9, result: "timedOut", exitCode: 137 })
    expect(await useOf()).toEqual({ status: "failed", at: 9, by: "machine", name: "pool/newer", reason: "timedOut (exit 137)" })
  })

  test.each([{ result: "removed" }, { result: "succeeded" }])("takes no account of a machine that ended $result", async ({ result }) => {
    await launch({ endedAt: 8, result, exitCode: 0 })
    expect(await useOf()).toEqual({ status: "unused" })
  })

  test("takes no account of another workflow's or another resource's machines", async () => {
    await launch({ holder: "workflow:plain", workflow: "plain", endedAt: 8, result: "failed" })
    await launch({ resource: "board", endedAt: 8, result: "failed" })
    expect(await useOf()).toEqual({ status: "unused" })
  })

  test("is unused for a bound resource no step names, and an unbound one reports no use", async () => {
    await bind("board", jira, "JIVE")
    stepRuns["review.work"] = [{ status: "ended", startedAt: 6, endedAt: 7, endState: "done" }]
    expect(await useOf("board")).toEqual({ status: "unused" })
    holds("jira")
    expect(await useOf("board")).toBeUndefined()
  })

  test("reads only the ten newest attempts, including running ones", async () => {
    stepRuns["review.work"] = [
      ...Array.from({ length: 10 }, (_, index) => ({ status: "running", startedAt: 12 - index })),
      { status: "ended", startedAt: 1, endedAt: 2, endState: "done" },
    ]
    expect(await useOf()).toEqual({ status: "unused" })
    expect(calls.filter(one => one.function === "review.steps.recentRuns")).toEqual([
      { function: "review.steps.recentRuns", args: { workflow: "review", step: "work", limit: 10 } },
    ])
  })

  test("is read only for a member's read, never when work starts", async () => {
    await bind("board", jira, "JIVE")
    await create("review")
    expect(calls.some(({ function: name }) => name.endsWith(".tasks.create"))).toBe(true)
    expect(calls.some(({ function: name }) => name.endsWith(".recentRuns"))).toBe(false)
  })
})

describe("a workflow with an unbound resource", () => {
  test("makes no task, and the refusal names each unbound resource", async () => {
    expect(await refusal(create("review"))).toEqual({
      tag: "ResourceUnbound",
      message:
        "review starts nothing: resource source of review is unbound (the organization bound it to nothing); resource board of review is unbound (the organization bound it to nothing)",
    })
    expect(calls).toEqual([])
  })

  test("sends no task back to work", async () => {
    expect((await refusal(call("requeueTask", { workflow: "review", task: "task-1", event: "arrive", note: "again" }))).tag).toBe("ResourceUnbound")
    expect(calls).toEqual([])
  })

  test("is refused while any one of its resources is unbound", async () => {
    await bind("source", github, "jive-sh/docs")
    expect((await refusal(create("review"))).message).toBe("review starts nothing: resource board of review is unbound (the organization bound it to nothing)")
  })

  test("gives a worker nothing, and the component is not asked", async () => {
    expect(await take("review")).toBeNull()
    expect(calls).toEqual([])
  })

  test("does not keep another workflow's task from a worker, though it has waited longer", async () => {
    expect(await take("review", "plain")).toMatchObject({ workflow: "plain" })
  })

  test("is listed with why", async () => {
    expect(await call("unboundResources")).toEqual([
      { workflow: "review", resource: "source", reason: "the organization bound it to nothing" },
      { workflow: "review", resource: "board", reason: "the organization bound it to nothing" },
    ])
  })
})

test("a timer refuses the same unbound resources as createTask and starts its turn once they are bound", async () => {
  const tick = { workflow: "review", event: "tick", generation: 7 }
  const { message } = await refusal(create("review"))

  await call("timerTurnDue", tick)
  expect(calls).toEqual([{ function: "review.events.refuseTimerTurn", args: { ...tick, reason: message } }])

  await bindBoth()
  calls.length = 0
  await call("timerTurnDue", tick)
  expect(calls).toEqual([{ function: "review.events.startTimerTurn", args: tick }])
})

describe("a workflow whose resources are all bound", () => {
  beforeEach(bindBoth)

  test("makes tasks", async () => {
    expect(await create("review")).toBe("made")
    expect(await call("unboundResources")).toEqual([])
  })

  test("gives a worker its step's resources: those the step's access names, and no other", async () => {
    expect((await take("review")).resources).toEqual({ source: { connection: github, provider: "git-host", type: "repository", instance: "jive-sh/docs" } })
  })

  test("starts nothing once a connection it is bound to is gone from its connector, with no deploy between", async () => {
    holds("jira")
    expect((await refusal(create("review"))).message).toContain("resource board of review is unbound (its connection jira:1 is no longer one of the organization's)")
    expect(await take("review")).toBeNull()
  })

  test("starts again once the connector holds that connection again, and the binding kept its connection", async () => {
    holds("jira")
    expect(await take("review")).toBeNull()
    expect(db.rows.get("resourceBindings")?.find((row) => row.resource === "board")?.connection).toBe(jira)
    holds("jira", "1")
    expect(await create("review")).toBe("made")
  })

  test("never moves to another connection of the same connector when its own is gone", async () => {
    holds("github", "2")
    expect(await call("unboundResources")).toEqual([
      { workflow: "review", resource: "source", reason: "its connection github:1 is no longer one of the organization's" },
    ])
    expect(await take("review")).toBeNull()
  })

  test("starts nothing once the connector no longer provides the type", async () => {
    connectors.github!.types = []
    expect((await refusal(create("review"))).message).toContain("its connection github:1 (github) no longer provides a git-host repository")
  })

  test("starts nothing once it declares another type under the same name", async () => {
    const changed = oneStep({ name: "review", resources: { source: { provider: "git-host", type: "organization" }, board } })
    const redeployed = functionsOf([changed])
    const args = { workflow: "review", fields: { name: "x" } }
    const refused = await refusal((redeployed.createTask as any)._handler({ db, runQuery: run, runMutation: run }, args))
    expect(refused.message).toContain("it is bound as a git-host repository, and the workflow now declares a git-host organization")
  })

  test("starts nothing once it is unbound", async () => {
    await call("unbindResource", { workflow: "review", resource: "source" })
    expect((await refusal(create("review"))).tag).toBe("ResourceUnbound")
  })
})

describe("installing the organization's workflows", () => {
  test("installs each named workflow's component once, under its own name", () => {
    const used: Array<{ readonly name: string }> = []
    installWorkflows({ app: { use: (_component, options) => used.push(options) }, component: "platform", workflowNames: ["review", "plain"] })
    expect(used).toEqual([{ name: "review" }, { name: "plain" }])
  })

  test("refuses a list naming one workflow twice, both for the components and for the functions over them", () => {
    const used: Array<unknown> = []
    expect(() => installWorkflows({ app: { use: (_component, options) => used.push(options) }, component: "platform", workflowNames: ["review", "plain", "review"] })).toThrow(
      "the organization lists review more than once; each workflow is installed once",
    )
    expect(used).toEqual([])
    expect(() => functionsOf([plain, review, plain])).toThrow("the organization lists plain more than once")
  })

  test("refuses a workflow the app installed no component for", () => {
    expect(() => functionsOf([review, plain], { review: components.review })).toThrow(
      "plain has no component; convex.config.ts installs it with installWorkflows",
    )
  })

  test("refuses definitions that name other workflows than the names installWorkflows installed components under", () => {
    const connectors = { organization: ORGANIZATION, installed: installedConnectors }
    const differing = (workflowNames: ReadonlyArray<string>) => {
      try {
        workflowFunctions({ workflowNames, workflows: [review, plain], components, connectors })
      } catch (error) {
        return error instanceof ConvexError ? error.data : error
      }
      return "not refused"
    }
    expect(differing(["review"])).toEqual({
      tag: "WorkflowListsDiffer", message: "installed.ts and installedWorkflows.ts list different workflows: plain is not in installed.ts's workflowNames",
    })
    expect(differing(["review", "plain", "triage"])).toEqual({
      tag: "WorkflowListsDiffer", message: "installed.ts and installedWorkflows.ts list different workflows: triage has no definition",
    })
    expect(differing(["review", "triage"])).toEqual({
      tag: "WorkflowListsDiffer",
      message: "installed.ts and installedWorkflows.ts list different workflows: triage has no definition; plain is not in installed.ts's workflowNames",
    })
    // The same names in another order are the same workflows: each component is found by its workflow's name.
    expect(differing(["plain", "review"])).toBe("not refused")
  })

  test("refuses a workflow it doesn't install, naming the organization", async () => {
    expect(await refusal(create("unknown"))).toEqual({ tag: "WorkflowNotRegistered", message: "workflow unknown is not installed in this organization" })
  })

  test("gives a worker the task that has waited longest across every workflow it asks for", async () => {
    await bindBoth()
    expect(await take("plain", "review")).toMatchObject({ workflow: "review" })
    expect(calls.filter((made) => made.function.endsWith(".worker.take")).map((made) => made.function)).toEqual(["review.worker.take"])
  })

  test("checks a task's fields against its workflow's task schema before the component is asked", async () => {
    expect(await refusal(call("createTask", { workflow: "plain", fields: { name: 7 } }))).toMatchObject({ tag: "InvalidTaskFields" })
    expect(calls).toEqual([])
  })

  test("only the app reads and binding mutations are public", () => {
    const app = new Set(["list", "requirements", "checkNeeds", "bind", "unbind"])
    for (const [name, fn] of Object.entries(functions) as ReadonlyArray<[string, { isPublic?: boolean; isInternal?: boolean }]>) {
      expect({ name, isPublic: fn.isPublic === true, isInternal: fn.isInternal === true }).toEqual({ name, isPublic: app.has(name), isInternal: !app.has(name) })
    }
  })
})

test("a workflow that depends on no resource reads neither table, and its worker is given none", async () => {
  await create("plain")
  await call("requeueTask", { workflow: "plain", task: "task-1", event: "arrive", note: "again" })
  expect(await take("plain")).not.toHaveProperty("resources")
  expect(db.reads).toBe(0)
})


describe("a binding's grant", () => {
  const reading = oneStep({ name: "reading", resources: { source: { ...repository, permissions: ["read", "write"] }, board: { ...board, permissions: ["read"] } }, uses: ["source"] })
  const readingFunctions = functionsOf([reading], { ...components, reading: componentOf("reading") })
  const callReading = (name: keyof typeof readingFunctions, args: unknown): Promise<any> => (readingFunctions[name] as any)._handler({ db, runQuery: run, runMutation: run }, args)
  const bindReading = (resource: string, connection: string, instance: string) => callReading("bindResource", { workflow: "reading", resource, connection, instance })
  const holder = "workflow:reading"

  test("gives the workflow exactly its declared permissions on the bound instance, at that connection's connector", async () => {
    await bindReading("source", github, "jive-sh/docs")
    expect(grantsWritten).toEqual([{
      function: "github.connection.allow",
      args: { connection: "1", organization: ORGANIZATION, holder, grants: [{ resourceType: "repository", instance: "jive-sh/docs", permission: "read" }, { resourceType: "repository", instance: "jive-sh/docs", permission: "write" }] },
    }])
  })

  test("names only the resources bound to that connection: another connector's binding is its own grant", async () => {
    await bindReading("source", github, "jive-sh/docs")
    await bindReading("board", jira, "JIVE")
    expect(grantsWritten.at(-1)).toEqual({ function: "jira.connection.allow", args: { connection: "1", organization: ORGANIZATION, holder, grants: [{ resourceType: "board", instance: "JIVE", permission: "read" }] } })
  })

  test("moves with the binding: a new instance replaces the grant, and a connection left behind loses it", async () => {
    connectors.github!.held[ORGANIZATION] = ["1", "2"]
    await bindReading("source", github, "jive-sh/docs")
    await bindReading("source", github, "jive-sh/app")
    expect(grantsWritten.at(-1)!.args.grants.map((grant: { instance: string }) => grant.instance)).toEqual(["jive-sh/app", "jive-sh/app"])
    await bindReading("source", "github:2", "jive-sh/app")
    expect(grantsWritten.slice(-2).map(({ args }) => ({ connection: args.connection, grants: args.grants.length }))).toEqual([{ connection: "2", grants: 2 }, { connection: "1", grants: 0 }])
  })

  test("is taken away with the binding", async () => {
    await bindReading("source", github, "jive-sh/docs")
    await callReading("unbindResource", { workflow: "reading", resource: "source" })
    expect(grantsWritten.at(-1)).toEqual({ function: "github.connection.allow", args: { connection: "1", organization: ORGANIZATION, holder, grants: [] } })
  })

  test("is no grant at all for a resource that declares no permissions", async () => {
    await bind("source", github, "jive-sh/docs")
    expect(grantsWritten).toEqual([{ function: "github.connection.allow", args: { connection: "1", organization: ORGANIZATION, holder: "workflow:review", grants: [] } }])
  })
})

describe("a run's call on its resource", () => {
  const reading = oneStep({ name: "reading", resources: { source: { ...repository, permissions: ["read"] }, sibling: { ...repository, permissions: ["administer"] }, board: { ...board, permissions: ["read"] } }, uses: ["source"] })
  const readingFunctions = functionsOf([reading], { ...components, reading: componentOf("reading") })
  const ctx = {
    db: undefined as unknown as Database,
    runMutation: run,
    runAction: run,
    // The action reads its binding through the app's own `workflows:resourceOfRun`, which the app exports from these functions.
    runQuery: (reference: unknown, args: any) =>
      typeof reference !== "string" && getFunctionName(reference as never) === "workflows:resourceOfRun" ? (readingFunctions.resourceOfRun as any)._handler({ db: ctx.db, runQuery: run }, args) : run(reference as string, args),
  }
  const callResource = (args: Record<string, unknown>): Promise<any> => {
    ctx.db = db
    return (readingFunctions.callResource as any)._handler(ctx, { workflow: "reading", step: "work", run: "live", resource: "source", module: "repositories", function: "get", ...args })
  }

  test("runs the connector's function on the bound connection, as the workflow, with the step's own arguments", async () => {
    await (readingFunctions.bindResource as any)._handler({ db, runQuery: run, runMutation: run }, { workflow: "reading", resource: "source", connection: github, instance: "jive-sh/docs" })
    expect(await callResource({ args: { id: "jive-sh/docs" } })).toEqual({ status: "found", resource: { id: "jive-sh/docs" } })
    expect(resourceCalls).toEqual([{ function: "github.repositories.get", args: { id: "jive-sh/docs", connection: "1", caller: { holder: "workflow:reading", organization: ORGANIZATION } } }])
  })

  test("a mixed-case Git binding reads the same repository before and after its next bind", async () => {
    const key = { workflow: "reading", resource: "source", connection: github }
    await db.insert("resourceBindings", { ...key, ...repository, instance: "Jive-SH/Docs" })
    const stored = () => db.rows.get("resourceBindings")?.[0]?.instance
    for (const args of [{}, { id: "Jive-SH/Docs" }, { id: "jive-sh/DOCS" }]) {
      expect(await callResource({ args })).toEqual({ status: "found", resource: { id: "jive-sh/docs" } })
    }
    expect(stored()).toBe("Jive-SH/Docs")
    expect(await callResource({ args: { id: "Jive-SH/Other" } })).toMatchObject({ status: "refused" })
    expect(resourceCalls).toHaveLength(3)
    await (readingFunctions.bindResource as any)._handler({ db, runQuery: run, runMutation: run },
      { ...key, instance: "JIVE-SH/Docs" })
    expect(stored()).toBe("jive-sh/docs")
    expect(grantsWritten.at(-1)?.args.grants).toEqual([{ resourceType: "repository", instance: "jive-sh/docs", permission: "read" }])
    expect(await callResource({ args: { id: "Jive-SH/Docs" } })).toMatchObject({ status: "found", resource: { id: "jive-sh/docs" } })
  })

  test("the holder cannot spend a sibling grant through a permitted local name or an ended run", async () => {
    for (const [resource, instance] of [["source", "jive-sh/docs"], ["sibling", "jive-sh/server"]]) {
      await (readingFunctions.bindResource as any)._handler({ db, runQuery: run, runMutation: run },
        { workflow: "reading", resource, connection: github, instance })
    }
    for (const request of [
      { args: { id: "jive-sh/server" } }, { resource: "sibling" }, { module: "organizations" },
      { function: "remove", args: { id: "jive-sh/docs" } }, { function: "list", args: { parent: {} } },
      { function: "createBound" }, { run: "ended" }, { run: undefined },
    ]) expect(await callResource(request)).toMatchObject({ status: "refused" })
    expect(resourceCalls).toEqual([])
    expect(await callResource({})).toMatchObject({ status: "found", resource: { id: "jive-sh/docs" } })
  })

  test("is refused for a resource its step doesn't list, a resource left unbound, and the machines it runs on, and reaches no connector", async () => {
    await (readingFunctions.bindResource as any)._handler({ db, runQuery: run, runMutation: run }, { workflow: "reading", resource: "board", connection: jira, instance: "JIVE" })
    expect(await callResource({ resource: "board" })).toEqual({ status: "refused", reason: "step work of reading does not list the resource board in its access" })
    expect(await callResource({})).toEqual({ status: "refused", reason: "resource source of reading is unbound: the organization bound it to nothing" })
    expect(await callResource({ step: "other" })).toEqual({ status: "refused", reason: "reading has no step other on this organization's server" })
    expect(resourceCalls).toEqual([])
  })

  test.each([
    { name: "a connection's own function", call: { module: "connection", function: "allow" }, reason: "connection.allow is not a resource function a caller may call" },
    { name: "the sign-in's", call: { module: "deviceSignIn", function: "start" }, reason: "deviceSignIn.start is not a resource function a caller may call" },
    { name: "a resource's setup function", call: { function: "setup" }, reason: "setup runs only through organization deploy setup." },
    { name: "arguments naming the caller", call: { args: { caller: { holder: "account:owner" } } }, reason: "a call's arguments are an object, and never name the connection or the caller: this server does" },
    { name: "arguments naming the connection", call: { args: { connection: "2" } }, reason: "a call's arguments are an object, and never name the connection or the caller: this server does" },
  ])("is refused for $name, and reaches no connector", async ({ call, reason }) => {
    await (readingFunctions.bindResource as any)._handler({ db, runQuery: run, runMutation: run }, { workflow: "reading", resource: "source", connection: github, instance: "jive-sh/docs" })
    expect(await callResource(call)).toEqual({ status: "refused", reason })
    expect(resourceCalls).toEqual([])
  })
})

test("connector operations use only the current step's named binding and preserve child keys", async () => {
  const resources = {
    classifier: { provider: "classifier", type: "classifier", permissions: ["classify"] },
    skills: { provider: "skill-files", type: "library", permissions: ["read"] },
    inputs: { provider: "object-store", type: "bucket", permissions: ["read"] },
  }
  const reading = oneStep({ name: "reading", resources: {
    ...resources, sibling: resources.inputs, editor: { ...resources.skills, permissions: ["write"] },
  }, uses: Object.keys(resources) })
  connectors.services = { types: Object.values(resources), held: { [ORGANIZATION]: ["installed"] } }
  const functions = workflowFunctions({
    workflowNames: ["reading"], workflows: [reading], components: { reading: componentOf("reading"), services: componentOf("services") },
    connectors: { organization: ORGANIZATION, installed: [{ ...PLAIN, mount: "services",
      identity: { system: "services", name: "Services", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } } }] },
  })
  const instances = {
    classifier: "Model-A", skills: "Shared", inputs: "account/default/inputs",
    sibling: "account/default/private", editor: "Shared",
  }
  for (const [resource, instance] of Object.entries(instances)) {
    await (functions.bindResource as any)._handler({ db, runQuery: run, runMutation: run }, {
      workflow: "reading", resource, connection: "services:installed", instance,
    })
  }
  const ctx = {
    runQuery: (_: unknown, args: unknown) => (functions.resourceOfRun as any)._handler({ db, runQuery: run }, args),
    runAction: run,
  }
  const request = (resource: string, module: string, operation: string, args: Record<string, unknown>) =>
    (functions.callResource as any)._handler(ctx, { workflow: "reading", step: "work", run: "live", resource, module, function: operation, args })
  const classify = { state: { text: "turn" }, questions: { useful: { type: "yesNo", instructions: "Is this useful?" } } }
  await request("classifier", "classifiers", "classify", classify)
  await request("skills", "libraries", "readFile", { path: "guide/SKILL.md" })
  await request("inputs", "buckets", "getObject", { key: "msvc6/cl.exe" })
  await request("inputs", "buckets", "listObjects", { prefix: "msvc6/", cursor: "page" })
  await request("skills", "libraries", "listSkills", {})
  await request("skills", "libraries", "listFiles", { cursor: "next" })
  const common = { connection: "installed", caller: { organization: ORGANIZATION, holder: "workflow:reading" } }
  expect(resourceCalls).toEqual([
    { function: "services.classifiers.classify", args: { ...common, id: instances.classifier, ...classify } },
    { function: "services.libraries.readFile", args: { ...common, id: instances.skills, path: "guide/SKILL.md" } },
    { function: "services.buckets.getObject", args: { ...common, id: instances.inputs, key: "msvc6/cl.exe" } },
    { function: "services.buckets.listObjects", args: { ...common, id: instances.inputs, prefix: "msvc6/", cursor: "page" } },
    { function: "services.libraries.listSkills", args: { ...common, id: instances.skills } },
    { function: "services.libraries.listFiles", args: { ...common, id: instances.skills, cursor: "next" } },
  ])
  for (const attempt of [
    request("inputs", "buckets", "getObject", { id: instances.sibling, key: "key" }),
    request("inputs", "buckets", "getObject", { id: instances.inputs, key: "key" }),
    request("inputs", "buckets", "getObject", { connection: "sibling", key: "key" }),
    request("classifier", "libraries", "readFile", { path: "guide/SKILL.md" }),
    request("classifier", "classifiers", "classify", { ...classify, id: "another-model" }),
    request("skills", "libraries", "readFile", { id: "private", path: "guide/SKILL.md" }),
    request("skills", "libraries", "writeFile", { path: "guide/SKILL.md", text: "no", ifHash: null }),
    request("sibling", "buckets", "getObject", { key: "key" }),
  ]) expect(await attempt).toMatchObject({ status: "refused" })
  expect(resourceCalls).toHaveLength(6)
})

describe("the organization's spending limit", () => {
  const thinking = legacyAgent(Workflow.make({
    name: "thinking", task: TaskSchema.make({ fields: Schema.Struct({}) }), endStates: ["done"], budgets: { agents: 1, cpu: 1 },
    events: { arrive: { kind: "task" }, tick: { kind: "timer", everyMs: 60_000 } },
    steps: (step) => ({ work: step.code({ endStates: ["done"], run: done }) }),
    lines: [
      { from: { event: "arrive" }, to: { step: "work" } },
      { from: { event: "tick" }, to: { step: "work" } },
      { from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  }))
  const withAgents = functionsOf([plain, thinking], { ...components, thinking: componentOf("thinking") })
  const callWith = (name: keyof typeof withAgents, args: unknown = {}): Promise<any> => (withAgents[name] as any)._handler({ db, runQuery: run, runMutation: run }, args)
  const takeFrom = (...workflows: ReadonlyArray<string>) => callWith("take", { worker: "w", leaseMs: 1, steps: workflows.map((workflow) => ({ workflow, step: "work" })) })
  const record = (read: unknown) => callWith("recordSpendingReading", { read })
  const setLimit = async (limit: number) => db.insert("spendingLimit", { limit: { limit, setAt: 1 } })
  const takenFrom = () => calls.filter((made) => made.function.endsWith(".worker.take")).map((made) => made.function)

  test("gives out agent steps while nothing is spent past the limit", async () => {
    await setLimit(95)
    await record({ kind: "read", reading: { used: 94, readAt: 10 } })
    expect(await takeFrom("plain", "thinking")).toMatchObject({ workflow: "thinking" })
  })

  test("holds back every agent step at the limit, and still gives out code steps", async () => {
    await setLimit(95)
    await record({ kind: "read", reading: { used: 95, readAt: 10 } })
    expect(await takeFrom("thinking")).toBeNull()
    expect(await takeFrom("plain", "thinking")).toMatchObject({ workflow: "plain" })
    expect(takenFrom()).toEqual(["plain.worker.take"])
  })

  test("at the spending limit a timer cannot create a turn that starts with an agent step", async () => {
    await setLimit(95)
    await record({ kind: "read", reading: { used: 95, readAt: 10 } })
    const tick = { workflow: "thinking", event: "tick", generation: 7 }
    await callWith("timerTurnDue", tick)
    expect(calls).toEqual([
      { function: "thinking.events.refuseTimerTurn", args: { ...tick, reason: "the organization's spending limit holds agent steps" } },
    ])
  })

  test("a read that fails after a reading at the limit keeps the hold; a good reading below it lifts it", async () => {
    await setLimit(95)
    await record({ kind: "read", reading: { used: 96, readAt: 10 } })
    await record({ kind: "failed", failure: { error: "the usage endpoint answered 500", at: 20 } })
    expect(await callWith("spendingLimit")).toEqual({
      limit: { limit: 95, setAt: 1 },
      reading: { used: 96, readAt: 10 },
      failedSince: { error: "the usage endpoint answered 500", at: 20 },
      holds: true,
    })
    expect(await takeFrom("thinking")).toBeNull()
    await record({ kind: "read", reading: { used: 3, readAt: 30, resetsAt: 40 } })
    expect(await callWith("spendingLimit")).toMatchObject({ reading: { used: 3, readAt: 30, resetsAt: 40 }, failedSince: null, holds: false })
    expect(await takeFrom("thinking")).toMatchObject({ workflow: "thinking" })
  })

  test("a reading older than the stored one changes nothing", async () => {
    await record({ kind: "read", reading: { used: 50, readAt: 30 } })
    await record({ kind: "read", reading: { used: 99, readAt: 20 } })
    await record({ kind: "failed", failure: { error: "late", at: 25 } })
    expect(await callWith("spendingLimit")).toMatchObject({ reading: { used: 50, readAt: 30 }, failedSince: null })
  })

  test("holds nothing with no limit set or no reading yet", async () => {
    await record({ kind: "read", reading: { used: 1000, readAt: 10 } })
    expect(await takeFrom("thinking")).toMatchObject({ workflow: "thinking" })
  })
})

describe("model account priority for an agent step", () => {
  const generate = { provider: "agentic", type: "generative-inference", permissions: ["generate"] }
  const classify = { provider: "classifier", type: "classifier", permissions: ["classify"] }
  const agentWorkflow = (name: string) => legacyAgent(Workflow.make({
    name, task, endStates: ["done"], budgets: { agents: 3, cpu: 0 },
    // Neither declaration order nor a classification grant decides the generative fallback order.
    resources: { backup: generate, classifier: classify, primary: generate },
    events: { arrive: { kind: "task" } },
    steps: (step) => ({
      work: step.code({
        endStates: ["done"],
        access: { services: [AgentRunner.AgentRunner], resources: ["primary", "classifier", "backup"] },
        run: done,
      }),
    }),
    lines: [
      { from: { event: "arrive" }, to: { step: "work" } },
      { from: { step: "work", endState: "done" }, to: { end: "done" } },
    ],
  }))
  const workflow = agentWorkflow("thinking")
  const other = agentWorkflow("other")
  const installed = ["generator", "jev"].map((mount) => ({ ...PLAIN, mount, identity: { system: mount, name: mount, reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } } }))
  const functions = workflowFunctions({
    workflowNames: ["thinking", "other", "plain"],
    workflows: [workflow, other, plain],
    components: { ...components, thinking: componentOf("thinking"), other: componentOf("other"), generator: componentOf("generator"), jev: componentOf("jev") },
    connectors: { organization: ORGANIZATION, installed },
  })
  let capacity: Map<string, boolean>
  let running: Set<string>
  let nextRun: number
  const componentCall = async (reference: string, args: any) => {
    if (reference === "generator.inference.capacity") {
      resourceCalls.push({ function: reference, args })
      return { available: capacity.get(args.id) === true }
    }
    if (reference.startsWith("jev.") && !reference.startsWith("jev.connection.")) throw new Error("a classifier was asked to generate")
    if (reference === "thinking.workflows.counts") return {
      lines: workflow.graph.lines.map((line) => ({ line: line.id, tasks: "event" in line.from ? 1 : 0 })),
      steps: [{ step: "work", tasks: running.size }],
    }
    if (reference === "thinking.worker.runOf") return { step: "work", status: running.has(args.run) ? "running" : "completed" }
    if (reference === "thinking.worker.complete") running.delete(args.run)
    if (reference === "thinking.worker.take" || reference === "other.worker.take") {
      const id = `run-${++nextRun}`
      running.add(id)
      calls.push({ function: reference, args })
      return { run: id, workflow: args.steps[0].workflow, step: "work", task: { id: `task-${nextRun}`, fields: { name: "x" }, files: [], notes: [] } }
    }
    return run(reference, args)
  }
  const callFor = (name: keyof typeof functions, args: unknown = {}) =>
    (functions[name] as any)._handler({ db, runQuery: componentCall, runMutation: componentCall }, args)
  const takeAgent = (workflow = "thinking") => callFor("take", { modelPriority: true, worker: "worker", steps: [{ workflow, step: "work" }], leaseMs: 60_000 })

  beforeEach(async () => {
    capacity = new Map([["installed-primary", true], ["installed-backup", true]])
    running = new Set()
    nextRun = 0
    connectors.generator = { types: [generate], held: { [ORGANIZATION]: ["first", "second"] } }
    connectors.jev = { types: [classify], held: { [ORGANIZATION]: ["classify"] } }
    await bindModels("thinking")
  })

  const bindModels = async (workflow: string) => {
    for (const [resource, connection, instance] of [
      ["primary", "generator:first", "installed-primary"],
      ["backup", "generator:second", "installed-backup"],
      ["classifier", "jev:classify", "installed-classifier"],
    ]) {
      await callFor("bindResource", { workflow, resource, connection, instance })
    }
  }

  test("prefers the first available account and probes it under the workflow's grant", async () => {
    expect(await takeAgent()).toMatchObject({ modelResource: "primary", resources: {
      primary: { connection: "generator:first", instance: "installed-primary" },
    } })
    expect(resourceCalls[0]).toEqual({
      function: "generator.inference.capacity",
      args: { connection: "first", caller: { organization: ORGANIZATION, holder: "workflow:thinking" }, id: "installed-primary" },
    })
  })

  test("uses the backup when the primary is exhausted and resumes the blocked step when capacity returns", async () => {
    capacity.set("installed-primary", false)
    expect(await takeAgent()).toMatchObject({ modelResource: "backup" })
    capacity.set("installed-backup", false)
    expect(await takeAgent()).toBeNull()
    expect(nextRun).toBe(1)
    expect((await callFor("counts", { workflow: "thinking" })).steps).toEqual([
      { step: "work", tasks: 1, modelPriority: ["installed-primary", "installed-backup"], blockedReason: "Waiting for model account capacity" },
    ])
    capacity.set("installed-primary", true)
    expect((await callFor("counts", { workflow: "thinking" })).steps).toEqual([{ step: "work", tasks: 1, modelPriority: ["installed-primary", "installed-backup"] }])
    expect(await takeAgent()).toMatchObject({ modelResource: "primary" })
    expect(nextRun).toBe(2)
  })

  test("busy accounts hold new work until a running claim finishes, even when both report capacity", async () => {
    const first = await takeAgent()
    const second = await takeAgent()
    expect([first?.modelResource, second?.modelResource]).toEqual(["primary", "backup"])
    expect(await takeAgent()).toBeNull()
    expect([...running]).toEqual([first.run, second.run])
    await callFor("complete", { workflow: "thinking", run: second.run, endState: "done" })
    expect(await takeAgent()).toMatchObject({ modelResource: "backup" })
    expect(running.has(first.run)).toBe(true)
  })

  test("another workflow bound to the same installed accounts shares their running claims", async () => {
    await bindModels("other")
    expect(await takeAgent()).toMatchObject({ workflow: "thinking", modelResource: "primary" })
    expect(await takeAgent("other")).toMatchObject({ workflow: "other", modelResource: "backup" })
  })

  test("the inference connector receives the selected installed instance from the run's claim", async () => {
    const taken = await takeAgent()
    const actionContext = {
      runQuery: (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
        expect(getFunctionName(reference)).toBe("workflows:resourceOfRun")
        return callFor("resourceOfRun", args)
      },
      runAction: componentCall,
    }
    expect(await (functions.callResource as any)._handler(actionContext, {
      workflow: "thinking", step: "work", run: taken.run, resource: "classifier",
      module: "inference", function: "generate", args: { prompt: "hello" },
    })).toMatchObject({ status: "refused" })
    await (functions.callResource as any)._handler(actionContext, {
      workflow: "thinking", step: "work", run: taken.run, resource: "primary",
      module: "inference", function: "generate", args: { id: "installed-backup", prompt: "hello" },
    })
    expect(resourceCalls.at(-1)).toEqual({
      function: "generator.inference.generate",
      args: { id: "installed-primary", prompt: "hello", connection: "first", caller: { organization: ORGANIZATION, holder: "workflow:thinking" } },
    })
  })

  test("generation needs an admitted agent run even for a code step with a connector binding", async () => {
    const code = oneStep({ name: "thinking", resources: { primary: generate }, uses: ["primary"] })
    const cpu = workflowFunctions({ workflowNames: ["thinking"], workflows: [code], components: { thinking: componentOf("thinking"), generator: componentOf("generator") },
      connectors: { organization: ORGANIZATION, installed } })
    const args = { workflow: "thinking", step: "work", resource: "primary", generation: true }
    const ctx = { db, runQuery: componentCall }
    expect(await (cpu.resourceOfRun as any)._handler(ctx, args)).toMatchObject({ status: "refused" })
    expect(await (cpu.resourceOfRun as any)._handler(ctx, { ...args, run: "unclaimed" })).toMatchObject({ status: "refused" })
  })

  test("a running step keeps its chosen account through a spending hold and checks the binding on use", async () => {
    const first = await takeAgent()
    const resolve = (resource: string) => callFor("resourceOfRun", { workflow: "thinking", step: "work", resource, run: first.run })
    await db.insert("spendingLimit", { limit: { limit: 95, setAt: 1 }, reading: { used: 96, readAt: 2 } })
    expect(await resolve("primary")).toMatchObject({ status: "bound", bound: { connection: "generator:first", instance: "installed-primary" } })
    expect(await resolve("backup")).toMatchObject({ status: "refused" })
    await callFor("bindResource", { workflow: "thinking", resource: "primary", connection: "generator:second", instance: "installed-backup" })
    expect(await resolve("primary")).toMatchObject({ status: "refused" })
  })

  test("a claim whose run has expired stops holding its account on the next take", async () => {
    const first = await takeAgent()
    expect(first?.modelResource).toBe("primary")
    // The workflow component's lease check ends the run without an organization-level complete or fail call.
    running.delete(first.run)
    expect(await takeAgent()).toMatchObject({ modelResource: "primary" })
  })

  test("a worker unable to honor the selected account leaves the task queued", async () => {
    expect(await callFor("take", { worker: "legacy", steps: [{ workflow: "thinking", step: "work" }], leaseMs: 60_000 })).toBeNull()
    expect(nextRun).toBe(0)
  })

  test("withholds the step when its primary binding disappears even if the backup still exists", async () => {
    holds("generator", "second")
    expect(await takeAgent()).toBeNull()
    expect(calls.filter(({ function: name }) => name.endsWith(".worker.take"))).toEqual([])
  })

  test("an organization at its spending limit keeps both accounts from starting an agent step", async () => {
    await db.insert("spendingLimit", { limit: { limit: 95, setAt: 1 }, reading: { used: 95, readAt: 2 } })
    expect(await takeAgent()).toBeNull()
    expect(calls.filter(({ function: name }) => name.endsWith(".worker.take"))).toEqual([])
    expect(resourceCalls).toEqual([])
  })
})

test("registerOne forwards the installed review settings only to the selected component", async () => {
  const settings = { step: "work", revision: "again", approval: "accepted", rejection: "declined", failure: "failed" }
  const selected = functionsOf([{ ...review, review: settings }, plain])
  const hooks = { startSubWorkflowTasks: "start", subWorkflowTaskEnded: "end" }
  for (const workflow of ["review", "plain"]) {
    await (selected.registerOne as any)._handler({ db, runQuery: run, runMutation: run }, { workflow, hooks })
  }
  expect(calls.filter(call => call.function.endsWith(".workflows.register"))).toEqual([
    { function: "review.workflows.register", args: { graph: review.graph, hooks, paused: false, review: settings } },
    { function: "plain.workflows.register", args: { graph: plain.graph, hooks, paused: false } },
  ])
})
