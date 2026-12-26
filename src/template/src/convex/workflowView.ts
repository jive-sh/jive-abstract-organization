import { componentsGeneric } from "convex/server";
import { workflowViewFunctions } from "jive-abstract-organization/app/index.js";
import { organization } from "./installed";
import { workflows } from "./installedWorkflows";

export const {
  list,
  workflow,
  activityRuntime,
  counts,
  tasksAt,
  stepStats,
  stepRuns,
  task,
  setBudgets,
  setRunLimit,
  spendingLimit,
  setSpendingLimit,
  workflowPause,
  setWorkflowPause,
} = workflowViewFunctions({ organization, workflows, components: componentsGeneric() });
