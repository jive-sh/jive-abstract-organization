import { defineSchema } from "convex/server"
import { dependencyTables, keyTables, resourceTables, spendingLimitTables, workflowAdmissionTables } from "jive-abstract-organization/app/index.js"

/** What each resource its workflows declare is bound to, their dependencies, organization keys, and the organization's spending limit. */
export default defineSchema({ ...resourceTables, ...dependencyTables, ...spendingLimitTables, ...workflowAdmissionTables, ...keyTables })
