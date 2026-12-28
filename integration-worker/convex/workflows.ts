import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  type DataModelFromSchemaDefinition,
  type GenericMutationCtx,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { Array, Option, Struct } from "effect";
import type { standInTables } from "./standInTables";

/** A stand-in for the organization's workflow functions, internal as `workflowFunctions` makes them: it records what it was asked, so the test sees what reached it. */
type StandIn = DataModelFromSchemaDefinition<SchemaDefinition<typeof standInTables, true>>;
const internalQuery: QueryBuilder<StandIn, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<StandIn, "internal"> = internalMutationGeneric;

const record = async (ctx: GenericMutationCtx<StandIn>, name: string, args: object): Promise<void> => {
  await ctx.db.insert("calls", { name, args });
};

/** A take gives a task of the first step asked for, and says which step it is. */
export const take = internalMutation({
  args: {
    worker: v.string(),
    modelPriority: v.optional(v.boolean()),
    modelGroups: v.optional(v.boolean()),
    steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
    leaseMs: v.number(),
  },
  handler: async (ctx, args) => {
    await record(ctx, "take", args);
    const { workflow, step } = Option.getOrThrow(Array.head(args.steps));
    const id = await ctx.db.insert("tasks", { workflow, event: "task", fields: {}, files: [] });
    const run = await ctx.db.insert("runs", { workflow, step, task: id, worker: args.worker });
    return { run, workflow, step, task: { id, fields: {}, files: [], notes: [] } };
  },
});
export const complete = internalMutation({
  args: {
    workflow: v.string(),
    run: v.string(),
    endState: v.string(),
    fields: v.optional(v.any()),
    files: v.optional(v.any()),
    measurements: v.optional(v.any()),
    note: v.optional(v.string()),
    listed: v.optional(v.any()),
    others: v.optional(v.any()),
  },
  handler: (ctx, args) => record(ctx, "complete", args),
});
export const fail = internalMutation({
  args: { workflow: v.string(), run: v.string(), error: v.string(), measurements: v.optional(v.any()) },
  handler: (ctx, args) => record(ctx, "fail", args),
});
export const heartbeat = internalMutation({
  args: { workflow: v.string(), run: v.string(), leaseMs: v.number() },
  handler: (ctx, args) => record(ctx, "heartbeat", args),
});
export const findTasks = internalQuery({
  args: { workflow: v.string(), run: v.string(), in: v.string(), where: v.optional(v.any()), at: v.optional(v.any()), limit: v.number() },
  handler: (_ctx, args) => [{ taskId: "found", in: args.in }],
});
export const budgets = internalQuery({
  args: {},
  handler: () => [
    { workflow: "skillRefinement", budgets: { agents: 1, cpu: 1 } },
    { workflow: "secretFlow", budgets: { agents: 9, cpu: 9 } },
  ],
});
export const createTask = internalMutation({
  args: { workflow: v.string(), event: v.optional(v.string()), fields: v.any(), files: v.optional(v.array(v.any())) },
  handler: async (ctx, args) => {
    await record(ctx, "createTask", args);
    return await ctx.db.insert("tasks", { event: "task", files: [], ...args });
  },
});
export const workflow = internalQuery({
  args: { workflow: v.string() },
  handler: () => ({
    graph: {
      steps: [
        { id: "reader", access: { tasks: { read: ["skillRefinement"], write: [] } } },
        { id: "lonely", access: { services: [] } },
      ],
    },
  }),
});
export const task = internalQuery({
  args: { workflow: v.string(), task: v.string() },
  handler: async (ctx, args) => {
    const maybeId = Option.fromNullOr(ctx.db.normalizeId("tasks", args.task));
    if (Option.isNone(maybeId)) return;
    const maybeTask = Option.fromNullOr(await ctx.db.get(maybeId.value));
    if (Option.isNone(maybeTask)) return;
    return maybeTask.value;
  },
});
/** Answers what it was asked, so the test sees which run's workflow and step the worker function named. */
export const callResource = internalActionGeneric({
  args: { run: v.string(), workflow: v.string(), step: v.string(), resource: v.string(), module: v.string(), function: v.string(), args: v.optional(v.any()) },
  handler: (_ctx, args) => ({ status: "found", asked: args }),
});
export const calls = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("calls").withIndex("by_creation_time").take(256)).map((call) => Struct.pick(call, ["name", "args"])),
});
