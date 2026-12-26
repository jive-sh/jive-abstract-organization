import { defineSchema } from "convex/server"
import { keyTables, pipelineArchiveTables, resourceTables, workflowAdmissionTables } from "../../app/index"

export default defineSchema({ ...keyTables, ...resourceTables, ...pipelineArchiveTables, ...workflowAdmissionTables })
