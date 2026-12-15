import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { boundResourceValidator, computeLauncherTables, computeWorker, resourceDeclarationValidator, type BoundResource, type ResourceDeclaration } from "@jive-sh/workflow-platform"
import type { Connection, ConnectorGrant, ConnectorInventory, InventoryReader, InventoryWriter } from "../connectors/inventory"
import { validComputeInstance, validWorkerId } from "../../src/shared/compute-instance"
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
  computePreparation: defineTable({ organization: v.string(), mount: v.string(), active: v.boolean(), workerScopedPool: v.optional(v.string()) }),
  /** A run's selected account. An ended run's slot is reused on the next take for this binding. */
  modelRunClaims: defineTable({
    workflow: v.string(), run: v.string(), resource: v.string(), binding: boundResourceValidator,
    connection: v.string(), instance: v.string(),
  }).index("by_workflow_run", ["workflow", "run"]).index("by_account", ["connection", "instance"]),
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

const resourceSchema = defineSchema({ ...resourceTables, ...computeLauncherTables })
type DataModel = DataModelFromSchemaDefinition<typeof resourceSchema>
type Reads = Pick<GenericQueryCtx<DataModel>, "db" | "runQuery"> & InventoryReader
type Writes = Pick<GenericMutationCtx<DataModel>, "db" | "runQuery"> & InventoryReader & InventoryWriter

const inWords = (resource: ResourceDeclaration) => `${resource.provider} ${resource.type}`

/** The holder a workflow's grants name at its connectors: what its runs and its launcher's machines act as. */
export const workflowHolder = (workflow: string): string => `workflow:${workflow}`

const isComputeWorker = (declared: ResourceDeclaration) => declared.provider === computeWorker.provider && declared.type === computeWorker.type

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

  private async computeAvailable(ctx: Reads, connection: string, type: string, instance: string, permissions: readonly string[]) {
    if (!validComputeInstance(type, instance)) return false
    const installation = await ctx.db.query("computePreparation").unique()
    if (!installation || !connection.startsWith(installation.mount + ":")) return false
    const pool = installation.workerScopedPool
    if (pool !== undefined && (type === "worker" ? instance !== pool : !instance.startsWith(pool + "/"))) return false
    const account = await this.inventory.computeConnection(ctx, connection, type)
    return !!account && permissions.every((permission) => account.permissions.includes(permission))
  }

  /** What `resource` is bound to now, or why it counts as unbound. */
  private async stateOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string; readonly declared: ResourceDeclaration }): Promise<{ readonly bound: BoundResource } | { readonly reason: string }> {
    const binding = await this.bindingOf(ctx, input)
    if (binding === null) return { reason: "the organization bound it to nothing" }
    if (binding.provider !== input.declared.provider || binding.type !== input.declared.type) {
      return { reason: `it is bound as a ${inWords(binding)}, and the workflow now declares a ${inWords(input.declared)}` }
    }
    const bound = { connection: binding.connection, provider: binding.provider, type: binding.type, instance: binding.instance }
    if (binding.provider === "compute") {
      return await this.computeAvailable(ctx, binding.connection, binding.type, binding.instance, input.declared.permissions ?? [])
        ? { bound } : { reason: "the compute resource is unavailable on the organization's connection" }
    }
    const connection = await this.inventory.connection(ctx, binding.connection)
    if (connection === null) return { reason: `its connection ${binding.connection} is no longer one of the organization's` }
    if (!connection.types.some((type) => type.provider === input.declared.provider && type.type === input.declared.type)) {
      return { reason: `its connection ${binding.connection} (${connection.system}) no longer provides a ${inWords(input.declared)}` }
    }
    return { bound }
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

  /** Why `workflow` cannot start with its current resource bindings, or null if it can. */
  async unboundReason(ctx: Reads, workflow: string): Promise<string | null> {
    const unbound = await this.unboundFor(ctx, workflow)
    return unbound.length === 0 ? null : `${workflow} starts nothing: ${unbound.map((one) => `resource ${one.resource} of ${one.workflow} is unbound (${one.reason})`).join("; ")}`
  }

  /** Refuses to start anything in `workflow` while a resource it depends on is unbound, naming each. */
  async refuseUnbound(ctx: Reads, workflow: string): Promise<void> {
    const message = await this.unboundReason(ctx, workflow)
    if (message !== null) throw new ConvexError({ tag: "ResourceUnbound", message })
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

  modelOfRun(ctx: Reads, workflow: string, run: string) {
    return ctx.db.query("modelRunClaims").withIndex("by_workflow_run", (q) => q.eq("workflow", workflow).eq("run", run)).unique()
  }

  /** Select under the same transaction that takes the task. The account index serializes competing takes. */
  async firstAvailableModel(ctx: Reads, workflow: string, names: ReadonlyArray<string>, bound: Readonly<Record<string, BoundResource>>) {
    for (const resource of names) {
      const binding = bound[resource]
      if (binding === undefined) continue
      const claim = await ctx.db.query("modelRunClaims").withIndex("by_account", (q) =>
        q.eq("connection", binding.connection).eq("instance", binding.instance)).unique()
      if (claim !== null) {
        const owner = this.byName.get(claim.workflow)
        if (owner !== undefined) {
          const run = await ctx.runQuery(owner.component.worker.runOf, { run: claim.run })
          if (run?.status === "running") continue
        }
      }
      if (await this.inventory.inferenceAvailable(ctx, binding, workflowHolder(workflow))) {
        return { resource, binding, previous: claim?._id }
      }
    }
    return null
  }

  private declared(input: { readonly workflow: string; readonly resource: string }): ResourceDeclaration {
    if (!this.byName.has(input.workflow)) throw new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${input.workflow} is not installed in this organization` })
    const declared = this.declaredBy(input.workflow).find(([name]) => name === input.resource)
    if (declared === undefined) throw new ConvexError({ tag: "ResourceNotDeclared", message: `${input.workflow} declares no resource ${input.resource}` })
    return declared[1]
  }

  /**
   * What `workflow`'s bindings on `connection` grant it there: each bound resource's declared permissions on its bound
   * instance. A compute worker resource grants nothing here: the platform grants its machines,
   * and adds these to what it grants on its own connection.
   */
  async grantsOn(ctx: Reads, input: { readonly workflow: string; readonly connection: string }): Promise<ReadonlyArray<ConnectorGrant>> {
    const grants: Array<ConnectorGrant> = []
    for (const [resource, declared] of this.declaredBy(input.workflow)) {
      if (isComputeWorker(declared)) continue
      const binding = await this.bindingOf(ctx, { workflow: input.workflow, resource })
      if (binding === null || binding.connection !== input.connection || binding.provider !== declared.provider || binding.type !== declared.type) continue
      if (binding.provider === "compute" && !await this.computeAvailable(ctx, binding.connection, binding.type, binding.instance, declared.permissions ?? [])) continue
      for (const permission of declared.permissions ?? []) grants.push({ resourceType: declared.type, instance: binding.instance, permission })
    }
    return grants
  }

  /** A worker binding leaves the pool grant to the platform. After it moves, keep only exact IDs for cleanup. */
  async reconcileGrants(ctx: Writes, input: { readonly workflow: string; readonly connection: string }, checked?: Connection): Promise<void> {
    for (const [resource, declared] of this.declaredBy(input.workflow)) {
      if (!isComputeWorker(declared)) continue
      const binding = await this.bindingOf(ctx, { workflow: input.workflow, resource })
      if (binding?.connection === input.connection) return
    }
    const address = this.inventory.addressOf(input.connection)
    if (!address) return
    const account = checked ?? await this.inventory.connection(ctx, input.connection)
    if (!account) return
    const holder = workflowHolder(input.workflow)
    const grants = [...await this.grantsOn(ctx, input)]
    if (account.types.some(({ provider, type }) => provider === "compute" && type === "worker")) {
      // Connector IDs are local to a mount. A matching ID on another connector conveys no authority.
      const installation = await ctx.db.query("computePreparation").unique()
      if (!installation) throw new Error("Prepare compute before replacing grants")
      if (installation.mount === address.connector.mount) {
        for (const state of ["starting", "running"] as const) {
          const rows = await ctx.db.query("computeLaunches").withIndex("by_workflow_state", (q) =>
            q.eq("workflow", input.workflow).eq("state", state)).collect()
          for (const row of rows) {
            if (row.holder !== holder || row.connection !== address.componentConnection ||
                (row.assignment && row.assignment.mount !== installation.mount)) continue
            // A terminal result or an expired token is not confirmation that removal succeeded.
            if (!validWorkerId(row.worker) ||
                (installation.workerScopedPool !== undefined && !row.worker.startsWith(installation.workerScopedPool + "/"))) {
              throw new Error("Cannot replace grants while a worker outside the installed scope needs cleanup")
            }
            grants.push({ resourceType: "worker", instance: row.worker, permission: "run" })
          }
        }
      }
    }
    await this.inventory.allow(ctx, { connection: input.connection, holder, grants })
  }

  /**
   * Binds a declared resource to one resource of one of the organization's connections, replacing what it was bound to,
   * and grants the workflow the declared permissions on it at the connector, in the same transaction: the organization's
   * binding is its consent to the workflow using that resource. The grant on a connection it was bound to before is
   * taken away. A permission the connector doesn't have refuses the binding.
   */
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
    if (declared.provider === "compute" && !(await this.computeAvailable(ctx, input.connection, declared.type, input.instance, declared.permissions ?? []))) {
      throw new ConvexError({ tag: "ResourceInstanceInvalid", message: "The compute resource is unavailable on this connection." })
    }
    const row = { workflow: input.workflow, resource: input.resource, connection: input.connection, instance: input.instance, provider: declared.provider, type: declared.type }
    const existing = await this.bindingOf(ctx, input)
    if (existing === null) await ctx.db.insert("resourceBindings", row)
    else await ctx.db.replace(existing._id, row)
    await this.reconcileGrants(ctx, { workflow: input.workflow, connection: input.connection }, connection)
    if (existing !== null && existing.connection !== input.connection) await this.reconcileGrants(ctx, { workflow: input.workflow, connection: existing.connection })
  }

  /**
   * Points every binding on `from` at `to` instead, the connection `from` moved to when the organization replaced its
   * connector (`connectionMoveFunctions`), as `bind` does: the workflow's grants follow it to `to` and leave `from`. A
   * binding whose workflow no longer declares it keeps nothing to grant, so only its connection changes.
   */
  async moveBindings(ctx: Writes, input: { readonly from: string; readonly to: string }): Promise<number> {
    const bindings = (await ctx.db.query("resourceBindings").collect()).filter((binding) => binding.connection === input.from)
    for (const binding of bindings) {
      const declared = this.declaredBy(binding.workflow).find(([name]) => name === binding.resource)?.[1]
      if (declared === undefined || declared.provider !== binding.provider || declared.type !== binding.type) {
        await ctx.db.patch(binding._id, { connection: input.to })
        continue
      }
      await this.bind(ctx, { workflow: binding.workflow, resource: binding.resource, connection: input.to, instance: binding.instance })
    }
    return bindings.length
  }

  /** Takes a binding away, declared still or not, so one left from a removed declaration can go too, and the grant it made. */
  async unbind(ctx: Writes, input: { readonly workflow: string; readonly resource: string }): Promise<void> {
    const existing = await this.bindingOf(ctx, input)
    if (existing === null) return
    await ctx.db.delete(existing._id)
    await this.reconcileGrants(ctx, { workflow: input.workflow, connection: existing.connection })
  }

  /**
   * The connection and instance a run of `step` reaches `resource` on: refused unless the step's access lists it and the
   * organization bound it. Answers why otherwise, in words a step's record can keep.
   */
  async ofRun(ctx: Reads, input: { readonly workflow: string; readonly step: string; readonly resource: string }): Promise<{ readonly status: "bound"; readonly bound: BoundResource } | { readonly status: "refused"; readonly reason: string }> {
    const step = this.byName.get(input.workflow)?.definition.graph.steps.find((candidate) => candidate.id === input.step)
    if (step === undefined) return { status: "refused", reason: `${input.workflow} has no step ${input.step} on this organization's server` }
    if (!(step.access?.resources ?? []).includes(input.resource)) return { status: "refused", reason: `step ${input.step} of ${input.workflow} does not list the resource ${input.resource} in its access` }
    const declared = this.declaredBy(input.workflow).find(([name]) => name === input.resource)?.[1]
    if (declared === undefined) return { status: "refused", reason: `${input.workflow} declares no resource ${input.resource}` }
    if (isComputeWorker(declared)) return { status: "refused", reason: `${input.resource} is the machines the step runs on, which have no functions to call` }
    const state = await this.stateOf(ctx, { workflow: input.workflow, resource: input.resource, declared })
    return "bound" in state ? { status: "bound", bound: state.bound } : { status: "refused", reason: `resource ${input.resource} of ${input.workflow} is unbound: ${state.reason}` }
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
