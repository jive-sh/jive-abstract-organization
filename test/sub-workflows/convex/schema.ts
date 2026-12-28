import { defineSchema } from "convex/server";
import { sessionSyncTables } from "../../../app/session-sync/tables";
import { teamTables } from "../../../app/teams/tables";
import { resourceTables } from "../../../app/workflows/resources";
import { workflowAdmissionTables } from "../../../app/workflows/admission";

/** The tables `workflowFunctions` reads: what each declared resource is bound to. */
export default defineSchema({ ...resourceTables, ...workflowAdmissionTables, ...sessionSyncTables, ...teamTables });
