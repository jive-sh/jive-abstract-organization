import { mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"

const record = async (ctx: any, name: string, args: unknown) => { await ctx.db.insert("calls", { name, args }) }

/** A take gives a task of the first step asked for, and says which step it is. */
export const take = mutationGeneric({
  args: { worker: v.string(), steps: v.any(), leaseMs: v.number() },
  handler: async (ctx: any, args) => {
    await record(ctx, "take", args)
    const step = args.steps[0]
    const task = await ctx.db.insert("tasks", { workflow: step.workflow, event: "task", fields: {}, files: [] })
    const run = await ctx.db.insert("runs", { workflow: step.workflow, step: step.step, task, worker: args.worker })
    return { run, workflow: step.workflow, step: step.step, task: { id: task, fields: {}, files: [], notes: [] } }
  },
})
export const complete = mutationGeneric({ args: { workflow: v.string(), run: v.string(), endState: v.string(), fields: v.optional(v.any()), files: v.optional(v.any()), measurements: v.optional(v.any()), note: v.optional(v.string()), listed: v.optional(v.any()), others: v.optional(v.any()) }, handler: async (ctx: any, args) => { await record(ctx, "complete", args); return null } })
export const fail = mutationGeneric({ args: { workflow: v.string(), run: v.string(), error: v.string(), measurements: v.optional(v.any()) }, handler: async (ctx: any, args) => { await record(ctx, "fail", args); return null } })
export const heartbeat = mutationGeneric({ args: { workflow: v.string(), run: v.string(), leaseMs: v.number() }, handler: async (ctx: any, args) => { await record(ctx, "heartbeat", args); return null } })
export const findTasks = queryGeneric({ args: { workflow: v.string(), run: v.string(), in: v.string(), where: v.optional(v.any()), at: v.optional(v.any()), limit: v.number() }, handler: async (_ctx: any, args) => [{ taskId: "found", in: args.in }] })
export const budgets = queryGeneric({ args: {}, handler: async () => [{ workflow: "skillRefinement", budgets: { agents: 1, cpu: 1 } }, { workflow: "secretFlow", budgets: { agents: 9, cpu: 9 } }] })
export const createTask = mutationGeneric({ args: { workflow: v.string(), event: v.optional(v.string()), fields: v.any(), files: v.optional(v.any()) }, handler: async (ctx: any, args) => { await record(ctx, "createTask", args); return await ctx.db.insert("tasks", { workflow: args.workflow, event: args.event ?? "task", fields: args.fields, files: args.files ?? [] }) } })
export const workflow = queryGeneric({ args: { workflow: v.string() }, handler: async () => ({ graph: { steps: [{ id: "reader", access: { tasks: { read: ["skillRefinement"], write: [] } } }, { id: "lonely", access: { services: [] } }] } }) })
export const task = queryGeneric({ args: { workflow: v.string(), task: v.string() }, handler: async (ctx: any, args) => { const row = await ctx.db.query("tasks").collect(); return row.find((r: any) => r._id === args.task) ?? null } })
export const calls = queryGeneric({ args: {}, handler: async (ctx: any) => (await ctx.db.query("calls").collect()).map((c: any) => ({ name: c.name, args: c.args })) })
