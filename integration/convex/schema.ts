import { defineSchema } from "convex/server"
import { resourceTables, spendingLimitTables } from "../../app/index"

export default defineSchema({ ...resourceTables, ...spendingLimitTables })
