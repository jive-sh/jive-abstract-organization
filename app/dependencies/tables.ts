import { defineTable, type DataModelFromSchemaDefinition, type SchemaDefinition } from "convex/server";
import { v, type Infer } from "convex/values";

/** One package an owner added, and the commit that added it. Big text is never stored: these are names and ids. */
export const additionValidator = v.object({
  package: v.string(),
  kind: v.union(v.literal("connector"), v.literal("workflow")),
  version: v.string(),
  commit: v.string(),
  repository: v.string(),
  addedBy: v.string(),
  addedAt: v.number(),
});
export type Addition = Infer<typeof additionValidator>;

const dispatchFields = { package: v.string(), version: v.string(), expectedHead: v.string() };
/** What a run of the organization's pipeline is asked to prepare a lockfile for: one package at one version, on one commit. */
export const dispatchValidator = v.object(dispatchFields);
/** What that run answers: the lockfile, and what it was made from (`findLockAnswer`). */
export const lockResultValidator = v.object({
  ...dispatchFields,
  manifest: v.string(),
  jiveSha256: v.string(),
  manifestSha256: v.string(),
  baseLockSha256: v.string(),
  lockfile: v.string(),
});
/** One such run, kept from its start until its answer is read or its time is up. */
export const lockRunValidator = v.object({
  runId: v.string(),
  source: v.object({ id: v.string(), immutableId: v.string(), ownerImmutableId: v.string(), branch: v.string() }),
  dispatch: dispatchValidator,
  expiresAt: v.number(),
});
export type LockRun = Infer<typeof lockRunValidator>;

export const dependencyTables = {
  dependencyLockRuns: defineTable({ ...lockRunValidator.fields, result: v.optional(lockResultValidator) }).index("by_run", ["runId"]),
  dependencyAdditions: defineTable(additionValidator.fields).index("by_package", ["package"]),
};
export type DependencyModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof dependencyTables, true>>;
