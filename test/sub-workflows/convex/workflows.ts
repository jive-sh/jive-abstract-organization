import { componentsGeneric } from "convex/server";
import { workflowFunctions } from "../../../app/workflows/functions";
import { answerQuestion, askEach, delegate, timed, timedWithResource } from "../definitions";

/** The organization's `workflows` module, as the template exports it, over a child workflow and two parents of it. */
export const {
  register,
  registerOne,
  emitStepTelemetry,
  createTask,
  setTaskFields,
  requeueTask,
  task,
  tasksAt,
  take,
  complete,
  startSubWorkflowTasks,
  subWorkflowTaskEnded,
  sweepSubWorkflowTasks,
  timerTurnDue,
} = workflowFunctions({
  workflowNames: ["answerQuestion", "delegate", "askEach", "timed", "timedWithResource"],
  workflows: [answerQuestion, delegate, askEach, timed, timedWithResource],
  components: componentsGeneric(),
  workerModelResources: {},
  otherUses: [],
  connectors: { organization: "acme", installed: [] },
});
