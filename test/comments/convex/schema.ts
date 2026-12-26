import { defineSchema } from "convex/server";
import { commentTables } from "../../../app/comments/tables";
import { workerTables } from "../../../app/worker-access/tables";
import { resourceTables } from "../../../app/workflows/resources";
import { workflowAdmissionTables } from "../../../app/workflows/admission";

/** An organization that installs the comments and no proposals: it has no `workflowProposals` table. */
export default defineSchema({ ...resourceTables, ...workerTables, ...commentTables, ...workflowAdmissionTables });
