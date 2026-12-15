import { fileURLToPath } from "node:url"
import { workerFunctions, workerTables, type WorkflowReferences } from "../app/worker-access"
import { newWorkerSigningKey } from "../app/worker-access/organization-tokens"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { expect, test } from "bun:test"
import { computeLauncherTables, TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Effect, Exit, Schema } from "effect"
import { computeLauncherFunctions } from "../app/compute/integration"
import { liveLaunch, machineLaunchUses } from "../app/compute/launcher-tables"
import { workflowFunctions } from "../app/workflows/functions"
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

function fixture(connectorMount = mount) {
  const definition = { ...workflow, graph: structuredClone(workflow.graph) }
  const input = {
    ...installation, workflows: [definition], mount: connectorMount,
    connectors: { organization, installed: installation.connectors.installed.map((one) => ({ ...one, mount: connectorMount })) },
  }
  const launcher = computeLauncherFunctions(input)
  const workflows = workflowFunctions({ ...input, workflowNames: ["build"] })
  const workers = workerFunctions({ organization, module: "workers", workerScopedPool: input.workerScopedPool,
    workflows: new Proxy({} as WorkflowReferences, { get: (_, name) => makeFunctionReference<"mutation">("workflows:" + String(name)) }) })
  const app = convexTest(defineSchema({ ...computeLauncherTables, ...resourceTables, ...workerTables }), {
    "./convex/workers.ts": async () => workers,
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/computeLauncher.ts": async () => launcher,
    "./convex/workflows.ts": async () => workflows,
  })
  const account = { connection: "owned", account: { id: "account", name: "Team" }, expiresAt: null as number | null,
    resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })) }
  app.registerComponent("build", platformSchema, modules)
  const migration = { owner: organization, conflict: false, count: 0, owners: [] as string[] }
  const calls: string[] = []
  const grants: Array<{ connection: string; holder: string; grants: Array<{ resourceType: string; instance: string; permission: string }> }> = []
  const accounts = [account]
  const permissions = { filesystem: ["mount", "administer"] }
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
      types: queryGeneric({ args: {}, handler: () => ["worker", "filesystem"].map((type) => ({ provider: "compute", type, permissions: type === "worker" ? ["run"] : permissions.filesystem })) }),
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
  return { app, account, accounts, calls, grants, migration, prepare, cleanup, definition, permissions }
}

test("a wrong organization, disabled type, expired connection or wildcard cannot bind a pool", async () => {
  expect(() => computeLauncherFunctions({ ...installation, organization: "foreign" })).toThrow()
  const { app, account, grants, prepare, permissions } = fixture()
  await prepare()
  const bind = makeFunctionReference<"mutation">("workflows:bindResource")
  for (const change of [{ connection: mount + ":foreign" }, { instance: "*" }, { instance: "foreign" }, { provider: "compute", type: "filesystem" }]) {
    await expect(app.mutation(bind, { ...direct, ...change })).rejects.toThrow()
  }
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
    accounts.push({ ...account, connection: "replacement" })
    const bind = makeFunctionReference<"mutation">("workflows:bindResource")
    await app.mutation(bind, direct)
    await app.mutation(bind, { ...project, connection, instance: share.instance })
    const holder = "workflow:build"
    const worker = "jive-compute-test/old"
    const row = {
      workflow: "build", holder, connection: "owned", resource: "machines", state: "running" as const,
      startedAt: Date.now() - 2000, deadline: Date.now() - 1000,
    }
    await app.run(async (ctx) => {
      await ctx.db.insert("computeLaunches", { ...row, worker })
      await ctx.db.insert("computeLaunches", { ...row, worker: "jive-compute-test/ended", state: "ended", result: "removed" })
      await ctx.db.insert("computeLaunches", { ...row, worker: "jive-compute-test/other", workflow: "other", holder: "workflow:other" })
    })
    const next = mount + ":replacement"
    await app.mutation(bind, { ...project, connection: next, instance: share.instance })
    if (source === "direct") await app.mutation(bind, { ...direct, connection: next })
    else {
      const target = { provider: "compute", type: "worker", name: "builders" }
      const manifest = await Effect.runPromise(decode([{ ...target, connection: next, instance: direct.instance }], [
        { ...target, workflow: "build", resource: "machines" },
      ]))
      await app.mutation(bind, resolveBindings(manifest.jive.organization)[0]!)
    }
    const old = () => grants.findLast((one) => one.connection === "owned" && one.holder === holder)?.grants
    const exact = [{ resourceType: "worker", instance: worker, permission: "run" }]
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
