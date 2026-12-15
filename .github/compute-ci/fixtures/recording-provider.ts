import { defineSchema, defineTable, internalActionGeneric, makeFunctionReference, mutationGeneric, queryGeneric,
  type FunctionReference } from "convex/server"
import { v, type Infer } from "convex/values"
import { computeMount, grantArgs, type installedApp, inventory, organization } from "./fixture-app"
import fixture from "./shared-inputs.json"

const bound = { connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string() }
const lookup = { ...bound, worker: v.string() }
const addressValidator = v.object(bound)
type Address = Infer<typeof addressValidator>
const writeValidator = v.object(grantArgs)
type Write = Infer<typeof writeValidator>
type Creation = Address & { worker: string; account: string; generation: number; deadline: number }
type Mount = { filesystem: string; path: string; readOnly: boolean }
type Launch = { step: string; worker: string; resource: string; mounts: Mount[] }
type App = ReturnType<typeof installedApp>
const history = makeFunctionReference<"query", {}, Write[]>("connection:history")
const refused = { status: "refused", reason: "not the creator or not bound" }
const owns = (a: Address, b: Address) => a.connection === b.connection && a.id === b.id &&
  a.caller.organization === b.caller.organization && a.caller.holder === b.caller.holder

// Fake connector only. The organization writes complete grant replacements inside the binding transaction.
// A failed migration must roll back those replacements as well as its resourceBindings row.
export function recordingProvider({ t, components }: App) {
  const attachments = new Map([["fixture", "team"], ["replacement", "team"]])
  const creates: Launch[] = []
  const actions: { operation: string; connection: string; worker: string }[] = []
  const workers = new Map<string, Creation>()
  const pending = new Set<string>()
  const deletions: Creation[] = []
  let generation = 0
  let terminal = false
  const records = components[computeMount] as {
    workers: Record<"createBound" | "getBound" | "removeBound", FunctionReference<"action", "internal">>
    connection: { history: FunctionReference<"query", "internal", {}, Write[]> }
  }
  const allowed = (writes: Write[], args: Address) => {
    const latest = writes.findLast(write => write.connection === args.connection &&
      write.organization === args.caller.organization && write.holder === args.caller.holder)
    return attachments.has(args.connection) && args.caller.organization === organization &&
      latest?.grants.some(g => g.resourceType === "worker" && g.instance === args.id && g.permission === "run") === true
  }
  const current = (args: Address, worker: string) => {
    const row = workers.get(worker)
    return row && owns(row, args) && row.account === attachments.get(args.connection) ? row : undefined
  }
  const resource = (row: Creation) => ({
    id: row.worker, pool: row.id, name: row.worker.slice(row.id.length + 1), state: terminal ? "succeeded" : "running",
    exitCode: terminal ? 0 : null, output: null, machines: terminal ? 0 : 1, createdAt: 1, endedAt: terminal ? 2 : null,
  })
  const remember = ({ caller, id, connection }: Address, worker: string, deadline: number) => {
    const account = attachments.get(connection)
    if (!account || workers.has(worker) || !worker.startsWith(id + "/")) throw Error("Invalid fixture creation")
    const row = { connection, caller, id, worker, account, generation: ++generation, deadline }
    workers.set(worker, row)
    return row
  }
  t.registerComponent(computeMount, defineSchema({ writes: defineTable(grantArgs) }), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      ...inventory([fixture.resources.codeMachines, fixture.resources.inputs], attachments),
      allow: mutationGeneric({ args: grantArgs, handler: async (ctx, args) => {
        await ctx.db.insert("writes", args)
        return null
      } }),
      history: queryGeneric({ args: {}, handler: async ctx => (await ctx.db.query("writes").collect())
        .map(({ connection, holder, organization, grants }) => ({ connection, holder, organization, grants })) }),
    }),
    "./connector/workers.ts": async () => ({
      createBound: internalActionGeneric({ args: { ...bound, spec: v.any() }, handler: async (ctx, args) => {
        const { id, spec } = args
        const worker = id + "/" + spec.name
        actions.push({ operation: "create", worker, connection: args.connection })
        if (spec.pool !== id || typeof spec.name !== "string" || !/^[a-z0-9-]+$/.test(spec.name) ||
            !allowed(await ctx.runQuery(history, {}), args)) return refused
        if (workers.has(worker)) {
          const prior = current(args, worker)
          return prior ? { status: "ready", resource: resource(prior) } : refused
        }
        if (spec.environment.JIVE_WORKER_ID !== worker) throw Error("Unexpected worker identity")
        const row = remember(args, worker, Date.now() + spec.timeoutSeconds * 1000)
        // Never retain spec, a signing token, or the environment in evidence.
        creates.push({ step: spec.environment.JIVE_WORKFLOW + "." + spec.environment.JIVE_COMPUTE_STEP,
          resource: spec.environment.JIVE_COMPUTE_RESOURCE, worker: id, mounts: spec.filesystems })
        return { status: "ready", resource: resource(row) }
      } }),
      getBound: internalActionGeneric({ args: lookup, handler: async (ctx, args) => {
        actions.push({ operation: "get", connection: args.connection, worker: args.worker })
        const row = current(args, args.worker)
        if (!row || !allowed(await ctx.runQuery(history, {}), args)) return refused
        return { status: "found", resource: resource(row) }
      } }),
      removeBound: internalActionGeneric({ args: lookup, handler: async (ctx, args) => {
        actions.push({ operation: "remove", connection: args.connection, worker: args.worker })
        if (!current(args, args.worker) || !allowed(await ctx.runQuery(history, {}), args)) return refused
        workers.delete(args.worker)
        return { status: "removed" }
      } }),
    }),
  })

  // A private provider event carries the original creation identity. It is never a workflow operation.
  function cleanup(event: { kind: "report" | "deadline"; creation: Creation; now: number }) {
    const key = event.creation
    const row = workers.get(key.worker)
    if (!row || !owns(row, key) || row.account !== key.account || row.generation !== key.generation) return "stale"
    if (event.kind === "deadline" && event.now < row.deadline) return "early"
    if (attachments.get(row.connection) !== row.account) {
      pending.add(row.worker)
      return "pending"
    }
    pending.delete(row.worker)
    workers.delete(row.worker)
    deletions.push(row)
    return "removed"
  }
  return {
    refs: records.workers, attachments, workers, creates, actions, pending, deletions, cleanup, remember,
    writes: () => t.query(records.connection.history, {}), finish: () => { terminal = true },
  }
}
