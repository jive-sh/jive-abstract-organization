import { type DataModelFromSchemaDefinition, defineTable, type GenericDatabaseReader, type GenericMutationCtx, type SchemaDefinition } from "convex/server";
import { v } from "convex/values";
import { Option } from "effect";

export const workflowAdmissionTables = {
  workflowAdmission: defineTable({ paused: v.boolean() }),
};

export type AdmissionModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof workflowAdmissionTables, true>>;
/** Only `query` of the database, so a server with more tables than this one gives its own. */
interface Reads {
  readonly db: Pick<GenericDatabaseReader<AdmissionModel>, "query">;
}
type Writes = Pick<GenericMutationCtx<AdmissionModel>, "db">;
const findRow = async (ctx: Reads) => Option.fromNullOr(await ctx.db.query("workflowAdmission").withIndex("by_creation_time").unique());

export const workflowsPaused = async (ctx: Reads): Promise<boolean> => Option.exists(await findRow(ctx), ({ paused }) => paused);

export const writeWorkflowPause = async (ctx: Writes, paused: boolean): Promise<void> => {
  const maybeRow = await findRow(ctx);
  if (paused === Option.exists(maybeRow, (row) => row.paused)) return;
  await Option.match(maybeRow, { onNone: () => ctx.db.insert("workflowAdmission", { paused }), onSome: ({ _id }) => ctx.db.patch(_id, { paused }) });
};
