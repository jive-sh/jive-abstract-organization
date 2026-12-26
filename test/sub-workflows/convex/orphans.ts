import { componentsGeneric } from "convex/server";
import { workflowFunctions } from "../../../app/workflows/functions";
import { delegateToMissing } from "../definitions";

/** An organization whose one workflow has a sub-workflow step naming a workflow it does not install. */
export const { register } = workflowFunctions({
  workflowNames: ["delegateToMissing"],
  workflows: [delegateToMissing],
  components: componentsGeneric(),
  workerModelResources: {},
  otherUses: [],
  connectors: { organization: "acme", installed: [] },
});
