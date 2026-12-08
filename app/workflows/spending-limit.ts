import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { v } from "convex/values"
import { Option } from "effect"
import { SpendingLimit } from "@jive-sh/workflow-platform"

/**
 * THE ORGANIZATION'S SPENDING LIMIT (`@jive-sh/workflow-platform`'s `SpendingLimit`): one row, the limit an owner set,
 * the newest good reading of what the organization has spent, and the newest read that failed after it. The
 * organization's `schema.ts` spreads this table in. `take` reads it to hold back every agent step while the limit holds;
 * a member reads it, and an owner sets it, through `workflowViewFunctions`; whatever reads the spending records each
 * reading through the internal `recordSpendingReading`.
 */
export const spendingLimitTables = {
  spendingLimit: defineTable({
    limit: v.optional(SpendingLimit.spendingLimitSetValidator),
    reading: v.optional(SpendingLimit.spendingReadingValidator),
    failedSince: v.optional(SpendingLimit.spendingReadFailureValidator),
  }),
}

const spendingSchema = defineSchema(spendingLimitTables)
type DataModel = DataModelFromSchemaDefinition<typeof spendingSchema>
type Reads = Pick<GenericQueryCtx<DataModel>, "db">
type Writes = Pick<GenericMutationCtx<DataModel>, "db">

/** A reading to record: how much is spent, or why the read failed. */
export const spendingReadArgs = {
  read: v.union(
    v.object({ kind: v.literal("read"), reading: SpendingLimit.spendingReadingValidator }),
    v.object({ kind: v.literal("failed"), failure: SpendingLimit.spendingReadFailureValidator }),
  ),
}

const rowOf = (ctx: Reads) => ctx.db.query("spendingLimit").unique()

/** The limit against the newest good reading. Any context that can read the app's tables reads it. */
export const readSpendingLimit = async (ctx: Reads): Promise<SpendingLimit.SpendingLimitState> => {
  const row = await rowOf(ctx)
  return SpendingLimit.judgeSpending({
    limit: Option.fromNullishOr(row?.limit),
    reading: Option.fromNullishOr(row?.reading),
    failedSince: Option.fromNullishOr(row?.failedSince),
  })
}

/** Writes the one row: the fields given replace the stored ones, the rest stay. */
const writeRow = async (ctx: Writes, change: Partial<DataModel["spendingLimit"]["document"]>): Promise<void> => {
  const row = await rowOf(ctx)
  if (row === null) {
    await ctx.db.insert("spendingLimit", change)
    return
  }
  const { _id, _creationTime, ...kept } = row
  await ctx.db.replace(_id, { ...kept, ...change })
}

/** Sets the limit, as of `at` (unix milliseconds). The caller checks it first (`SpendingLimit.isValidSpendingLimit`). */
export const setSpendingLimit = (ctx: Writes, input: { readonly limit: number; readonly at: number }): Promise<void> =>
  writeRow(ctx, { limit: { limit: input.limit, setAt: input.at } })

/**
 * Records a reading. A good one replaces the last good one and clears any failure, so the limit judges it; a failed one
 * is kept beside the last good reading, which still decides, so a read that fails never lifts a hold. A reading or
 * failure older than the stored good reading changes nothing.
 */
export const recordSpendingReading = async (ctx: Writes, input: { readonly read: (typeof spendingReadArgs.read)["type"] }): Promise<void> => {
  const row = await rowOf(ctx)
  const at = input.read.kind === "read" ? input.read.reading.readAt : input.read.failure.at
  if (row !== null && row.reading !== undefined && row.reading.readAt > at) return
  if (input.read.kind === "failed") return writeRow(ctx, { failedSince: input.read.failure })
  if (row === null) {
    await ctx.db.insert("spendingLimit", { reading: input.read.reading })
    return
  }
  const { _id, _creationTime, failedSince: _cleared, ...kept } = row
  await ctx.db.replace(_id, { ...kept, reading: input.read.reading })
}
