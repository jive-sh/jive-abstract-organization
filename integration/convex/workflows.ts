import { componentsGeneric } from "convex/server"
import { workflowFunctions } from "../../app/index"
import { workflows } from "./installed"

export const {
  register, registerOne, createTask, take, complete, installedWorkflows, budgets, task, spendingLimit, recordSpendingReading, startSubWorkflowTasks, subWorkflowTaskEnded,
} = workflowFunctions({ workflows, components: componentsGeneric(), connectors: { organization: "integration", installed: [] } })
