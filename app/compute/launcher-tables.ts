import { defineTable } from "convex/server"
import { v } from "convex/values"

/** The table the compute launcher keeps, which an organization's schema spreads: `defineSchema({ ...computeLauncherTables })`. */
export const computeLauncherTables = {
  /**
   * Every worker the launcher started on the organization's compute connection: for a workflow's compute resource, or a
   * check of the connection (workflow and resource null). A worker's token is good only while its row is not ended.
   */
  computeLaunches: defineTable({
    /** The compute connector's worker id, `<pool>/<name>`. */
    worker: v.string(),
    /** The connector's own id of the connection it runs on, and the holder whose grants it runs under. */
    connection: v.string(),
    holder: v.string(),
    workflow: v.union(v.string(), v.null()),
    resource: v.union(v.string(), v.null()),
    state: v.union(v.literal("starting"), v.literal("running"), v.literal("ended")),
    startedAt: v.number(),
    /** Milliseconds since the epoch: the worker's deadline, which its token expires at. */
    deadline: v.number(),
    endedAt: v.optional(v.number()),
    /** How it ended: the connector's state (`succeeded`, `failed`, `timedOut`), `removed` by the launcher, or why it never started. */
    result: v.optional(v.string()),
    exitCode: v.optional(v.union(v.number(), v.null())),
  })
    .index("by_worker", ["worker"])
    .index("by_state", ["state"])
    .index("by_holder", ["holder"]),
}

/** Whether `device` (`compute:<worker id>`) names a worker the launcher started that has neither ended nor passed its deadline. */
export const isLaunchedWorkerLive = async (db: { query: (table: "computeLaunches") => any }, device: string): Promise<boolean> => {
  if (!device.startsWith("compute:")) return false
  const row = await db.query("computeLaunches").withIndex("by_worker", (q: any) => q.eq("worker", device.slice("compute:".length))).unique()
  return row !== null && row.state !== "ended" && row.deadline > Date.now()
}
