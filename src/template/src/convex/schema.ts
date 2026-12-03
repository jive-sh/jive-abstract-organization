import { defineSchema } from "convex/server"
import { dependencyTables, resourceTables } from "jive-abstract-organization/app/index.js"

/** The organization's connections, and what each resource its workflows declare is bound to. */
export default defineSchema({ ...resourceTables, ...dependencyTables })
