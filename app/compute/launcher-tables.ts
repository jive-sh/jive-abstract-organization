import type { QueryInitializer } from "convex/server";
import { Array, Option } from "effect";
import type { Launch, LauncherModel } from "@jive-sh/workflow-platform";
import { findNewest, type ResourceUseRecords } from "../workflows/resource-uses";
import { workflowHolder, type EndedResourceUse } from "../workflows/resources";

export { workflowHolder };

/** The one table a launch is read from, of whatever tables an app's schema has. */
export interface LaunchReader {
  query(table: "computeLaunches"): QueryInitializer<LauncherModel["computeLaunches"]>;
}

/**
 * The launch of a compute worker (`compute:<worker>`) that still runs for the one workflow its token names, or none. A
 * legacy launch has no step. It keeps the original one-workflow scope until its deadline.
 */
export const findLiveLaunch = async (db: LaunchReader, device: string, workflows: ReadonlyArray<string>): Promise<Option.Option<Launch>> => {
  const maybeRow = Option.fromNullOr(
    await db
      .query("computeLaunches")
      .withIndex("by_worker", (q) => q.eq("worker", device.slice("compute:".length)))
      .unique(),
  );
  const isFor = (maybeWorkflow: Option.Option<string>, holder: string) =>
    Option.exists(maybeWorkflow, (workflow) => workflows.length === 1 && workflows.includes(workflow) && holder === workflowHolder(workflow));
  return Option.filter(
    maybeRow,
    (launch) =>
      isFor(Option.fromNullOr(launch.workflow), launch.holder) &&
      launch.state !== "ended" &&
      Option.isNone(Option.fromUndefinedOr(launch.result)) &&
      launch.deadline > Date.now(),
  );
};

/** How a launched machine ended that says nothing about its resource: the launcher removed it, or it exited cleanly. */
const NEUTRAL_ENDS: ReadonlySet<string> = new Set(["removed", "succeeded"]);

/**
 * The launcher's record of uses of a workflow's compute resource, for `workflowFunctions`' `otherUses`: the newest
 * machine started for it that ended in a way that means the resource failed (never started, failed, timed out, past its
 * deadline, missing at the connector). A machine that worked shows in the step runs it took, so it is no use here.
 */
export const machineLaunchUses: ResourceUseRecords = {
  findLatest: async (ctx, { workflow, resource }) => {
    const launches = await ctx.db
      .query("computeLaunches")
      .withIndex("by_holder", (q) => q.eq("holder", workflowHolder(workflow)))
      .order("desc")
      .take(256);
    return findNewest(
      launches.flatMap((launch) => {
        if (!Option.contains(Option.fromUndefinedOr(launch.resource), resource) || launch.state !== "ended") return [];
        const maybeResult = Option.filter(Option.fromUndefinedOr(launch.result), (result) => !NEUTRAL_ENDS.has(result));
        if (Option.isNone(maybeResult) && Option.isSome(Option.fromUndefinedOr(launch.result))) return [];
        const exit = Option.match(Option.fromNullishOr(launch.exitCode), { onNone: () => "", onSome: (code) => ` (exit ${code})` });
        const reason = `${Option.getOrElse(maybeResult, () => "unknown")}${exit}`;
        return Array.fromOption(Option.fromUndefinedOr(launch.endedAt)).map((at): EndedResourceUse => ({
          status: "failed",
          at,
          by: "machine",
          name: launch.worker,
          reason,
        }));
      }),
    );
  },
};
