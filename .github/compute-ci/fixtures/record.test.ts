import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { computeLauncherFunctions, computeLauncherTables, lineIdOf, type WorkflowGraph } from "@jive-sh/workflow-platform"
import schema from "@jive-sh/workflow-platform/component/schema.ts"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric } from "convex/server"
import { v } from "convex/values"
import { convexTest } from "convex-test"
import fixture from "./shared-inputs.json"

const directory = resolve("node_modules/@jive-sh/workflow-platform/component")
const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(directory)]
  .filter(file => !file.endsWith(".test.ts"))
  .map(file => ["./component/" + file, () => import(resolve(directory, file))]))
const connection = "computeDigitalOcean:fixture"
const bindings = new Map(Object.entries(fixture.bindings))
const declarations = new Map(Object.entries(fixture.resources))
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
type Mount = { filesystem: string; path: string; readOnly: boolean }
type Launch = { step: string; worker: string; mounts: Mount[] }
type Evidence = { step: string; filesystem: string; path: string; sha256: string }

test("the installed launcher resolves shared inputs before asking the recording provider to create workers", async () => {
  process.env.CONVEX_CLOUD_URL = "http://127.0.0.1:3210"
  const launches: Launch[] = []
  const unboundLaunches: Launch[] = []
  const objectReads: { step: string; bucket: string; key: string }[] = []
  const published: Evidence[] = []
  const consumers: (Evidence & { write: "denied" })[] = []
  const volume = new Map<string, string>()
  for (const item of [...fixture.steps, fixture.steps[1]!]) {
    const unbound = launches.length === fixture.steps.length
    const workflow = item.id.split(".")[0]!
    const step = item.id.split(".")[1]!
    const resources: NonNullable<WorkflowGraph["resources"]> = {}
    const requirements = item.access.map(name => {
      const declaration = declarations.get(name)!
      const { provider, type, permissions } = declaration
      // Worker run grants are minted by the launcher. Only the provider sees pool/share IDs.
      if (type === "worker") expect(permissions).toEqual(["run"])
      resources[name] = type === "worker" ? { provider, type } : declaration
      const id = bindings.get(name)!
      if (unbound && name === "inputs") return { name, status: "unbound" as const, reason: "missing binding" }
      return { name, status: "bound" as const, binding: { provider, type,
        connection: provider === "compute" ? connection : "objectStore:fixture",
        instance: type === "filesystem" ? "shared/" + id : id } }
    })
    const graph: WorkflowGraph = {
      name: workflow, resources, events: [{ id: "request", kind: "request" }],
      budgets: { cpu: 1, agents: 0 }, endStates: ["done"],
      steps: [{ id: step, kind: "code", endStates: ["done"], access: { resources: item.access },
        machine: { command: ["false"], image: "fixture/never-run", timeoutSeconds: 60,
          cpus: 1, memoryGib: 1, network: { kind: "none" }, filesystems: item.mounts } }],
      lines: [{ from: { event: "request" }, to: { step } }, { from: { step, endState: "done" }, to: { end: "done" } }]
        .map(line => ({ ...line, id: lineIdOf(line) })),
    }
    const components: Record<string, object> = componentsGeneric()
    const api = components[workflow] as ComponentApi
    let resolutions = 0
    const launcher = computeLauncherFunctions({
      module: "launcher", organization: "fixture", mount: "computeDigitalOcean", workerModule: "workers",
      workflows: [{ ...computeCheck, name: workflow, graph }], components,
      inventory: { connections: async () => [{ connection }] },
      resources: {
        requirementsFor: async () => { resolutions++; return requirements },
        grantsOn: async () => requirements.flatMap(r => r.status === "bound" && r.binding.type === "filesystem"
          ? [{ resourceType: "filesystem", instance: r.binding.instance, permission: "mount" }] : []),
        reconcileGrants: async () => {},
      },
      readSpendingLimit: async () => ({ holds: false }), workflowHolder: name => "workflow:" + name,
      organizationIssuer: () => "http://127.0.0.1:3211", signingKey: () => "fixture", signWorkerToken: async () => "fixture",
    })
    const t = convexTest(defineSchema(computeLauncherTables), {
      "./_generated/api.ts": async () => ({}), "./launcher.ts": async () => launcher,
    })
    t.registerComponent(workflow, schema, modules)
    const lookup = { caller: v.any(), connection: v.string(), id: v.string() }
    const unexpected = actionGeneric({ args: lookup, handler: () => { throw Error("Unexpected provider operation") } })
    t.registerComponent("computeDigitalOcean", defineSchema({}), {
      "./_generated/api.ts": async () => ({}),
      "./connection.ts": async () => ({ allow: mutationGeneric({
        args: { connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(v.any()) },
        handler: (_, args) => {
          expect(args.grants).toContainEqual({ resourceType: "worker", instance: bindings.get(item.worker), permission: "run" })
          return null
        },
      }) }),
      "./workers.ts": async () => ({
        get: unexpected, remove: unexpected,
        create: actionGeneric({ args: { caller: v.any(), connection: v.string(), spec: v.any() }, handler: (_, { spec }) => {
          const observed = spec.environment.JIVE_WORKFLOW + "." + spec.environment.JIVE_COMPUTE_STEP
          const mounts = spec.filesystems.map((entry: Mount) => {
            expect(entry.filesystem).toStartWith("shared/")
            return { ...entry, filesystem: entry.filesystem.slice("shared/".length) }
          })
          const record = { step: observed, worker: spec.pool, mounts }
          if (unbound) unboundLaunches.push(record)
          else launches.push(record)
          return { status: "ready", resource: { state: "starting" } }
        } }),
      }),
    })
    await t.mutation(api.workflows.register, { graph, package: { name: "fixture", version: "1.0.0" } })
    await t.mutation(api.tasks.create, { workflow, event: "request", fields: {} })
    const before = launches.length
    const turns = await t.action(makeFunctionReference<"action">("launcher:launch"), {})
    await t.finishAllScheduledFunctions(() => {})
    expect(resolutions).toBeGreaterThan(0)
    if (unbound) {
      expect(turns).toMatchObject([{ workflow, started: [], drain: [] }])
      expect(await t.run(ctx => ctx.db.query("computeLaunches").collect())).toEqual([])
      expect((await t.query(api.workflows.counts, { workflow })).lines[0]?.tasks).toBe(1)
      continue
    }
    expect(launches).toHaveLength(before + 1)
    const launch = launches[before]!
    const mount = launch.mounts[0]!
    const { filesystem, path } = mount
    const key = filesystem + ":" + path
    const write = (text: string) => {
      if (mount.readOnly) throw Error("read-only")
      volume.set(key, text)
    }
    if (item.access.includes("inputsArchive")) {
      const archive = requirements.find(r => r.name === "inputsArchive")
      if (archive?.status !== "bound") throw Error("Missing bucket")
      objectReads.push({ step: launch.step, bucket: archive.binding.instance, key: fixture.object.key })
      const sha256 = digest(fixture.object.text)
      expect(sha256).toBe(fixture.object.sha256)
      write(fixture.object.text)
      published.push({ step: launch.step, filesystem, path, sha256 })
    } else {
      const sha256 = digest(volume.get(key)!)
      expect(() => write("overwrite")).toThrow("read-only")
      consumers.push({ step: launch.step, filesystem, path, sha256, write: "denied" })
    }
  }
  await Bun.write("trace.json", JSON.stringify({ launches, unboundLaunches, objectReads, published, consumers }))
})
