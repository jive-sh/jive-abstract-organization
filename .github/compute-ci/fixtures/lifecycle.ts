import { expect, test } from "bun:test"
import { makeFunctionReference } from "convex/server"
import { workflowHolder } from "jive-abstract-organization/app/index.js"
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows"
import { bind, computeMount, dispatch, installedApp, organization, register, request, unbind, useFixtureSigner } from "./fixture-app"
import { recordingProvider } from "./recording-provider"
import fixture from "./shared-inputs.json"

const workflow = computeCheck.name
const caller = { organization, holder: workflowHolder(workflow) }
const pool = fixture.bindings.codeMachines
const binding = { workflow, resource: "machines", provider: "compute", type: "worker", instance: pool,
  connection: computeMount + ":fixture" }
const alternate = { ...binding, connection: computeMount + ":replacement" }
const address = { connection: "fixture", caller, id: pool }
const workerAction = makeFunctionReference<"action">("launcher:worker")

async function queued() {
  await useFixtureSigner()
  const app = installedApp(computeCheck, [computeMount])
  const { t } = app
  const provider = recordingProvider(app)
  await t.run(ctx => ctx.db.insert("computePreparation", { organization, mount: computeMount, active: true }))
  await t.action(register, {})
  await t.mutation(bind, binding)
  await t.mutation(request, { workflow, event: "request", fields: {} })
  expect(await provider.writes()).toEqual([{ ...caller, connection: "fixture",
    grants: [{ resourceType: "worker", instance: pool, permission: "run" }] }])
  async function turn() {
    await t.action(dispatch, {})
    await t.finishAllScheduledFunctions(() => {})
  }
  return { t, provider, turn }
}

async function launched() {
  const { t, provider, turn } = await queued()
  const writes = await provider.writes()
  await turn()
  expect(await provider.writes()).toEqual(writes)
  const launch = await t.run(ctx => ctx.db.query("computeLaunches").unique())
  if (!launch?.receipt) throw Error("The installed check did not create a receipt")
  const worker = launch.worker
  const row = provider.workers.get(worker)
  if (!row) throw Error("The installed check did not create its bound worker")
  expect(row).toMatchObject(address)
  expect(launch).toMatchObject({ connection: "fixture", holder: caller.holder, receipt: { organization, pool } })
  expect(provider.actions).toEqual([{ operation: "create", connection: "fixture", worker }])
  const sibling = provider.remember({ ...address, caller: { organization, holder: workflowHolder("another") } },
    pool + "/sibling", row.deadline)
  return { t, provider, worker, creation: structuredClone(row), sibling }
}

for (const change of ["revoke", "rebind attachment", "rebind pool"] as const) {
  test("workflow get and remove both require current run on the creation pool after " + change, async () => {
    const { t, provider, worker, creation, sibling } = await launched()
    expect(await t.action(workerAction, { worker })).toMatchObject({ status: "found", resource: { id: worker, pool } })
    if (change === "revoke") await t.mutation(unbind, { workflow, resource: binding.resource })
    else await t.mutation(bind, change === "rebind attachment" ? alternate : { ...binding, instance: fixture.bindings.compileMachines })
    const writes = await provider.writes()
    const original = writes.findLast(w => w.connection === "fixture")
    expect(original?.grants).toEqual(change === "rebind pool"
      ? [{ resourceType: "worker", instance: fixture.bindings.compileMachines, permission: "run" }] : [])
    if (change === "rebind attachment") {
      expect(writes.findLast(w => w.connection === "replacement")).toEqual({
        ...caller, connection: "replacement", grants: [{ resourceType: "worker", instance: pool, permission: "run" }],
      })
    }
    provider.actions.length = 0
    expect(await t.action(workerAction, { worker })).toMatchObject({ status: "refused" })
    expect(await t.action(workerAction, { worker, operation: "refresh" })).toMatchObject({ status: "refused" })
    expect(provider.actions).toEqual(Array.from({ length: 2 }, () => ({ operation: "get", connection: "fixture", worker })))
    // A refused read short-circuits refresh. Probe removal independently, including the new authorized route.
    for (const operation of [provider.refs.getBound, provider.refs.removeBound]) {
      expect(await t.action(operation, { ...address, worker })).toMatchObject({ status: "refused" })
      if (change === "rebind attachment") {
        expect(await t.action(operation, { ...address, connection: "replacement", worker })).toMatchObject({ status: "refused" })
      }
      if (change === "rebind pool") {
        expect(await t.action(operation, { ...address, id: fixture.bindings.compileMachines, worker })).toMatchObject({ status: "refused" })
      }
    }
    expect([...provider.workers.values()]).toEqual([creation, sibling])
    expect(await provider.writes()).toEqual(writes)
  })
}

for (const kind of ["report", "deadline"] as const) {
  test("recording provider " + kind + " cleans only the exact creation without restoring run", async () => {
    const { t, provider, worker, creation, sibling } = await launched()
    await t.mutation(unbind, { workflow, resource: binding.resource })
    const writes = await provider.writes()
    expect(writes.at(-1)).toEqual({ ...caller, connection: "fixture", grants: [] })
    const event = { kind, creation, now: kind === "deadline" ? creation.deadline : creation.deadline - 1 }
    if (kind === "deadline") {
      expect(provider.cleanup({ ...event, now: creation.deadline - 1 })).toBe("early")
      // Platform expiration is not confirmation of a provider deletion.
      await t.run(async ctx => {
        const row = await ctx.db.query("computeLaunches").unique()
        if (!row) throw Error("Missing launch")
        await ctx.db.patch(row._id, { deadline: Date.now() - 1 })
      })
      expect(await t.action(workerAction, { worker, operation: "refresh" })).toMatchObject({ status: "refused" })
      expect(await t.run(ctx => ctx.db.query("computeLaunches").unique())).toMatchObject({
        state: "ended", result: "expired with connector cleanup unconfirmed",
      })
    }
    for (const mismatch of [{ generation: creation.generation + 1 }, { connection: "replacement" },
      { account: "other" }, { caller: sibling.caller }, { caller: { ...caller, organization: "other" } },
      { worker: sibling.worker }, { id: fixture.bindings.compileMachines }]) {
      expect(provider.cleanup({ ...event, creation: { ...creation, ...mismatch } })).toBe("stale")
    }
    expect(provider.deletions).toEqual([])
    expect(provider.cleanup(event)).toBe("removed")
    expect(provider.cleanup(event)).toBe("stale")
    const reused = provider.remember(address, worker, creation.deadline + 60_000)
    expect(provider.cleanup(event)).toBe("stale")
    expect(provider.workers.get(worker)).toEqual(reused)
    expect(provider.deletions).toEqual([creation])
    expect([...provider.workers.values()]).toEqual([sibling, reused])
    expect(await provider.writes()).toEqual(writes)
  })

  test("recording provider " + kind + " stays pending without the original attachment even with a same-account sibling", async () => {
    const { t, provider, worker, creation, sibling } = await launched()
    await t.mutation(bind, alternate)
    const writes = await provider.writes()
    expect(writes.findLast(w => w.connection === "fixture")?.grants).toEqual([])
    provider.attachments.delete("fixture")
    expect(provider.attachments.get("replacement")).toBe(creation.account)
    const event = { kind, creation, now: creation.deadline }
    expect(provider.cleanup(event)).toBe("pending")
    provider.attachments.set("fixture", "another-account")
    expect(provider.cleanup(event)).toBe("pending")
    expect([...provider.pending]).toEqual([worker])
    expect(provider.deletions).toEqual([])
    expect([...provider.workers.values()]).toEqual([creation, sibling])
    provider.attachments.set("fixture", creation.account)
    expect(provider.cleanup(event)).toBe("removed")
    expect(provider.pending.size).toBe(0)
    expect(provider.deletions).toEqual([creation])
    expect([...provider.workers.values()]).toEqual([sibling])
    expect(await provider.writes()).toEqual(writes)
  })
}

test("legacy work fences grant replacement and new launches until the original installation confirms drain", async () => {
  const { t, provider, turn } = await queued()
  const worker = pool + "/legacy"
  const startedAt = Date.now()
  const old = await t.run(ctx => ctx.db.insert("computeLaunches", {
    worker, workflow, resource: binding.resource, holder: caller.holder, connection: "fixture",
    state: "running", startedAt, deadline: startedAt + 60_000,
  }))
  const previous = await provider.writes()
  await expect(t.mutation(bind, alternate)).rejects.toThrow("Drain legacy workers")
  await expect(t.mutation(unbind, { workflow, resource: binding.resource })).rejects.toThrow("Drain legacy workers")
  expect(await provider.writes()).toEqual(previous)
  expect(await t.run(ctx => ctx.db.query("resourceBindings").unique())).toMatchObject(binding)
  await turn()
  expect(provider.actions).toEqual([])
  expect(await t.run(ctx => ctx.db.query("computeLaunches").collect())).toHaveLength(1)
  // Model only the old installation's confirmation. Never invent a bound receipt for the old worker.
  const confirm = (connection: string) => t.run(async ctx => {
    const row = await ctx.db.get(old)
    if (!row || row.receipt || row.worker !== worker || row.connection !== connection || row.holder !== caller.holder ||
        provider.attachments.get(connection) !== "team") return false
    await ctx.db.patch(old, { state: "ended", endedAt: Date.now(), result: "removed" })
    return true
  })
  expect(await confirm("replacement")).toBe(false)
  await expect(t.mutation(bind, alternate)).rejects.toThrow("Drain legacy workers")
  expect(await confirm("fixture")).toBe(true)
  await t.mutation(bind, alternate)
  expect(await t.run(ctx => ctx.db.query("resourceBindings").unique())).toMatchObject(alternate)
  expect((await provider.writes()).findLast(w => w.connection === "fixture")?.grants).toEqual([])
  await turn()
  expect(provider.actions).toHaveLength(1)
  expect(provider.actions[0]).toMatchObject({ operation: "create", connection: "replacement" })
  expect(provider.actions[0]?.worker).not.toBe(worker)
  expect((await t.run(ctx => ctx.db.get(old)))?.receipt).toBeUndefined()
})
