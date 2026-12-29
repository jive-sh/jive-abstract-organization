import { componentsGeneric } from "convex/server";
import { workflowFunctions } from "../../../app/workflows/functions";
import { commentAnswering, reviewing } from "../definitions";

/** The organization's `workflows` module, over the workflow that answers comments and another one. */
export const { register, registerOne, emitStepTelemetry, createTask, take, complete, fail, heartbeat, findTasks, budgets, workflow, task } = workflowFunctions({
  workflowNames: ["commentAnswering", "reviewing"],
  workflows: [commentAnswering, reviewing],
  components: componentsGeneric(),
  workerModelResources: {},
  otherUses: [],
  connectors: { organization: "acme", installed: [] },
});
