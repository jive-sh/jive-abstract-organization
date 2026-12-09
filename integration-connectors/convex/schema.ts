import { defineSchema } from "convex/server"
import { pipelineArchiveTables, resourceTables, workflowAdmissionTables } from "../../app/index"

export default defineSchema({ ...resourceTables, ...pipelineArchiveTables, ...workflowAdmissionTables })
