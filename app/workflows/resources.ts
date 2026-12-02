import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { resourceDeclarationValidator, type BoundResource, type ResourceDeclaration } from "@jive-sh/workflow-platform"
import type { InstalledWorkflow } from "./functions"

/** One of the organization's own connections, as Jive's server lists them, with what its connector provides. */
export const resourceConnectionValidator = v.object({
  connection: v.string(),
  system: v.string(),
  types: v.array(resourceDeclarationValidator),
})
export type ResourceConnection = Infer<typeof resourceConnectionValidator>

export const resourceBindingArgs = {
  workflow: v.string(), resource: v.string(), connection: v.string(), instance: v.string(),
}
const resourceBindingValidator = v.object(resourceBindingArgs)
export const resourceBindingsValidator = v.array(resourceBindingValidator)
type ResourceBinding = Infer<typeof resourceBindingValidator>

/**
 * The tables that hold the organization's connections and what each declared resource is bound to, which its
 * `schema.ts` spreads in. Only the organization writes them through its internal workflow functions.
 * The deploy hook uses the catalog tables even if no workflow currently declares a resource.
 */
export const resourceTables = {
  resourceConnections: defineTable(resourceConnectionValidator).index("by_connection", ["connection"]),
  resourceConnectionCatalog: defineTable({ revision: v.number() }),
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

const resourceSchema = defineSchema(resourceTables)
type DataModel = DataModelFromSchemaDefinition<typeof resourceSchema>
type Reads = Pick<GenericQueryCtx<DataModel>, "db">
type Writes = Pick<GenericMutationCtx<DataModel>, "db">

const inWords = (resource: ResourceDeclaration) => `${resource.provider} ${resource.type}`

/**
 * Which resources the organization's workflows depend on, and what the organization bound each to. `byName` is every
 * installed workflow. Nothing here reads a table for a workflow that depends on no resource.
 */
export class OrganizationResources {
  constructor(private readonly byName: ReadonlyMap<string, InstalledWorkflow>) {}

  private declaredBy(workflow: string): ReadonlyArray<readonly [string, ResourceDeclaration]> {
    return Object.entries(this.byName.get(workflow)?.definition.graph.resources ?? {})
  }

  private async bindingOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string }) {
    return ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", input.workflow).eq("resource", input.resource))
      .unique()
  }

  private async connectionNamed(ctx: Reads, connection: string) {
    return ctx.db.query("resourceConnections").withIndex("by_connection", (q) => q.eq("connection", connection)).unique()
  }

  async connectionCatalogRevision(ctx: Reads): Promise<number> {
    const catalog = await ctx.db.query("resourceConnectionCatalog").unique()
    return catalog?.revision ?? 0
  }

  private async advanceCatalog(ctx: Writes, expectedRevision?: number): Promise<void> {
    const catalog = await ctx.db.query("resourceConnectionCatalog").unique()
    const current = catalog?.revision ?? 0
    if (expectedRevision !== undefined && current !== expectedRevision) {
      throw new ConvexError({ tag: "ConnectionCatalogChanged", message: "the organization's connections changed while reading the catalog" })
    }
    if (catalog === null) await ctx.db.insert("resourceConnectionCatalog", { revision: current + 1 })
    else await ctx.db.replace(catalog._id, { revision: current + 1 })
  }

  /** Makes the selected connection unavailable while retaining the bindings that refer to it. */
  async disconnectConnection(ctx: Writes, connection: string): Promise<void> {
    const row = await this.connectionNamed(ctx, connection)
    await this.advanceCatalog(ctx)
    if (row !== null) await ctx.db.delete(row._id)
  }

  /** What `resource` is bound to now, or why it counts as unbound. */
  private async stateOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string; readonly declared: ResourceDeclaration }): Promise<{ readonly bound: BoundResource } | { readonly reason: string }> {
    const binding = await this.bindingOf(ctx, input)
    if (binding === null) return { reason: "the organization bound it to nothing" }
    if (binding.provider !== input.declared.provider || binding.type !== input.declared.type) {
      return { reason: `it is bound as a ${inWords(binding)}, and the workflow now declares a ${inWords(input.declared)}` }
    }
    const connection = await this.connectionNamed(ctx, binding.connection)
    if (connection === null) return { reason: `its connection ${binding.connection} is no longer one of the organization's` }
    if (!connection.types.some((type) => type.provider === input.declared.provider && type.type === input.declared.type)) {
      return { reason: `its connection ${binding.connection} (${connection.system}) no longer provides a ${inWords(input.declared)}` }
    }
    return { bound: { connection: binding.connection, provider: binding.provider, type: binding.type, instance: binding.instance } }
  }

  private async unboundAmong(ctx: Reads, workflows: Iterable<string>): Promise<ReadonlyArray<UnboundResource>> {
    const unbound: Array<UnboundResource> = []
    for (const workflow of workflows) {
      for (const [resource, declared] of this.declaredBy(workflow)) {
        const state = await this.stateOf(ctx, { workflow, resource, declared })
        if ("reason" in state) unbound.push({ workflow, resource, reason: state.reason })
      }
    }
    return unbound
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

  /** Makes `connections` the organization's only ones; a binding to one no longer listed counts as unbound. */
  async setConnections(ctx: Writes, connections: ReadonlyArray<ResourceConnection>, expectedRevision?: number, bindings: ReadonlyArray<ResourceBinding> = []): Promise<void> {
    const ids = connections.map((one) => one.connection)
    if (new Set(ids).size !== ids.length) throw new ConvexError({ tag: "ConnectionListedTwice", message: `a connection is listed twice: ${ids.join(", ")}` })
    const names = bindings.map(({ workflow, resource }) => JSON.stringify([workflow, resource]))
    if (new Set(names).size !== names.length) throw new ConvexError({ tag: "ResourceBoundTwice", message: "the deployment binds the same workflow resource twice" })
    await this.advanceCatalog(ctx, expectedRevision)
    for (const row of await ctx.db.query("resourceConnections").collect()) await ctx.db.delete(row._id)
    for (const connection of connections) await ctx.db.insert("resourceConnections", connection)
    for (const binding of bindings) await this.bind(ctx, binding)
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
    const connection = await this.connectionNamed(ctx, input.connection)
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
