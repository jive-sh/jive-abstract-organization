import { defineSchema } from "convex/server"
import { resourceTables } from "../../../app/workflows/resources"

/** The tables `workflowFunctions` reads: what each declared resource is bound to. */
export default defineSchema({ ...resourceTables })
