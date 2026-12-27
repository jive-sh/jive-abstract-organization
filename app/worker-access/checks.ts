import type { Auth, DataModelFromSchemaDefinition, QueryInitializer, SchemaDefinition } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import type { LauncherModel } from "@jive-sh/workflow-platform";
import { findLiveLaunch, type LaunchReader } from "../compute/launcher-tables";
import { REFUSED, refuseWorkflow, workerOf, type Worker, type WorkerPurpose } from "./claims";
import { ownIssuerOfServer } from "./own-issuer";
import type { workerTables } from "./tables";

type WorkerTables = DataModelFromSchemaDefinition<SchemaDefinition<typeof workerTables, true>>;
/** The tables the worker functions keep, and the launcher's record of the compute workers it started. */
export type WorkerModel = WorkerTables & Pick<LauncherModel, "computeLaunches">;

/** What the checks read: the caller's identity, the runs devices took, and the compute workers that were started. */
export interface WorkerCtx {
  readonly auth: Auth;
  readonly db: LaunchReader & { query(table: "workerRuns"): QueryInitializer<WorkerTables["workerRuns"]> };
}

/** A run as `workerRuns` records it when a device takes it. */
export interface WorkerRun {
  readonly run: string;
  readonly device: string;
  readonly workflow: string;
  readonly step: string;
  readonly task: string;
}

/** Whether a worker is a machine the organization's launcher started, by the device its token names. */
export const isComputeWorker = ({ device }: Worker): boolean => device.startsWith("compute:");

/**
 * The two checks every function a worker calls makes before it reads or writes anything: who the token names
 * (`worker`), and that the run it names is one this device took (`ownRun`). `workerFunctions` and the worker functions
 * of `workflowCommentFunctions` both use these, so a worker is let in by one rule.
 */
export const workerChecks = ({ organization }: { readonly organization: string }) => {
  /**
   * The worker the call's token names. A token this server signed names a compute worker its launcher started, and is
   * refused once that worker has ended or been removed, whatever its expiry says.
   */
  const worker = async (ctx: WorkerCtx, purpose: WorkerPurpose): Promise<Worker> => {
    const who = workerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization, purpose, maybeOwnIssuer: ownIssuerOfServer() });
    if (who.issuedBy === "organization" && isComputeWorker(who)) {
      const isAnothers = (maybeOwner: Option.Option<string>) => Option.exists(maybeOwner, (owner) => owner !== organization);
      const maybeLaunch = Option.filter(
        await findLiveLaunch(ctx.db, who.device, who.workflows),
        (launch) => !isAnothers(Option.map(Option.fromUndefinedOr(launch.receipt), (receipt) => receipt.organization)),
      );
      if (Option.isNone(maybeLaunch)) throw new ConvexError({ tag: "WorkerRefused", message: REFUSED });
    }
    return who;
  };

  /** The run's row when this device took it, or a refusal: a run without a row is refused too. */
  const ownRun = async (ctx: WorkerCtx, who: Worker, run: string): Promise<WorkerRun> => {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("workerRuns")
        .withIndex("by_run", (q) => q.eq("run", run))
        .unique(),
    );
    const taken = Option.getOrThrowWith(
      Option.filter(maybeRow, ({ device }) => device === who.device),
      () => new ConvexError({ tag: "RunNotYours", message: "that run isn't this device's" }),
    );
    refuseWorkflow(who, taken.workflow);
    return taken;
  };

  return { worker, ownRun };
};
