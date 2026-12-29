import { componentsGeneric } from "convex/server";
import { workflowFunctions } from "../../app/index";
import { workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";

export const {
  register,
  registerOne,
  emitStepTelemetry,
  createTask,
  take,
  complete,
  installedWorkflows,
  budgets,
  task,
  spendingLimit,
  recordSpendingReading,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
} = workflowFunctions({
  workflowNames,
  workflows,
  components: componentsGeneric(),
  connectors: { organization: "integration", installed: [] },
  workerModelResources: {},
  otherUses: [],
});
