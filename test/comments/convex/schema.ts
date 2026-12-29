import { commentTables, resourceTables, workerTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import { defineSchema } from "convex/server";
import { sessionSyncTables } from "../../../app/session-sync/tables";
import { teamTables } from "../../../app/teams/tables";

/** An organization that installs the comments and no proposals: it has no `workflowProposals` table. */
export default defineSchema({
  ...resourceTables,
  ...workerTables,
  ...commentTables,
  ...workflowAdmissionTables,
  ...sessionSyncTables,
  ...teamTables,
});
