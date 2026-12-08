import { internal } from "./_generated/api"
import { workerFunctions, type WorkerAccessInput } from "../../app/worker-access/index"

const workflows = internal.workflows as any

/** The organization the tests' tokens are for. */
export const access: WorkerAccessInput = {
  organization: "fixture",
  module: "workers",
  workflows: {
    take: workflows.take, complete: workflows.complete, fail: workflows.fail, heartbeat: workflows.heartbeat, findTasks: workflows.findTasks,
    budgets: workflows.budgets, createTask: workflows.createTask, workflow: workflows.workflow, task: workflows.task, callResource: workflows.callResource,
  },
  feedback: {
    workflow: "skillRefinement", textFile: "item.md", earlierTriesFile: "earlier-tries.md",
    fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
  },
}

const functions = workerFunctions(access)
export const { take, complete, fail, heartbeat, findTasks, budgets, resourceCall, runAllowed, fileAllowed, recordFile, recordFeedback, forgetFile } = functions
