import { componentsGeneric } from "convex/server"
import { workflowViewFunctions } from "../../../app/workflows/view"
import { answerQuestion, askEach, delegate, timed, timedWithResource } from "../definitions"

export const { list, workflow, counts, taskIds, tasksAt, task, workflowPause, setWorkflowPause } = workflowViewFunctions({
  organization: "acme",
  workflows: [answerQuestion, delegate, askEach, timed, timedWithResource],
  components: componentsGeneric(),
})
