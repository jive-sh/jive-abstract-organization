import { componentsGeneric } from "convex/server"
import { issuerMembership, taskOperatorFunctions, workflowFunctions } from "jive-abstract-organization/app/index.js"
import { connectors, organization, workflowNames } from "./installed"
import { workflows } from "./installedWorkflows"

const installation = { workflowNames, workflows, components: componentsGeneric(), connectors: { organization, installed: connectors } }

// Proposal. The organization must explicitly configure a policy for each supported task operation.
export const { writeTask, recordTaskCheck, applyTaskWrite } = taskOperatorFunctions({
  ...installation, membership: issuerMembership(),
})

/**
 * The functions over the organization's workflows: registering them, giving out their work, binding their resources to
 * its connectors' connections, reading them and handing a task on to the workflow a sub-workflow step names. Each deploy
 * runs `register` after its push. Organization access tokens open the app functions. `resourceOfRun` and `callResource`
 * are what a worker's `resourceCall` reaches a connector through, for a step's declared resource. The definitions come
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
  sweepSubWorkflowTasks,
  resourceOfRun,
  callResource,
} = workflowFunctions(installation)
