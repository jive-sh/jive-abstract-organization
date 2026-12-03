import { defineSchema } from "convex/server"
import { pipelineArchiveTables, resourceTables } from "../../app/index"

export default defineSchema({ ...resourceTables, ...pipelineArchiveTables })
