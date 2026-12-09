import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { v } from "convex/values"

export const workflowAdmissionTables = {
  workflowAdmission: defineTable({ paused: v.boolean() }),
}

const admissionSchema = defineSchema(workflowAdmissionTables)
type DataModel = DataModelFromSchemaDefinition<typeof admissionSchema>
type Reads = Pick<GenericQueryCtx<DataModel>, "db">
type Writes = Pick<GenericMutationCtx<DataModel>, "db">
const rowOf = (ctx: Reads) => ctx.db.query("workflowAdmission").unique()

export const workflowsPaused = async (ctx: Reads): Promise<boolean> => (await rowOf(ctx))?.paused === true

export const writeWorkflowPause = async (ctx: Writes, paused: boolean): Promise<void> => {
  const row = await rowOf(ctx)
  if (paused === (row?.paused === true)) return
  if (row === null) await ctx.db.insert("workflowAdmission", { paused })
  else await ctx.db.patch(row._id, { paused })
}
