import { defineSchema } from "convex/server"
import { commentTables } from "../../../app/comments/tables"
import { workerTables } from "../../../app/worker-access/tables"
import { workflowAdmissionTables } from "../../../app/workflows/admission"
import { proposalTables } from "../../../app/workflows/proposals"
import { resourceTables } from "../../../app/workflows/resources"

/** An organization that keeps proposals too. */
export default defineSchema({ ...resourceTables, ...workerTables, ...proposalTables, ...commentTables, ...workflowAdmissionTables })
