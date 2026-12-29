import { componentsGeneric } from "convex/server";
import { teamAuth, workflowFunctions } from "jive-abstract-organization/app/index.js";
import { connectors, organization, workflowNames } from "./installed";
import { workflows } from "./installedWorkflows";
import { organizationDefinition } from "./organizationDefinition";

/**
 * The functions over the organization's workflows: registering them, giving out their work, binding their resources to
 * its connectors' connections, reading them and handing a task on to the workflow a sub-workflow step names. Each deploy
 * runs `register` after its push. Organization access tokens open the app functions. `resourceOfRun` and `callResource`
 * are what a worker's `resourceCall` reaches a connector through, for a step's declared resource. The deploy reads each
 * pinned binding's immutable id from its connector through `bindingImmutableIds` before it binds. The definitions come
 * from `installedWorkflows.ts`, and the names `convex.config.ts` installed components under from `installed.ts`; a
 * definition naming another workflow than those is refused.
 */
export const {
  list,
  requirements,
  checkNeeds,
  bind,
  unbind,
  register,
  registerOne,
  remove,
  setBudgets,
  provisionResource,
  bindResource,
  unbindResource,
  unboundResources,
  resourceRequirements,
  createTask,
  timerTurnDue,
  moveToFront,
  requeueTask,
  setTaskFields,
  task,
  counts,
  modelGroups,
  installedWorkflows,
  tasksAt,
  stepStats,
  workflow,
  budgets,
  spendingLimit,
  recordSpendingReading,
  take,
  complete,
  findTasks,
  prune,
  stepRuns,
  fail,
  heartbeat,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
  emitStepTelemetry,
  sweepSubWorkflowTasks,
  resourceOfRun,
  callResource,
  bindingImmutableIds,
} = workflowFunctions(
  {
    workflowNames,
    workflows,
    components: componentsGeneric(),
    connectors: { organization, installed: connectors },
    // The models a workflow's own workers bring, by its name, and where machines launched for a workflow are recorded: none yet.
    workerModelResources: {},
    otherUses: [],
  },
  teamAuth(organizationDefinition.policy),
);
