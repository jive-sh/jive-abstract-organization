import { defineSchema } from "convex/server";
import { resourceTables, spendingLimitTables, workflowAdmissionTables } from "../../app/index";

export default defineSchema({ ...resourceTables, ...spendingLimitTables, ...workflowAdmissionTables });
