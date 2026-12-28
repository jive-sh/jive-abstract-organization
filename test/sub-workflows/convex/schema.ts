import { resourceTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import { defineSchema } from "convex/server";

/** The tables `workflowFunctions` reads: what each declared resource is bound to. */
export default defineSchema({ ...resourceTables, ...workflowAdmissionTables });
