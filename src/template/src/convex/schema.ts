import { defineSchema } from "convex/server"
import {
  dependencyTables, organizationSshTables, repositoryAccountTables, resourceTables, spendingLimitTables, taskOperatorTables, workflowAdmissionTables,
} from "jive-abstract-organization/app/index.js"

export default defineSchema({
  ...resourceTables, ...dependencyTables, ...spendingLimitTables, ...workflowAdmissionTables,
  ...organizationSshTables, ...repositoryAccountTables, ...taskOperatorTables,
})
