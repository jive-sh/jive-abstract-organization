import { resourceTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import { defineSchema } from "convex/server";
import { sessionSyncTables } from "../../../app/session-sync/tables";
import { teamTables } from "../../../app/teams/tables";

/** The tables `workflowFunctions` reads: what each declared resource is bound to. */
export default defineSchema({
  ...resourceTables,
  ...workflowAdmissionTables,
  ...sessionSyncTables,
  ...teamTables,
});
