import { fileURLToPath } from "node:url"
import { workerFunctions, workerTables, type WorkflowReferences } from "../app/worker-access"
import { newWorkerSigningKey } from "../app/worker-access/organization-tokens"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { expect, test } from "bun:test"
import { AgentRunner, computeLauncherTables, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Effect, Exit, Schema } from "effect"
import { computeLauncherFunctions } from "../app/compute/integration"
import { liveLaunch, machineLaunchUses } from "../app/compute/launcher-tables"
import { workflowFunctions } from "../app/workflows/functions"
import { spendingLimitTables } from "../app/workflows/spending-limit"
import { workflowAdmissionTables } from "../app/workflows/admission"
import { resourceTables } from "../app/workflows/resources"
import { decodeOrganizationManifest } from "../src/deploy/manifest"
import { resolveBindings } from "../src/deploy/named-resources"

const platformComponent = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(platformComponent)]
  .filter((path) => !path.endsWith(".test.ts")).map((path) => ["./component/" + path, () => import(platformComponent + path)]))
const platformSchema = (await import(platformComponent + "schema.ts")).default
const organization = "org"
const mount = "computeDigitalOcean"
const connection = mount + ":owned"
const target = { name: "inputs", provider: "compute", type: "filesystem" }
const share = { ...target, connection, instance: "jive-compute-test/data", create: { sizeGib: 100, region: "nyc3" } }
const project = { workflow: "build", resource: "data" }
const direct = { workflow: "build", resource: "machines", connection, instance: "jive-compute-test" }
const decode = (namedResources: unknown[], resources: unknown[]) => decodeOrganizationManifest(JSON.stringify({
  jive: { organization: { name: organization, namedResources, resources } },
}))

test("deployment resolves exact names and keeps direct bindings", async () => {
  const manifest = await Effect.runPromise(decode([share], [direct, { ...project, ...target }]))
  expect(resolveBindings(manifest.jive.organization)).toEqual([direct, {
    ...project, provider: "compute", type: "filesystem", connection, instance: share.instance,
  }])
  for (const change of [
    { provider: "foreign" }, { type: "worker" }, { name: "absent" }, { connection, instance: "*" }, { grants: ["administer"] },
  ]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode([share], [{ ...target, ...project, ...change }])))).toBe(true)
  }
  for (const entries of [[share, share], [{ ...share, instance: "*" }], [{ ...share, create: { ...share.create, path: "/x" } }],
    [{ ...share, type: "worker", instance: "jive-compute-test" }], [{ ...share, organization: "elsewhere" }]]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode(entries, [])))).toBe(true)
  }
})

const workflow = Workflow.make({
  name: "build", budgets: { agents: 1, cpu: 1 }, task: TaskSchema.make({ fields: Schema.Struct({ item: Schema.String }) }),
  endStates: ["done"], events: { arrive: { kind: "task" }, previous: { kind: "request" } },
  resources: { machines: { provider: "compute", type: "worker" }, data: { provider: "compute", type: "filesystem", permissions: ["mount"] } },
  steps: (step) => ({
    prior: step.code({ access: { resources: ["machines"] }, endStates: ["done"], run: function* () { return { endState: "done" as const } } }),
    compile: step.code({
      endStates: ["done"], access: { resources: ["machines", "data"] },
      machine: { module: "build/workflows", most: 1, image: "fixture", command: ["test"], cpus: 1, memoryGib: 1, network: { kind: "none" }, timeoutSeconds: 600,
        filesystems: [{ filesystem: "data", path: "/data", readOnly: true }] },
      run: function* () { return { endState: "done" as const } },
    }),
  }),
  lines: [
    { from: { event: "previous" }, to: { step: "prior" } },
    { from: { step: "prior", endState: "done" }, to: { end: "done" } },
    { from: { event: "arrive" }, to: { step: "compile" } }, { from: { step: "compile", endState: "done" }, to: { end: "done" } }],
})
const components: Record<string, object> = componentsGeneric()
const installation = {
  organization, mount, workerScopedPool: "jive-compute-test", module: "computeLauncher", workerModule: "workers", components,
  connectors: { organization, installed: [{ mount, identity: { system: "digitalocean", name: "DigitalOcean", connect: null } }] },
  workflows: [workflow],
}

function fixture(connectorMount = mount, withModel = false) {
  const definition = { ...workflow, graph: structuredClone(workflow.graph) }
  const capacity = { available: true }
  const model = { provider: "agentic", type: "generative-inference", permissions: ["generate"] }
  if (withModel) {
    definition.graph = {
      ...definition.graph, resources: { ...definition.graph.resources, model },
      steps: definition.graph.steps.map((step) => !step.machine ? step : {
        ...step, kind: "agent" as const, access: { services: [AgentRunner.AgentRunner.key], resources: ["machines", "data", "model"] },
      }),
    }
  }
  const input = {
    ...installation, workflows: [definition], mount: connectorMount,
    connectors: { organization, installed: installation.connectors.installed.map((one) => ({ ...one, mount: connectorMount })) },
  }
  if (withModel) input.connectors.installed.push({ mount: "generator", identity: { system: "generator", name: "Generator", connect: null } })
  const launcher = computeLauncherFunctions(input)
  const workflows = workflowFunctions({ ...input, workflowNames: ["build"] })
  const workers = workerFunctions({ organization, module: "workers", workerScopedPool: input.workerScopedPool,
    workflows: new Proxy({} as WorkflowReferences, { get: (_, name) => makeFunctionReference<"mutation">("workflows:" + String(name)) }) })
  const app = convexTest(defineSchema({ ...computeLauncherTables, ...resourceTables, ...workerTables, ...spendingLimitTables, ...workflowAdmissionTables }), {
    "./convex/workers.ts": async () => workers,
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/computeLauncher.ts": async () => launcher,
    "./convex/workflows.ts": async () => workflows,
  })
  const account = { connection: "owned", account: { id: "account", name: "Team" }, expiresAt: null as number | null,
    resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })) }
  app.registerComponent("build", platformSchema, modules)
  if (withModel) app.registerComponent("generator", defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [model] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: (_, args) =>
        args.organization === organization ? [{ connection: "team" }] : [] }),
      allow: mutationGeneric({ args: { organization: v.string(), holder: v.string(), connection: v.string(), grants: v.any() }, handler: () => null }),
    }),
    "./connector/inference.ts": async () => ({
      capacity: queryGeneric({ args: { connection: v.string(), caller: v.any(), id: v.string() }, handler: (_, args) => ({
        available: capacity.available && args.id === "primary" && args.connection === "team" &&
          args.caller.organization === organization && args.caller.holder === "workflow:build",
      }) }),
    }),
  })
  const migration = { owner: organization, conflict: false, count: 0, owners: [] as string[] }
  const calls: string[] = []
  const grants: Array<{ connection: string; organization: string; holder: string; grants: Array<{ resourceType: string; instance: string; permission: string }> }> = []
  const accounts = [account]
  const permissions = { worker: ["run"], filesystem: ["mount", "administer"] }
  const cleanup = { enforce: false, refuseRemoval: false }
  const requireGrant = (args: { connection: string; caller: { holder: string; organization: string }; id: string }) => {
    if (!cleanup.enforce) return
    const current = grants.findLast((one) => one.connection === args.connection && one.holder === args.caller.holder)
    if (args.caller.organization !== organization || !current?.grants.some((one) =>
      one.resourceType === "worker" && one.permission === "run" && one.instance === args.id)) throw new Error("Missing exact cleanup grant")
  }
  const lookup = { connection: v.string(), caller: v.any(), id: v.string() }
  const resource = { id: "jive-compute-test/data", region: "nyc3", sizeGib: 100, state: "ready" }
  app.registerComponent(connectorMount, defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => ["worker", "filesystem"].map((type) => ({ provider: "compute", type, permissions: type === "worker" ? permissions.worker : permissions.filesystem })) }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: (_, args) => args.organization === organization ? accounts : [] }),
      exportSealed: queryGeneric({
        args: { connection: v.string(), organization: v.string() },
        handler: () => ({ system: "digitalocean", organization: migration.owner, uses: [{ organization }], sealed: "fixture-secret" }),
      }),
      migrateFilesystems: mutationGeneric({
        args: { connection: v.string(), organization: v.string() },
        handler: (_, args) => {
          if (migration.conflict || args.connection !== "owned" || args.organization !== migration.owner) throw new Error("mixed grants")
          migration.owners.push(args.organization)
          return migration.count++ ? { grants: 0, resources: 0 } : { grants: 1, resources: 1 }
        },
      }),
      allow: mutationGeneric({ args: { organization: v.string(), holder: v.string(), connection: v.string(), grants: v.any() },
        handler: (_, args) => { grants.push(args) } }),
    }),
    "./connector/workers.ts": async () => ({
      create: actionGeneric({ args: { caller: v.any(), connection: v.string(), spec: v.any() }, handler: (_, args) => {
        calls.push("create:" + args.connection + ":" + args.caller.holder)
        return { status: "ready" }
      } }),
      get: actionGeneric({ args: lookup, handler: (_, args) => {
        requireGrant(args)
        calls.push("get:" + args.id)
        return { status: "found", resource: { state: args.id.endsWith("/legacy") ? "running" : "succeeded", exitCode: 0 } }
      } }),
      remove: actionGeneric({ args: lookup, handler: (_, args) => {
        requireGrant(args)
        calls.push("remove:" + args.id)
        return cleanup.refuseRemoval ? { status: "refused", reason: "retry" } : { status: "removed" }
      } }),
    }),
    "./connector/filesystems.ts": async () => ({
      get: actionGeneric({ args: lookup, handler: (_, args) => {
        calls.push("read:" + args.id)
        return calls.includes("provision:repository:42") ? { status: "found", resource } : { status: "missing" }
      } }),
      create: actionGeneric({ args: { caller: v.any(), connection: v.string(), spec: v.any() }, handler: (_, args) => {
        expect(args.spec).toEqual({ pool: "jive-compute-test", name: "data", ...share.create })
        calls.push("provision:" + args.caller.holder)
        return { status: "ready", resource }
      } }),
    }),
  })
  const prepare = (activate = false) => app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization, activate })
  return { app, account, accounts, calls, grants, migration, prepare, cleanup, definition, permissions, capacity }
}

test("a wrong organization, disabled type, expired connection or wildcard cannot bind a pool", async () => {
  expect(() => computeLauncherFunctions({ ...installation, organization: "foreign" })).toThrow()
  const { app, account, grants, prepare, permissions } = fixture()
  await prepare()
  const bind = makeFunctionReference<"mutation">("workflows:bindResource")
  for (const change of [{ connection: mount + ":foreign" }, { instance: "*" }, { instance: "foreign" }, { provider: "compute", type: "filesystem" }]) {
    await expect(app.mutation(bind, { ...direct, ...change })).rejects.toThrow()
  }
  permissions.worker = []
  await expect(app.mutation(bind, direct)).rejects.toThrow()
  permissions.worker = ["run"]
  permissions.filesystem = ["administer"]
  await expect(app.mutation(bind, { ...project, connection, instance: share.instance })).rejects.toThrow()
  account.expiresAt = 1
  await expect(app.mutation(bind, direct)).rejects.toThrow()
  account.expiresAt = null
  account.resources.shift()
  await expect(app.mutation(bind, direct)).rejects.toThrow()
  expect(grants).toEqual([])
})

test("a mounted share cannot act as the workflow's compute worker or read another share", async () => {
  const { app, calls, prepare } = fixture()
  await prepare()
  const bind = makeFunctionReference<"mutation">("workflows:bindResource")
  await app.mutation(bind, direct)
  await app.mutation(bind, { ...project, connection, instance: share.instance, provider: "compute", type: "filesystem" })
  const call = makeFunctionReference<"action">("workflows:callResource")
  for (const operation of [{ module: "workers", function: "create", args: { spec: {} } }, { module: "filesystems", function: "get", args: { id: "jive-compute-test/other" } }]) {
    expect(await app.action(call, { ...project, step: "compile", ...operation })).toMatchObject({ status: "refused" })
  }
  expect(calls).toEqual([])
})

test("the internal check calls create, get and remove through the installed connector with exact grants", async () => {
  const { app, calls, grants, prepare } = fixture()
  await prepare()
  await prepare(true)
  const check = makeFunctionReference<"action">("computeLauncher:check")
  expect(await app.action(check, { pool: "jive-compute-test", connection: "foreign" })).toMatchObject({ status: "refused" })
  expect(await app.action(check, { pool: "foreign" })).toMatchObject({ status: "refused" })
  const { worker } = await app.action(check, { pool: "jive-compute-test" })
  await app.finishAllScheduledFunctions(() => {})
  expect(grants).toEqual([{ connection: "owned", organization, holder: "organization:compute-check", grants: [
    { resourceType: "worker", instance: "jive-compute-test", permission: "run" }, { resourceType: "worker", instance: worker, permission: "run" },
  ] }])
  await app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: null })
  await app.finishAllScheduledFunctions(() => {})
  expect(calls).toEqual(["create:owned:organization:compute-check", "get:" + worker, "remove:" + worker])
  expect(await app.query(makeFunctionReference<"query">("computeLauncher:launched"), { worker })).toMatchObject({ state: "ended" })
})

test("legacy rows retain their scope, expiry and history without a second launch table", async () => {
  const { app } = fixture()
  const worker = "jive-compute-test/legacy"
  const device = "compute:" + worker
  await app.run(async (ctx) => {
    const id = await ctx.db.insert("computeLaunches", {
      worker, connection: "owned", holder: "workflow:build", workflow: "build", resource: "machines",
      state: "running", startedAt: Date.now(), deadline: Date.now() + 60_000,
    })
    expect(await liveLaunch(ctx.db, device, ["build"])).not.toBeNull()
    expect(await liveLaunch(ctx.db, device, ["other"])).toBeNull()
    expect(await liveLaunch(ctx.db, device, ["build", "other"])).toBeNull()
    await ctx.db.patch(id, { deadline: Date.now() - 1 })
    expect(await liveLaunch(ctx.db, device, ["build"])).toBeNull()
    await ctx.db.patch(id, { state: "ended", deadline: Date.now() + 60_000, result: "failed", endedAt: 123, exitCode: 1 })
    expect(await liveLaunch(ctx.db, device, ["build"])).toBeNull()
    expect(await machineLaunchUses.latest(ctx, { workflow: "build", resource: "machines" })).toMatchObject({ by: "machine", name: worker, at: 123 })
  })
})

test("deployment creates only a missing filesystem under the source repository grant and preserves an existing instance", async () => {
  const { app, calls, grants, prepare } = fixture("otherCompute")
  await prepare()
  const env = { ORGANIZATION_SOURCE_REPOSITORY: "org/repo", ORGANIZATION_SOURCE_REPOSITORY_ID: "42", ORGANIZATION_GITHUB_OWNER_ID: "9" }
  const previous = { ...process.env }
  Object.assign(process.env, env)
  try {
    const action = makeFunctionReference<"action">("workflows:provisionResource")
    const args = { organization, repository: "42", connection: "otherCompute:owned", instance: share.instance, ...share.create }
    await expect(app.action(action, { ...args, repository: "7" })).rejects.toThrow()
    await expect(app.action(action, { ...args, connection: mount + ":foreign" })).rejects.toThrow()
    expect(calls).toEqual([])
    await app.action(action, args)
    await app.action(action, args)
    await expect(app.action(action, { ...args, region: "elsewhere" })).rejects.toThrow()
    expect(calls).toEqual(["read:jive-compute-test/data", "provision:repository:42", "read:jive-compute-test/data", "read:jive-compute-test/data"])
    expect(grants).toEqual([])
  } finally {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

test("migration uses the stored account owner, preserves IDs, and keeps starts gated until registration succeeds", async () => {
  const { app, calls, grants, prepare, migration } = fixture()
  const check = () => app.action(makeFunctionReference<"action">("computeLauncher:check"), { pool: "jive-compute-test" })
  const id = await app.run((ctx) => ctx.db.insert("resourceBindings", { ...project, provider: "compute", type: "volume", connection, instance: share.instance }))
  for (const request of [{ connection, instance: "other/data" }, { connection: "otherCompute:owned", instance: share.instance }]) {
    await expect(app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization, provision: [request] })).rejects.toThrow()
  }
  migration.owner = "account:admin"
  migration.conflict = true
  await expect(prepare()).rejects.toThrow()
  await expect(check()).rejects.toThrow()
  expect((await app.run((ctx) => ctx.db.get(id)))?.type).toBe("volume")
  migration.conflict = false
  expect(await prepare()).toEqual({ grants: 1, resources: 1 })
  expect(await prepare()).toEqual({ grants: 0, resources: 0 })
  expect(migration.owners).toEqual(["account:admin", "account:admin"])
  expect(await app.run((ctx) => ctx.db.get(id))).toMatchObject({ connection, instance: share.instance, type: "filesystem" })
  await expect(check()).rejects.toThrow()
  expect(calls).toEqual([])
  expect(grants).toEqual([])
})

test("legacy workers finish their own run, drain before replacement and cannot take new mounted work", async () => {
  const { app, calls, prepare, definition } = fixture()
  const component = installation.components["build"] as ComponentApi
  const previous = { ...process.env }
  const environment = {
    CONVEX_SITE_URL: "https://fixture.convex.site", CONVEX_CLOUD_URL: "https://fixture.convex.cloud",
    WORKER_SIGNING_KEY: await newWorkerSigningKey(),
  }
  Object.assign(process.env, environment)
  try {
    await prepare()
    const bind = makeFunctionReference<"mutation">("workflows:bindResource")
    await app.mutation(bind, direct)
    await app.mutation(bind, { ...project, connection, instance: share.instance })
    await app.mutation(component.workflows.register, { graph: workflow.graph })
    const enqueue = (event: string) => app.mutation(component.tasks.create, { workflow: "build", event, fields: { item: event } })
    const identity = (device: string) => app.withIdentity({
      issuer: environment.CONVEX_SITE_URL, subject: device, device, deviceName: device, organization, purpose: "work", workflows: ["build"],
    })
    const old = "jive-compute-test/legacy"
    const device = "compute:" + old
    const legacy = identity(device)
    const take = makeFunctionReference<"mutation">("workers:take")
    const offer = (step: string) => ({ steps: [{ workflow: "build", step }], leaseMs: 60_000 })
    await enqueue("previous")
    const prior = await app.mutation(component.worker.take, { ...offer("prior"), worker: device })
    if (!prior) throw new Error("Missing legacy run")
    await app.run(async (ctx) => {
      await ctx.db.insert("workerRuns", { run: prior.run, workflow: "build", device, step: "prior", task: prior.task.id, takenAt: Date.now() })
      await ctx.db.insert("computeLaunches", { worker: old, holder: "workflow:build", workflow: "build", resource: "machines",
        state: "running", startedAt: Date.now(), deadline: Date.now() + 600_000, connection: "owned" })
    })
    const turn = async () => {
      await app.action(makeFunctionReference<"action">("computeLauncher:launch"), {})
      await app.finishAllScheduledFunctions(() => {})
    }
    await enqueue("arrive")
    await turn()
    expect(calls.some((one) => one.startsWith("create:"))).toBe(false)
    await prepare(true)
    await turn()
    expect(calls).not.toContain("remove:" + old)
    expect(await legacy.mutation(take, offer("compile"))).toBeNull()
    const run = { workflow: "build", run: prior.run }
    await legacy.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { ...run, leaseMs: 60_000 })
    await legacy.mutation(makeFunctionReference<"mutation">("workers:complete"), { ...run, endState: "done" })
    expect(await legacy.mutation(take, offer("compile"))).toBeNull()
    await turn()
    expect(calls).toContain("remove:" + old)
    expect(calls.some((one) => one.startsWith("create:"))).toBe(false)
    await turn()
    const active = await app.run((ctx) => ctx.db.query("computeLaunches").filter((q) => q.neq(q.field("state"), "ended")).collect())
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({ step: "compile", workflow: "build", resource: "machines" })
    const current = identity("compute:" + active[0]!.worker)
    await enqueue("previous")
    expect(await current.mutation(take, { ...offer("prior"), worker: device })).toBeNull()
    await app.mutation(bind, { ...project, provider: "compute", type: "filesystem", connection, instance: "jive-compute-test/rebound" })
    expect(await current.mutation(take, offer("compile"))).toBeNull()
    await app.mutation(bind, { ...project, connection, instance: share.instance })
    const changed = { ...workflow.graph, steps: workflow.graph.steps.map((step) =>
      step.machine ? { ...step, machine: { ...step.machine, image: "different-image" } } : step) }
    definition.graph = changed
    await app.mutation(component.workflows.register, { graph: changed })
    expect(await current.mutation(take, offer("compile"))).toBeNull()
    definition.graph = workflow.graph
    await app.mutation(component.workflows.register, { graph: workflow.graph })
    const acquired = await current.mutation(take, offer("compile"))
    expect(acquired).toMatchObject({ workflow: "build", step: "compile" })
    await app.mutation(bind, { ...project, connection, instance: "jive-compute-test/rebound" })
    await current.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { workflow: "build", run: acquired.run, leaseMs: 60_000 })
    await current.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow: "build", run: acquired.run, endState: "done" })
    await expect(legacy.mutation(take, offer("compile"))).rejects.toThrow()
  } finally {
    for (const key of Object.keys(environment)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

for (const source of ["direct", "named"] as const) {
  test(`moving the last ${source} binding retains only the live worker grant until original-connection cleanup succeeds`, async () => {
    const { app, calls, prepare, account, accounts, cleanup, grants } = fixture()
    await prepare()
    accounts.push({ ...account, connection: "replacement", account: { id: "team-two", name: "Second team" } })
    const bind = makeFunctionReference<"mutation">("workflows:bindResource")
    await app.mutation(bind, direct)
    await app.mutation(bind, { ...project, connection, instance: share.instance })
    const holder = "workflow:build"
    const worker = "jive-compute-test/old"
    const row = {
      workflow: "build", holder, connection: "owned", resource: "machines", state: "running" as const,
      startedAt: Date.now() - 902_000, deadline: Date.now() - 901_000,
    }
    await app.run(async (ctx) => {
      await ctx.db.insert("computeLaunches", { ...row, worker })
      await ctx.db.insert("computeLaunches", { ...row, worker: "jive-compute-test/ended", state: "ended", result: "removed" })
      await ctx.db.insert("computeLaunches", { ...row, worker: "jive-compute-test/other", workflow: "other", holder: "workflow:other" })
    })
    const old = () => grants.findLast((one) => one.connection === "owned" && one.holder === holder)?.grants
    const exact = [{ resourceType: "worker", instance: worker, permission: "run" }]
    const next = mount + ":replacement"
    await app.mutation(bind, { ...project, connection: next, instance: share.instance })
    expect(old()).toEqual(exact)
    if (source === "direct") await app.mutation(bind, { ...direct, connection: next })
    else {
      const target = { provider: "compute", type: "worker", name: "builders" }
      const manifest = await Effect.runPromise(decode([{ ...target, connection: next, instance: direct.instance }], [
        { ...target, workflow: "build", resource: "machines" },
      ]))
      await app.mutation(bind, resolveBindings(manifest.jive.organization)[0]!)
    }
    expect(old()).toEqual(exact)
    cleanup.enforce = true
    const refresh = async () => {
      await app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: "build", refreshOnly: true })
      await app.finishAllScheduledFunctions(() => {})
    }
    cleanup.refuseRemoval = true
    await refresh()
    expect(old()).toEqual(exact)
    const read = () => app.query(makeFunctionReference<"query">("computeLauncher:launched"), { worker })
    expect(await read()).toMatchObject({ state: "running", result: "succeeded", draining: true })
    cleanup.refuseRemoval = false
    await refresh()
    expect(calls).toEqual(["get:" + worker, "remove:" + worker, "get:" + worker, "remove:" + worker])
    expect(await read()).toMatchObject({ state: "ended", connection: "owned" })
    expect(old()).toEqual([])
  })
}

test("a worker binding never keeps a revoked filesystem grant alive on the same connection", async () => {
  const { app, grants, prepare, definition } = fixture()
  const bind = makeFunctionReference<"mutation">("workflows:bindResource")
  await prepare()
  await app.mutation(bind, direct)
  await app.mutation(bind, { ...project, connection, instance: share.instance })
  const worker = "jive-compute-test/active"
  const exact = { resourceType: "worker", instance: worker, permission: "run" }
  const recent = { ...exact, instance: "jive-compute-test/recent" }
  await app.run(async (ctx) => {
    const row = {
      worker, workflow: "build", resource: "machines", holder: "workflow:build", connection: "owned",
      startedAt: Date.now() - 10_000, deadline: Date.now() + 60_000,
    }
    await ctx.db.insert("computeLaunches", { ...row, state: "running", draining: true })
    await ctx.db.insert("computeLaunches", { ...row, worker: recent.instance, state: "ended", result: "succeeded" })
  })
  const current = () => grants.findLast((one) => one.connection === "owned" && one.holder === "workflow:build")?.grants
  const instance = "jive-compute-test/rebound"
  await app.mutation(bind, { ...project, connection, instance, provider: "compute", type: "filesystem" })
  expect(current()).toEqual([exact, recent, { resourceType: "filesystem", instance, permission: "mount" }])
  await app.mutation(makeFunctionReference<"mutation">("workflows:unbindResource"), project)
  expect(current()).toEqual([exact, recent])
  await app.mutation(bind, { ...project, connection, instance: share.instance })
  definition.graph = {
    ...definition.graph, resources: { machines: { provider: "compute", type: "worker" } },
    steps: definition.graph.steps.map((step) => !step.machine ? step : {
      ...step, access: { services: [], resources: ["machines"] }, machine: { ...step.machine, filesystems: [] },
    }),
  }
  await app.action(makeFunctionReference<"action">("workflows:register"), {})
  expect(current()).toEqual([exact, recent])
})

for (const change of ["activation", "model", "filesystem"] as const) {
  test(`the scheduled action checks current ${change} before provider create without acquiring a model`, async () => {
    const { app, calls, prepare, definition, capacity, grants } = fixture(mount, true)
    const component = components["build"] as ComponentApi
    const bind = makeFunctionReference<"mutation">("workflows:bindResource")
    const claim = makeFunctionReference<"mutation">("computeLauncher:claim")
    const previous = { ...process.env }
    const environment = {
      CONVEX_SITE_URL: "https://fixture.convex.site", CONVEX_CLOUD_URL: "https://fixture.convex.cloud",
      WORKER_SIGNING_KEY: await newWorkerSigningKey(),
    }
    Object.assign(process.env, environment)
    try {
      await prepare()
      await app.mutation(bind, direct)
      await app.mutation(bind, { ...project, connection, instance: share.instance })
      await app.mutation(bind, { workflow: "build", resource: "model", connection: "generator:team", instance: "primary" })
      await app.mutation(component.workflows.register, { graph: definition.graph })
      await app.mutation(component.tasks.create, { workflow: "build", event: "arrive", fields: { item: "input" } })
      await prepare(true)
      capacity.available = false
      const reserve = { workflow: "build", startsAfter: 0 }
      expect(await app.mutation(claim, reserve)).toMatchObject({ started: [] })
      capacity.available = true
      // Commit the change with the reservation so the scheduled action can never race the fixture.
      const worker = await app.run(async (ctx) => {
        const { started } = await ctx.runMutation(claim, reserve)
        expect(started).toHaveLength(1)
        if (change === "model") capacity.available = false
        if (change === "activation") await ctx.runMutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization })
        if (change === "filesystem") await ctx.runMutation(bind, { ...project, connection, instance: "jive-compute-test/new" })
        return started[0]
      })
      await app.finishAllScheduledFunctions(() => {})
      expect(calls).toEqual([])
      expect(await app.query(makeFunctionReference<"query">("computeLauncher:launched"), { worker }))
        .toMatchObject({ state: "ended", result: "not started: assignment unavailable" })
      expect(await app.run((ctx) => ctx.db.query("modelRunClaims").first())).toBeNull()
      expect(grants.at(-1)?.grants).toEqual([{
        resourceType: "filesystem", instance: change === "filesystem" ? "jive-compute-test/new" : share.instance, permission: "mount",
      }])
    } finally {
      for (const key of Object.keys(environment)) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
    }
  })
}

test("a foreign active worker blocks replacement instead of losing its cleanup grant or gaining a local grant", async () => {
  const { app, grants, prepare } = fixture()
  const bind = makeFunctionReference<"mutation">("workflows:bindResource")
  await prepare()
  await app.mutation(bind, direct)
  await app.mutation(bind, { ...project, connection, instance: share.instance })
  const before = [...grants]
  await app.run((ctx) => ctx.db.insert("computeLaunches", {
    worker: "foreign/retained", workflow: "build", holder: "workflow:build", resource: "machines", connection: "owned",
    state: "running", startedAt: Date.now(), deadline: Date.now() + 60_000,
  }))
  await expect(app.mutation(bind, { ...project, connection, instance: "jive-compute-test/new" })).rejects.toThrow()
  expect(grants).toEqual(before)
  const binding = await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_workflow_resource", (q) =>
    q.eq("workflow", project.workflow).eq("resource", project.resource)).unique())
  expect(binding?.instance).toBe(share.instance)
})
