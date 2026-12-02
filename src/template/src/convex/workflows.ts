import { componentsGeneric } from "convex/server"
import { workflowFunctions } from "jive-abstract-organization/app/index.js"
import { workflows } from "./installed"

/**
 * The functions over the organization's workflows: registering them, giving out their work, binding their resources and
 * reading them. Each deploy runs `register` after its push. Every one is internal, so only the deployment's own key
 * reaches it, and nobody without that key can call any function of this server.
 */
export const {
  register,
  remove,
  setBudgets,
  connectionCatalogRevision,
  disconnectConnection,
  setConnections,
  bindResource,
  unbindResource,
  unboundResources,
  createTask,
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
  take,
  complete,
  findTasks,
  prune,
  stepRuns,
  fail,
  heartbeat,
} = workflowFunctions({ workflows, components: componentsGeneric() })
