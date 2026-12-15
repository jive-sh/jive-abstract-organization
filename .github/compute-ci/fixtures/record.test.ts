import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Workflow } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { workflowHolder } from "jive-abstract-organization/app/index.js"
import { computeCheck, computeMountCheck } from "jive-agentic-workflow-compute-check/workflows"
import { defineSchema } from "convex/server"
import { bind, computeMount, dispatch, installedApp, inventory, organization, register, request, unbind, useFixtureSigner } from "./fixture-app"
import { recordingProvider } from "./recording-provider"
import fixture from "./shared-inputs.json"
import "./dispatcher"
import "./lifecycle"

const bindings = new Map(Object.entries(fixture.bindings))
const declarations = new Map(Object.entries(fixture.resources))
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
type Mount = { filesystem: string; path: string; readOnly: boolean }
type Launch = { step: string; worker: string; mounts: Mount[] }
type Evidence = { step: string; filesystem: string; path: string; sha256: string }

const bucketMount = "objectStore"

test("installed compute checks require run on the declared worker of each machine step", () => {
  for (const { graph } of [computeCheck, computeMountCheck]) {
    const steps = graph.steps.filter(step => step.machine)
    expect(steps.length).toBeGreaterThan(0)
    for (const step of steps) {
      const names = (step.access?.resources ?? []).filter(name => graph.resources?.[name]?.type === "worker")
      expect(names).toHaveLength(1)
      expect(graph.resources?.[names[0]!]).toEqual({ provider: "compute", type: "worker", permissions: ["run"] })
    }
  }
})

test("the installed launcher resolves shared inputs before asking the recording provider to create workers", async () => {
  await useFixtureSigner()
  const launches: Launch[] = []
  const unboundLaunches: Launch[] = []
  const objectReads: { step: string; bucket: string; key: string }[] = []
  const published: Evidence[] = []
  const consumers: (Evidence & { write: "denied" })[] = []
  const volume = new Map<string, string>()
  const reader = fixture.steps[1]!
  const cases = [
    ...fixture.steps.map(item => ({ item, remove: "" })),
    { item: reader, remove: reader.mounts[0]!.filesystem },
    { item: reader, remove: reader.worker },
  ]
  for (const { item, remove } of cases) {
    const [workflow, step] = item.id.split(".")
    if (!workflow || !step) throw Error("Invalid fixture step")
    const resources = Object.fromEntries(item.access.map(name => {
      const declaration = declarations.get(name)
      if (!declaration || !bindings.has(name)) throw Error("Undeclared fixture resource")
      return [name, declaration]
    }))
    expect(resources[item.worker]).toEqual({ provider: "compute", type: "worker", permissions: ["run"] })
    const definition = Workflow.make({
      name: workflow, resources, task: computeCheck.task, events: { request: { kind: "request" } },
      budgets: { cpu: 1, agents: 0 }, endStates: ["done"],
      steps: builder => ({
        [step]: builder.code({
          endStates: ["done"], access: { resources: item.access },
          machine: { module: "fixture/workflows", most: 1, command: ["false"], image: "fixture/never-run", timeoutSeconds: 60,
            cpus: 1, memoryGib: 1, network: { kind: "none" }, filesystems: item.mounts },
          run: function* () { throw Error("Recording fixture cannot execute a workload") },
        }),
      }),
      lines: [{ from: { event: "request" }, to: { step } }, { from: { step, endState: "done" }, to: { end: "done" } }],
    })
    const app = installedApp(definition, [computeMount, bucketMount])
    const { t, components, launcher } = app
    const api = components[workflow] as ComponentApi
    expect(Object.hasOwn(launcher, "check")).toBe(false)
    const provider = recordingProvider(app)
    const instanceOf = (name: string) => (resources[name].type === "filesystem" ? "shared/" : "") + bindings.get(name)!
    t.registerComponent(bucketMount, defineSchema({}), {
      "./connector/_generated/api.ts": async () => ({}),
      "./connector/connection.ts": async () => inventory([fixture.resources.inputsArchive]),
    })
    const pool = bindings.get(item.worker)!
    const caller = { organization, holder: workflowHolder(workflow) }
    const address = { connection: "fixture", caller, id: pool }
    const sibling = pool + "/sibling"
    provider.remember({ ...address, caller: { ...caller, holder: workflowHolder("other") } }, sibling, Date.now() + 60_000)
    await t.run(ctx => ctx.db.insert("computePreparation", { organization, mount: computeMount, active: true }))
    await t.action(register, {})
    for (const resource of item.access) {
      const { provider, type } = resources[resource]
      const mount = provider === "compute" ? computeMount : bucketMount
      await t.mutation(bind, { workflow, resource, provider, type, connection: mount + ":fixture", instance: instanceOf(resource) })
    }
    const expected = item.access.filter(name => resources[name].provider === "compute").map(name => ({
      resourceType: resources[name].type, instance: instanceOf(name), permission: resources[name].permissions[0],
    }))
    const grants = (await provider.writes()).at(-1)!
    expect(grants).toMatchObject({ ...caller, connection: "fixture" })
    expect(grants.grants).toHaveLength(expected.length)
    for (const grant of expected) expect(grants.grants).toContainEqual(grant)
    const task = { workflow, event: "request", fields: {} }
    await t.mutation(request, task)
    if (remove) {
      await t.mutation(unbind, { workflow, resource: remove })
      await expect(t.mutation(request, task)).rejects.toThrow("unbound")
    }
    const writesAfterBinding = await provider.writes()
    const turns = await t.action(dispatch, {})
    await t.finishAllScheduledFunctions(() => {})
    expect(await provider.writes()).toEqual(writesAfterBinding)
    if (remove) {
      for (const { step, worker, mounts } of provider.creates) unboundLaunches.push({ step, worker, mounts })
      expect(provider.actions).toEqual([])
      expect(writesAfterBinding.at(-1)?.grants.some(grant => grant.instance === instanceOf(remove))).toBe(false)
      expect(turns).toMatchObject([{ workflow, started: [], drain: [] }])
      expect(await t.run(ctx => ctx.db.query("computeLaunches").collect())).toEqual([])
      expect((await t.query(api.workflows.counts, { workflow })).lines[0]?.tasks).toBe(1)
      continue
    }
    expect(provider.creates).toHaveLength(1)
    const recorded = provider.creates[0]!
    expect(recorded.resource).toBe(item.worker)
    const launch = { step: recorded.step, worker: recorded.worker, mounts: recorded.mounts.map(entry => {
      expect(entry.filesystem).toStartWith("shared/")
      return { ...entry, filesystem: entry.filesystem.slice("shared/".length) }
    }) }
    launches.push(launch)
    const workerId = [...provider.workers.keys()].find(id => id !== sibling)
    if (!workerId || !workerId.startsWith(pool + "/")) throw Error("No bound worker")
    expect(provider.actions).toEqual([{ operation: "create", connection: "fixture", worker: workerId }])
    const workers = provider.refs
    const retry = { pool, name: workerId.slice(pool.length + 1), image: "fixture/never-run", command: ["false"],
      cpus: 1, memoryGib: 1, timeoutSeconds: 60, network: { kind: "none" }, environment: {}, filesystems: [] }
    expect(await t.action(workers.createBound, { ...address, spec: retry })).toMatchObject({ status: "ready", resource: { id: workerId } })
    expect(await t.action(workers.createBound, { ...address, spec: { ...retry, pool: "wrong" } })).toMatchObject({ status: "refused" })
    for (const probe of [
      { ...address, worker: sibling },
      { ...address, worker: workerId, caller: { ...caller, holder: workflowHolder("other") } },
      { ...address, worker: workerId, caller: { ...caller, organization: "other" } },
      { ...address, worker: workerId, connection: "other" },
      { ...address, worker: workerId, id: "other" },
    ]) {
      const { worker, ...target } = probe
      expect(await t.action(workers.createBound, { ...target, spec: { ...retry, pool: target.id, name: worker.split("/")[1] } })).toMatchObject({ status: "refused" })
      for (const operation of [workers.getBound, workers.removeBound]) {
        expect(await t.action(operation, probe)).toMatchObject({ status: "refused" })
      }
    }
    // A second real launcher turn reads the terminal result and removes just its own worker.
    expect(provider.creates).toHaveLength(1)
    provider.actions.length = 0
    provider.finish()
    await t.action(dispatch, {})
    await t.finishAllScheduledFunctions(() => {})
    expect(provider.actions).toEqual(["get", "remove"].map(operation => ({ operation, connection: "fixture", worker: workerId })))
    expect([...provider.workers.keys()]).toEqual([sibling])
    expect(await provider.writes()).toEqual(writesAfterBinding)
    const mount = launch.mounts[0]!
    const { filesystem, path } = mount
    const key = filesystem + ":" + path
    const write = (text: string) => {
      if (mount.readOnly) throw Error("read-only")
      volume.set(key, text)
    }
    if (item.access.includes("inputsArchive")) {
      const archive = await t.run(ctx => ctx.db.query("resourceBindings").withIndex("by_workflow_resource", q => q.eq("workflow", workflow).eq("resource", "inputsArchive")).unique())
      if (!archive) throw Error("Missing bucket")
      objectReads.push({ step: launch.step, bucket: archive.instance, key: fixture.object.key })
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
