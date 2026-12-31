import { componentsGeneric } from "convex/server";
import { workflowFunctions } from "../../app/index";
import { connectors, organization, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";

export const {
  register,
  registerOne,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
  bindResources,
  unboundResources,
  list,
  requirements,
  checkNeeds,
  bind,
  unbind,
} = workflowFunctions({
  workerModelResources: {},
  otherUses: [],
  workflowNames,
  workflows,
  components: componentsGeneric(),
  connectors: { organization, installed: connectors },
});
