import { ConvexError } from "convex/values"
import { Option } from "effect"
import { findLiveLaunch } from "../compute/launcher-tables"
import { REFUSED, refuseWorkflow, workerOf, type Worker, type WorkerPurpose } from "./claims"
import { ownIssuerOfServer } from "./organization-tokens"

/** What the checks read: the caller's identity and the organization's tables. */
export type WorkerCtx = { readonly db: any; readonly auth: { getUserIdentity(): Promise<Record<string, unknown> | null> } }

/** A run as `workerRuns` records it when a device takes it. */
export interface WorkerRun {
  readonly run: string
  readonly device: string
  readonly workflow: string
  readonly step: string
  readonly task: string
}

/**
 * The two checks every function a worker calls makes before it reads or writes anything: who the token names
 * (`worker`), and that the run it names is one this device took (`ownRun`). `workerFunctions` and the worker functions
 * of `workflowCommentFunctions` both use these, so a worker is let in by one rule.
 */
export const workerChecks = (input: { readonly organization: string }) => {
  /**
   * The worker the call's token names. A token this server signed names a compute worker its launcher started, and is
   * refused once that worker has ended or been removed, whatever its expiry says.
   */
  const worker = async (ctx: WorkerCtx, purpose: WorkerPurpose): Promise<Worker> => {
    const who = workerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization: input.organization, purpose, maybeOwnIssuer: ownIssuerOfServer() })
    if (who.issuedBy === "organization" && who.device.startsWith("compute:")) {
      const maybeLaunch = await findLiveLaunch(ctx.db, who.device, who.workflows)
      if (Option.isNone(maybeLaunch) || (maybeLaunch.value.receipt && maybeLaunch.value.receipt.organization !== input.organization)) throw new ConvexError({ tag: "WorkerRefused", message: REFUSED })
    }
    return who
  }

  /** The run's row when this device took it, or a refusal: a run without a row is refused too. */
  const ownRun = async (ctx: WorkerCtx, who: Worker, run: string): Promise<WorkerRun> => {
    const row = await ctx.db.query("workerRuns").withIndex("by_run", (q: any) => q.eq("run", run)).unique()
    if (row === null || row.device !== who.device) throw new ConvexError({ tag: "RunNotYours", message: "that run isn't this device's" })
    refuseWorkflow(who, row.workflow)
    return row
  }

  return { worker, ownRun }
}
