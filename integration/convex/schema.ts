import { defineSchema } from "convex/server"
import { resourceTables } from "../../app/index"

export default defineSchema({ ...resourceTables })
