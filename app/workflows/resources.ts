import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { boundResourceValidator, resourceDeclarationValidator, type BoundResource, type ResourceDeclaration } from "@jive-sh/workflow-platform"
import type { ConnectorInventory, InventoryReader } from "../connectors/inventory"
import type { InstalledWorkflow } from "./functions"

export const resourceBindingArgs = {
  workflow: v.string(), resource: v.string(), connection: v.string(), instance: v.string(),
}
const resourceBindingValidator = v.object(resourceBindingArgs)
type ResourceBinding = Infer<typeof resourceBindingValidator>

/**
 * The table that holds what each declared resource is bound to, which the organization's `schema.ts` spreads in. Only
 * the organization writes it, through its internal workflow functions. The connections a binding names are read from
 * the organization's own connectors (`ConnectorInventory`), never copied here.
 */
export const resourceTables = {
  resourceBindings: defineTable({
    workflow: v.string(),
    resource: v.string(),
    connection: v.string(),
    /** What the workflow declared when it was bound. A declaration changed since leaves the resource unbound. */
    provider: v.string(),
    type: v.string(),
    instance: v.string(),
  }).index("by_workflow_resource", ["workflow", "resource"]),
}

/** A declared resource a workflow cannot start without, and why it counts as unbound. */
export const unboundResourceValidator = v.object({ workflow: v.string(), resource: v.string(), reason: v.string() })
export type UnboundResource = Infer<typeof unboundResourceValidator>

const requirement = { name: v.string(), ...resourceDeclarationValidator.fields }
export const resourceRequirementValidator = v.union(
  v.object({ ...requirement, status: v.literal("bound"), binding: boundResourceValidator }),
  v.object({ ...requirement, status: v.literal("unbound"), reason: v.string() }),
)
type ResourceRequirement = Infer<typeof resourceRequirementValidator>

const resourceSchema = defineSchema(resourceTables)
type DataModel = DataModelFromSchemaDefinition<typeof resourceSchema>
type Reads = Pick<GenericQueryCtx<DataModel>, "db"> & InventoryReader
type Writes = Pick<GenericMutationCtx<DataModel>, "db"> & InventoryReader

const inWords = (resource: ResourceDeclaration) => `${resource.provider} ${resource.type}`

/**
 * Which resources the organization's workflows depend on, and what the organization bound each to. `byName` is every
 * installed workflow; `inventory` reads the organization's connections from its own connectors when a binding is
 * checked, so a connection made or ended since the deploy counts at once. Nothing here reads a table or a connector for
 * a workflow that depends on no resource.
 */
export class OrganizationResources {
  constructor(
    private readonly byName: ReadonlyMap<string, InstalledWorkflow>,
    private readonly inventory: ConnectorInventory,
  ) {}

  private declaredBy(workflow: string): ReadonlyArray<readonly [string, ResourceDeclaration]> {
    return Object.entries(this.byName.get(workflow)?.definition.graph.resources ?? {})
  }

  private async bindingOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string }) {
    return ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", input.workflow).eq("resource", input.resource))
      .unique()
  }


  /** What `resource` is bound to now, or why it counts as unbound. */
  private async stateOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string; readonly declared: ResourceDeclaration }): Promise<{ readonly bound: BoundResource } | { readonly reason: string }> {
    const binding = await this.bindingOf(ctx, input)
    if (binding === null) return { reason: "the organization bound it to nothing" }
    if (binding.provider !== input.declared.provider || binding.type !== input.declared.type) {
      return { reason: `it is bound as a ${inWords(binding)}, and the workflow now declares a ${inWords(input.declared)}` }
    }
    const connection = await this.inventory.connection(ctx, binding.connection)
    if (connection === null) return { reason: `its connection ${binding.connection} is no longer one of the organization's` }
    if (!connection.types.some((type) => type.provider === input.declared.provider && type.type === input.declared.type)) {
      return { reason: `its connection ${binding.connection} (${connection.system}) no longer provides a ${inWords(input.declared)}` }
    }
    return { bound: { connection: binding.connection, provider: binding.provider, type: binding.type, instance: binding.instance } }
  }

  private async unboundAmong(ctx: Reads, workflows: Iterable<string>): Promise<ReadonlyArray<UnboundResource>> {
    const unbound: Array<UnboundResource> = []
    for (const workflow of workflows) {
      for (const state of await this.requirementsFor(ctx, workflow)) {
        if (state.status === "unbound") unbound.push({ workflow, resource: state.name, reason: state.reason })
      }
    }
    return unbound
  }

  /** The requirements of an installed workflow and whether its local bindings still meet them. */
  async requirementsFor(ctx: Reads, workflow: string): Promise<ResourceRequirement[]> {
    const requirements: ResourceRequirement[] = []
    for (const [name, declared] of this.declaredBy(workflow)) {
      const state = await this.stateOf(ctx, { workflow, resource: name, declared })
      requirements.push("bound" in state
        ? { name, ...declared, status: "bound", binding: state.bound }
        : { name, ...declared, status: "unbound", reason: state.reason })
    }
    return requirements
  }

  /** Every unbound resource of the organization's workflows. */
  unbound(ctx: Reads): Promise<ReadonlyArray<UnboundResource>> {
    return this.unboundAmong(ctx, this.byName.keys())
  }

  /** The unbound resources `workflow` can't start without. */
  unboundFor(ctx: Reads, workflow: string): Promise<ReadonlyArray<UnboundResource>> {
    return this.unboundAmong(ctx, [workflow])
  }

  /** Refuses to start anything in `workflow` while a resource it depends on is unbound, naming each. */
  async refuseUnbound(ctx: Reads, workflow: string): Promise<void> {
    const unbound = await this.unboundFor(ctx, workflow)
    if (unbound.length === 0) return
    throw new ConvexError({
      tag: "ResourceUnbound",
      message: `${workflow} starts nothing: ${unbound.map((one) => `resource ${one.resource} of ${one.workflow} is unbound (${one.reason})`).join("; ")}`,
    })
  }

  /** The bound resources a step's access names, or undefined for a step that names none. */
  async boundFor(ctx: Reads, input: { readonly workflow: string; readonly step: string }): Promise<Readonly<Record<string, BoundResource>> | undefined> {
    const step = this.byName.get(input.workflow)?.definition.graph.steps.find((candidate) => candidate.id === input.step)
    const names = step?.access?.resources ?? []
    if (names.length === 0) return undefined
    const bound: Record<string, BoundResource> = {}
    for (const [resource, declared] of this.declaredBy(input.workflow)) {
      if (!names.includes(resource)) continue
      const state = await this.stateOf(ctx, { workflow: input.workflow, resource, declared })
      if ("bound" in state) bound[resource] = state.bound
    }
    return bound
  }

  private declared(input: { readonly workflow: string; readonly resource: string }): ResourceDeclaration {
    if (!this.byName.has(input.workflow)) throw new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${input.workflow} is not installed in this organization` })
    const declared = this.declaredBy(input.workflow).find(([name]) => name === input.resource)
    if (declared === undefined) throw new ConvexError({ tag: "ResourceNotDeclared", message: `${input.workflow} declares no resource ${input.resource}` })
    return declared[1]
  }

  /** Binds a declared resource to one resource of one of the organization's connections, replacing what it was bound to. */
  async bind(ctx: Writes, input: ResourceBinding): Promise<void> {
    const declared = this.declared(input)
    const what = `resource ${input.resource} of ${input.workflow}`
    const connection = await this.inventory.connection(ctx, input.connection)
    if (connection === null) {
      throw new ConvexError({ tag: "ConnectionNotTheOrganizations", message: `${what} can't be bound: ${input.connection} is not one of the organization's connections` })
    }
    if (!connection.types.some((type) => type.provider === declared.provider && type.type === declared.type)) {
      const provides = connection.types.length === 0 ? "nothing" : connection.types.map(inWords).join(", ")
      throw new ConvexError({ tag: "ResourceTypeMismatch", message: `${what} is a ${inWords(declared)}, and ${input.connection} (${connection.system}) provides ${provides}` })
    }
    if (input.instance.trim() === "" || input.instance === "*") {
      throw new ConvexError({ tag: "ResourceInstanceInvalid", message: `${what} is bound to one resource, named by its id, never to ${input.instance === "*" ? "every one" : "none"}` })
    }
    const row = { ...input, provider: declared.provider, type: declared.type }
    const existing = await this.bindingOf(ctx, input)
    if (existing === null) await ctx.db.insert("resourceBindings", row)
    else await ctx.db.replace(existing._id, row)
  }

  /** Takes a binding away, declared still or not, so one left from a removed declaration can go too. */
  async unbind(ctx: Writes, input: { readonly workflow: string; readonly resource: string }): Promise<void> {
    const existing = await this.bindingOf(ctx, input)
    if (existing !== null) await ctx.db.delete(existing._id)
  }
}
