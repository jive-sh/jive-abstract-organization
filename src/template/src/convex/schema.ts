import { defineSchema } from "convex/server"
import { dependencyTables, organizationSshTables, resourceTables, spendingLimitTables, workflowAdmissionTables } from "jive-abstract-organization/app/index.js"

export default defineSchema({
  ...resourceTables, ...dependencyTables, ...spendingLimitTables, ...workflowAdmissionTables,
  ...organizationSshTables,
})
