import { sessionSyncTables, teamTables } from "../../app/index";
import { defineSchema } from "convex/server";
import { keyTables, resourceTables, workflowAdmissionTables } from "../../app/index";

export default defineSchema({
  ...sessionSyncTables,
  ...teamTables,
  ...keyTables,
  ...resourceTables,
  ...workflowAdmissionTables,
});
