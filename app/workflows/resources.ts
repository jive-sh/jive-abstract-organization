import {
  defineTable,
  type DataModelFromSchemaDefinition,
  type GenericDatabaseReader,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { boundResourceValidator, resourceDeclarationValidator, type BoundResource, type computeLauncherTables } from "@jive-sh/workflow-platform";
import type { InventoryReader, InventoryWriter } from "../connectors/inventory";
import { modelReport } from "./model-offers";

export const resourceBindingArgs = {
  workflow: v.string(),
  resource: v.string(),
  connection: v.string(),
  instance: v.string(),
};
export const resourceBindingValidator = v.object({ ...resourceBindingArgs, immutableId: v.optional(v.string()) });
export type ResourceBinding = Infer<typeof resourceBindingValidator>;

/**
 * The table that holds what each declared resource is bound to, which the organization's `schema.ts` spreads in. Only
 * the organization writes it, through its internal workflow functions. The connections a binding names are read from
 * the organization's own connectors (`ConnectorInventory`), never copied here.
 */
export const resourceTables = {
  computePreparation: defineTable({ organization: v.string(), mount: v.string(), active: v.boolean(), workerScopedPool: v.optional(v.string()) }),
  /** A run's selected account. An ended run's slot is reused on the next take for this binding. */
  modelRunClaims: defineTable({
    workflow: v.string(),
    run: v.string(),
    resource: v.string(),
    binding: boundResourceValidator,
    model: v.optional(v.string()),
    connection: v.string(),
    instance: v.string(),
  })
    .index("by_workflow_run", ["workflow", "run"])
    .index("by_account", ["connection", "instance"]),
  workerModelReports: defineTable({ ...modelReport.fields, expiresAt: v.number() }).index("by_workflow_account", ["workflow", "account"]),
  resourceBindings: defineTable({
    workflow: v.string(),
    resource: v.string(),
    connection: v.string(),
    /** What the workflow declared when it was bound. A declaration changed since leaves the resource unbound. */
    provider: v.string(),
    type: v.string(),
    instance: v.string(),
    immutableId: resourceBindingValidator.fields.immutableId,
  })
    .index("by_workflow_resource", ["workflow", "resource"])
    .index("by_provider_workflow", ["provider", "workflow"])
    .index("by_provider_type", ["provider", "type"])
    .index("by_connection", ["connection"]),
};

/** A declared resource a workflow cannot start without, and why it counts as unbound. */
export const unboundResourceValidator = v.object({ workflow: v.string(), resource: v.string(), reason: v.string() });
export type UnboundResource = Infer<typeof unboundResourceValidator>;

/**
 * The latest use of a bound resource that ended, by the time it ended: a run of a step whose access names the resource,
 * or a machine the compute launcher started for it. `worked` is a step run that reached an end state; `failed` is a step
 * run that failed, or a machine that never started, failed, timed out or vanished. `unused` is a resource no such record
 * names yet. A use still under way counts once it ends.
 */
export const resourceUseValidator = v.union(
  v.object({ status: v.literal("worked"), at: v.number(), step: v.string(), endState: v.string() }),
  v.object({ status: v.literal("failed"), at: v.number(), by: v.union(v.literal("step"), v.literal("machine")), name: v.string(), reason: v.string() }),
  v.object({ status: v.literal("unused") }),
);
export type ResourceUse = Infer<typeof resourceUseValidator>;
export type EndedResourceUse = Exclude<ResourceUse, { status: "unused" }>;

const requirement = { name: v.string(), ...resourceDeclarationValidator.fields };
/** A requirement as a member reads it: a bound one also says how its latest use ended. */
export const resourceRequirementWithUseValidator = v.union(
  v.object({ ...requirement, status: v.literal("bound"), binding: boundResourceValidator, use: resourceUseValidator }),
  v.object({ ...requirement, status: v.literal("unbound"), reason: v.string() }),
);
export type ResourceRequirementWithUse = Infer<typeof resourceRequirementWithUseValidator>;
/** A requirement and whether it is met, without its latest use, which starting work never reads. */
export type ResourceRequirement =
  Extract<ResourceRequirementWithUse, { status: "unbound" }> | Omit<Extract<ResourceRequirementWithUse, { status: "bound" }>, "use">;

export type ResourceDataModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof resourceTables & typeof computeLauncherTables, true>>;
/** What the resources are read through. Only `query` of the database, so a server with more tables than these gives its own. */
export type Reads = Pick<GenericQueryCtx<ResourceDataModel>, "runQuery"> &
  InventoryReader & { readonly db: Pick<GenericDatabaseReader<ResourceDataModel>, "query"> };
export type Writes = Pick<GenericMutationCtx<ResourceDataModel>, "db" | "runQuery"> & InventoryReader & InventoryWriter;
/** What a step's resources are bound to, by the names it declares them under. */
export type Bindings = Readonly<Record<string, BoundResource>>;

/** The holder a workflow's grants name at its connectors: what its runs and its launcher's machines act as. */
export const workflowHolder = (workflow: string): string => `workflow:${workflow}`;
