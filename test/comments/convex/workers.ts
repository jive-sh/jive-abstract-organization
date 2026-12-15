import { makeFunctionReference } from "convex/server"
import { workerFunctions } from "../../../app/worker-access/functions"

const internal = (name: string) => makeFunctionReference<any>(`workflows:${name}`) as any

/** The organization's `workers` module: a worker takes a run here, which records the device that took it. */
export const { take, fail } = workerFunctions({
  organization: "acme",
  module: "workers",
  workflows: {
    take: internal("take"), complete: internal("complete"), fail: internal("fail"), heartbeat: internal("heartbeat"), findTasks: internal("findTasks"),
    budgets: internal("budgets"), createTask: internal("createTask"), workflow: internal("workflow"), task: internal("task"),
  },
})
