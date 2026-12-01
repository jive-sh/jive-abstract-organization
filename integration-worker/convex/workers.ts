import { components } from "./_generated/api"
import { workerFunctions, type WorkerAccessInput } from "../../src/worker-access/index"

const workforce = components.workforce.workforce as any

/** The organization the tests' tokens are for. */
export const access: WorkerAccessInput = {
  organization: "fixture",
  module: "workers",
  workforce: {
    take: workforce.take, complete: workforce.complete, fail: workforce.fail, heartbeat: workforce.heartbeat, findTasks: workforce.findTasks,
    budgets: workforce.budgets, createTask: workforce.createTask, workflow: workforce.workflow, task: workforce.task,
  },
  feedback: {
    workflow: "skillRefinement", textFile: "item.md", earlierTriesFile: "earlier-tries.md",
    fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
  },
}

const functions = workerFunctions(access)
export const { take, complete, fail, heartbeat, findTasks, budgets, runAllowed, fileAllowed, recordFile, recordFeedback, forgetFile } = functions
