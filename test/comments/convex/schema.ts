import { commentTables, resourceTables, workerTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import { defineSchema } from "convex/server";

/** An organization that installs the comments and no proposals: it has no `workflowProposals` table. */
export default defineSchema({ ...resourceTables, ...workerTables, ...commentTables, ...workflowAdmissionTables });
