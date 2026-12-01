import { defineSchema } from "convex/server"
import { workerTables } from "../../src/worker-access/index"

export default defineSchema({ ...workerTables })
