import { defineSchema } from "convex/server";
import { keyTables, resourceTables, workflowAdmissionTables } from "../../app/index";

export default defineSchema({ ...keyTables, ...resourceTables, ...workflowAdmissionTables });
