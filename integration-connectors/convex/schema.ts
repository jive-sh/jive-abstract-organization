import { defineSchema } from "convex/server"
import { pipelineArchiveTables, repositoryAccountTables, resourceTables, workflowAdmissionTables } from "../../app/index"

export default defineSchema({ ...resourceTables, ...pipelineArchiveTables, ...repositoryAccountTables, ...workflowAdmissionTables })
