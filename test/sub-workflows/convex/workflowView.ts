import { componentsGeneric } from "convex/server";
import { workflowViewFunctions } from "../../../app/workflows/functions";
import { answerQuestion, askEach, delegate, timed, timedWithResource } from "../definitions";

export const { list, activityRuntime, workflowPause, setWorkflowPause } = workflowViewFunctions({
  organization: "acme",
  workflows: [answerQuestion, delegate, askEach, timed, timedWithResource],
  components: componentsGeneric(),
});
