import { computeFunctions as platformComputeFunctions, type ComputeFunctionsInput } from "@jive-sh/workflow-platform";

export type { ComputeFunctionsInput };

/**
 * Organization wiring around `@jive-sh/workflow-platform`'s `computeFunctions`: exposes only the HTTP route a compute
 * worker reports its result on (`workerReportPath`, `workerReport`), routing stateless machine reports (`<pool>/<name>`)
 * to `launcherModule`'s `reportTaken`/`report` and legacy bound reports to the connector's `reports:report`. Compute
 * resource permissions live in organization code (not connector `grants` tables), so `compute:allow` is removed; workers
 * and filesystems run through session-only `connectors:on`.
 */
export const computeFunctions = (input: ComputeFunctionsInput) => {
  const { mount, system, components, launcherModule } = input;
  return platformComputeFunctions({ mount, system, components, launcherModule });
};
