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
)
export type ResourceUse = Infer<typeof resourceUseValidator>
export type EndedResourceUse = Exclude<ResourceUse, { status: "unused" }>

/** One place the organization records uses of its workflows' resources; `latest` is its most recent ended use of one. */
export interface ResourceUseRecords {
  latest(ctx: Reads, input: { readonly workflow: string; readonly resource: string }): Promise<EndedResourceUse | null>
}

const requirement = { name: v.string(), ...resourceDeclarationValidator.fields }
const resourceRequirementValidator = v.union(
  v.object({ ...requirement, status: v.literal("bound"), binding: boundResourceValidator }),
  v.object({ ...requirement, status: v.literal("unbound"), reason: v.string() }),
)
type ResourceRequirement = Infer<typeof resourceRequirementValidator>

/** A requirement as a member reads it: a bound one also says how its latest use ended. */
export const resourceRequirementWithUseValidator = v.union(
  v.object({ ...requirement, status: v.literal("bound"), binding: boundResourceValidator, use: resourceUseValidator }),
  v.object({ ...requirement, status: v.literal("unbound"), reason: v.string() }),
)
type ResourceRequirementWithUse = Infer<typeof resourceRequirementWithUseValidator>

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
    /** Where uses of the resources are recorded beside the workflows' own step runs, such as the compute launcher's machines. */
    private readonly otherUses: ReadonlyArray<ResourceUseRecords> = [],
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

  /**
   * The requirements as a member reads them: each bound one with its latest ended use, from the workflow's step runs and
   * every other record of uses, whichever ended last. Only the app's read calls this, so starting work never pays for it.
   */
  async requirementsWithUse(ctx: Reads, workflow: string): Promise<ResourceRequirementWithUse[]> {
    const records = [new StepRunUses(this.byName), ...this.otherUses]
    const read: ResourceRequirementWithUse[] = []
    for (const one of await this.requirementsFor(ctx, workflow)) {
      if (one.status === "unbound") {
        read.push(one)
        continue
      }
      let latest: EndedResourceUse | null = null
      for (const record of records) {
        const use = await record.latest(ctx, { workflow, resource: one.name })
        if (use !== null && (latest === null || use.at > latest.at)) latest = use
      }
      read.push({ ...one, use: latest ?? { status: "unused" } })
    }
    return read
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

/** How many of a step's newest runs are read for its latest ended one; runs still under way come first. */
const STEP_RUNS_READ = 10

/** The workflows' own record of uses: the newest ended run of each step whose access names the resource. */
class StepRunUses implements ResourceUseRecords {
  constructor(private readonly byName: ReadonlyMap<string, InstalledWorkflow>) {}

  async latest(ctx: Reads, input: { readonly workflow: string; readonly resource: string }): Promise<EndedResourceUse | null> {
    const installed = this.byName.get(input.workflow)
    if (installed === undefined) return null
    let latest: EndedResourceUse | null = null
    for (const step of installed.definition.graph.steps) {
      if (!(step.access?.resources ?? []).includes(input.resource)) continue
      const runs: { readonly page: ReadonlyArray<{ readonly status: string; readonly endedAt?: number; readonly endState?: string; readonly error?: string }> } =
        await ctx.runQuery(installed.component.steps.stepRuns as any, { workflow: input.workflow, step: step.id, paginationOpts: { numItems: STEP_RUNS_READ, cursor: null } })
      const ended = runs.page.find((run) => run.endedAt !== undefined && run.status !== "running")
      if (ended === undefined || ended.endedAt === undefined || (latest !== null && ended.endedAt <= latest.at)) continue
      latest = ended.status === "ended"
        ? { status: "worked", at: ended.endedAt, step: step.id, endState: ended.endState ?? "unknown" }
        : { status: "failed", at: ended.endedAt, by: "step", name: step.id, reason: ended.error ?? "unknown" }
    }
    return latest
  }
}
