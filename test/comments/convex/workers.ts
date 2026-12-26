import { Option } from "effect";
import { WORKER_ACCESS_DEFAULTS, workerFunctions } from "../../../app/worker-access";
import { workflowReferences } from "../../workflow-references";

/** The organization's `workers` module: a worker takes a run here, which records the device that took it. */
export const { take, fail } = workerFunctions({
  ...WORKER_ACCESS_DEFAULTS,
  maybeWorkerScopedPool: Option.none(),
  requirePackageVersionFor: [],
  organization: "acme",
  module: "workers",
  workflows: workflowReferences,
});
