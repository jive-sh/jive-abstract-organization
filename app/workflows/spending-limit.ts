import { type DataModelFromSchemaDefinition, defineTable, type GenericDatabaseReader, type GenericMutationCtx, type SchemaDefinition } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";
import { SpendingLimit } from "@jive-sh/workflow-platform";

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
};

export type SpendingModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof spendingLimitTables, true>>;
/** Only `query` of the database, so a server with more tables than this one gives its own. */
interface Reads {
  readonly db: Pick<GenericDatabaseReader<SpendingModel>, "query">;
}
type Writes = Pick<GenericMutationCtx<SpendingModel>, "db">;

/** A reading to record: how much is spent, or why the read failed. */
export const spendingReadArgs = {
  read: v.union(
    v.object({ kind: v.literal("read"), reading: SpendingLimit.spendingReadingValidator }),
    v.object({ kind: v.literal("failed"), failure: SpendingLimit.spendingReadFailureValidator }),
  ),
};

const findRow = async (ctx: Reads) => Option.fromNullOr(await ctx.db.query("spendingLimit").withIndex("by_creation_time").unique());

/** The limit against the newest good reading. Any context that can read the app's tables reads it. */
export const readSpendingLimit = async (ctx: Reads): Promise<SpendingLimit.SpendingLimitState> => {
  const maybeRow = await findRow(ctx);
  return SpendingLimit.judgeSpending({
    limit: Option.flatMap(maybeRow, (row) => Option.fromUndefinedOr(row.limit)),
    reading: Option.flatMap(maybeRow, (row) => Option.fromUndefinedOr(row.reading)),
    failedSince: Option.flatMap(maybeRow, (row) => Option.fromUndefinedOr(row.failedSince)),
  });
};

type Kept = Omit<SpendingModel["spendingLimit"]["document"], "_id" | "_creationTime">;
/** Writes the one row, by what it held. A server that never wrote one held nothing. */
const writeRow = async (ctx: Writes, change: (kept: Kept) => Kept): Promise<void> => {
  await Option.match(await findRow(ctx), {
    onNone: () => ctx.db.insert("spendingLimit", change({})),
    onSome: ({ _id, _creationTime, ...kept }) => ctx.db.replace(_id, change(kept)),
  });
};

/** Sets the limit, as of `at` (unix milliseconds). The caller checks it first (`SpendingLimit.isValidSpendingLimit`). */
export const setSpendingLimit = (ctx: Writes, input: { readonly limit: number; readonly at: number }): Promise<void> =>
  writeRow(ctx, (kept) => ({ ...kept, limit: { limit: input.limit, setAt: input.at } }));

/**
 * Records a reading. A good one replaces the last good one and clears any failure, so the limit judges it; a failed one
 * is kept beside the last good reading, which still decides, so a read that fails never lifts a hold. A reading or
 * failure older than the stored good reading changes nothing.
 */
export const recordSpendingReading = async (ctx: Writes, input: { readonly read: (typeof spendingReadArgs.read)["type"] }): Promise<void> => {
  const { read } = input;
  const at = read.kind === "read" ? read.reading.readAt : read.failure.at;
  const isOlder = Option.exists(await findRow(ctx), (row) => Option.exists(Option.fromUndefinedOr(row.reading), ({ readAt }) => readAt > at));
  if (isOlder) return;
  await writeRow(
    ctx,
    read.kind === "failed" ? (kept) => ({ ...kept, failedSince: read.failure }) : ({ failedSince: _cleared, ...kept }) => ({ ...kept, reading: read.reading }),
  );
};
