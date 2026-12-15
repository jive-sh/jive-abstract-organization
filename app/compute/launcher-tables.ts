import { type EndedResourceUse, type ResourceUseRecords, workflowHolder } from "../workflows/resources"

export { workflowHolder }

/** A legacy launch has no step. It keeps the original one-workflow scope until its deadline. */
export async function liveLaunch(db: { query: (table: "computeLaunches") => any }, device: string, workflows: ReadonlyArray<string>) {
  const row = await db.query("computeLaunches").withIndex("by_worker", (q: any) => q.eq("worker", device.slice("compute:".length))).unique()
  if (!row || workflows.length !== 1 || row.workflow !== workflows[0] || row.holder !== workflowHolder(row.workflow) ||
      row.state === "ended" || row.result !== undefined || row.deadline <= Date.now()) return null
  return row
}

/** How a launched machine ended that says nothing about its resource: the launcher removed it, or it exited cleanly. */
const NEUTRAL_ENDS: ReadonlySet<string> = new Set(["removed", "succeeded"])

/**
 * The launcher's record of uses of a workflow's compute resource, for `workflowFunctions`' `otherUses`: the newest
 * machine started for it that ended in a way that means the resource failed (never started, failed, timed out, past its
 * deadline, missing at the connector). A machine that worked shows in the step runs it took, so it is no use here.
 */
export const machineLaunchUses: ResourceUseRecords = {
  latest: async (ctx: any, input) => {
    const rows: ReadonlyArray<any> = await ctx.db.query("computeLaunches").withIndex("by_holder", (q: any) => q.eq("holder", workflowHolder(input.workflow))).collect()
    let latest: EndedResourceUse | null = null
    for (const row of rows) {
      if (row.resource !== input.resource || row.state !== "ended" || row.endedAt === undefined || NEUTRAL_ENDS.has(row.result ?? "")) continue
      if (latest !== null && row.endedAt <= latest.at) continue
      const exit = row.exitCode === undefined || row.exitCode === null ? "" : ` (exit ${row.exitCode})`
      latest = { status: "failed", at: row.endedAt, by: "machine", name: row.worker, reason: `${row.result ?? "unknown"}${exit}` }
    }
    return latest
  },
}
