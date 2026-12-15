import { componentsGeneric } from "convex/server"
import { workflowViewFunctions } from "jive-abstract-organization/app/index.js"
import { organization } from "./organization"
import { workflows } from "./installedWorkflows"

// Export only member queries. The worker functions in workflows.ts stay internal.
export const { workflow, counts, taskIds, task } = workflowViewFunctions({
  organization,
  workflows,
  components: componentsGeneric(),
})
