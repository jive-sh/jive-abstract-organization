import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type FunctionReturnType, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { Option } from "effect"
import {
  activityModelGroups, boundResourceValidator, computeLauncherTables, computeWorker, firstAvailableModel,
  isModelAlternative, resourceDeclarationValidator, type ActivityModelBinding, type BoundResource,
  type ModelChoice, type ResourceDeclaration, type SelectedModel,
} from "@jive-sh/workflow-platform"
import { deviceResources, modelReport, type Group, type ModelReport, type WorkerModelResources } from "./model-offers"
import type { Connection, ConnectorGrant, ConnectorInventory, InventoryReader, InventoryWriter } from "../connectors/inventory"
import { validComputeInstance, validDigitalOceanShareId } from "../../src/shared/compute-instance"
import type { InstalledWorkflow } from "./installed"
import { canonicalBindingId } from "./resource-call"

/** Convex limits a single array, including a complete connector grant replacement, to 8,192 entries. */
const MAX_CONNECTOR_GRANTS = 8192

export const resourceBindingArgs = {
  workflow: v.string(), resource: v.string(), connection: v.string(), instance: v.string(),
}
export const resourceBindingValidator = v.object({ ...resourceBindingArgs, immutableId: v.optional(v.string()) })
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
    model: v.optional(v.string()),
    connection: v.string(), instance: v.string(),
  }).index("by_workflow_run", ["workflow", "run"]).index("by_account", ["connection", "instance"]),
  workerModelReports: defineTable({ ...modelReport.fields, expiresAt: v.number() })
    .index("by_workflow_account", ["workflow", "account"]),
  resourceBindings: defineTable({
    workflow: v.string(),
    resource: v.string(),
    connection: v.string(),
    /** What the workflow declared when it was bound. A declaration changed since leaves the resource unbound. */
    provider: v.string(),
    type: v.string(),
    instance: v.string(),
    immutableId: resourceBindingValidator.fields.immutableId,
  }).index("by_workflow_resource", ["workflow", "resource"])
    .index("by_provider_workflow", ["provider", "workflow"])
    .index("by_provider_type", ["provider", "type"]),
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
export type ResourceDataModel = DataModelFromSchemaDefinition<typeof resourceSchema>
type Reads = Pick<GenericQueryCtx<ResourceDataModel>, "db" | "runQuery"> & InventoryReader
type Writes = Pick<GenericMutationCtx<ResourceDataModel>, "db" | "runQuery"> & InventoryReader & InventoryWriter
type Bindings = Readonly<Record<string, BoundResource>>
type Reservation = { connection: string; instance: string }

const inWords = (resource: ResourceDeclaration) => `${resource.provider} ${resource.type}`

/** The holder a workflow's grants name at its connectors: what its runs and its launcher's machines act as. */
export const workflowHolder = (workflow: string): string => `workflow:${workflow}`

const isComputeWorker = (declared: ResourceDeclaration) => declared.provider === computeWorker.provider && declared.type === computeWorker.type
const isComputeFilesystem = (declared: ResourceDeclaration) => declared.provider === "compute" && declared.type === "filesystem"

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
    private readonly workerModelResources?: WorkerModelResources,
  ) {}

  workerResources(workflow: string) {
    const graph = this.byName.get(workflow)?.definition.graph
    const groups = Object.values(graph?.modelGroups ?? {})
    return deviceResources(this.workerModelResources, workflow).filter(resource =>
      groups.some(group => group.choices.some(choice => choice.resource === resource)))
  }

  private declaredBy(workflow: string): ReadonlyArray<readonly [string, ResourceDeclaration]> {
    return Object.entries(this.byName.get(workflow)?.definition.graph.resources ?? {})
  }

  private async bindingOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string }) {
    const row = await ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", input.workflow).eq("resource", input.resource))
      .unique()
    return row && { ...row, instance: canonicalBindingId(row, row.instance) }
  }

  private async computeAvailable(ctx: Reads, connection: string, type: string, instance: string, permissions: readonly string[]) {
    if (!validComputeInstance(type, instance) || (type === "worker" && !permissions.includes("run"))) return false
    const installation = await ctx.db.query("computePreparation").unique()
    if (!installation || !connection.startsWith(installation.mount + ":")) return false
    const pool = installation.workerScopedPool
    if (pool !== undefined && (type === "worker" ? instance !== pool : !instance.startsWith(pool + "/"))) return false
    return Option.exists(await this.inventory.findComputeConnection(ctx, connection, type), (account) => permissions.every((permission) => account.permissions.includes(permission)))
  }

  /** What `resource` is bound to now, or why it counts as unbound. */
  private async stateOf(ctx: Reads, input: { readonly workflow: string; readonly resource: string; readonly declared: ResourceDeclaration }): Promise<{ readonly bound: BoundResource } | { readonly reason: string }> {
    const binding = await this.bindingOf(ctx, input)
    if (binding === null) return { reason: "the organization bound it to nothing" }
    if (binding.provider !== input.declared.provider || binding.type !== input.declared.type) {
      return { reason: `it is bound as a ${inWords(binding)}, and the workflow now declares a ${inWords(input.declared)}` }
    }
    const { connection, provider, type, instance, immutableId } = binding
    const bound = { connection, provider, type, instance, ...(immutableId === undefined ? {} : { immutableId }) }
    if (provider === "compute") {
      if (immutableId !== undefined && !Option.exists(this.inventory.findAddress(connection), ({ connector }) => connector.identity.system === "digitalocean")) {
        return { reason: "the installed connector does not support the filesystem mount pin" }
      }
      return await this.computeAvailable(ctx, connection, type, instance, input.declared.permissions ?? [])
        ? { bound } : { reason: "the compute resource is unavailable on the organization's connection" }
    }
    const maybeAccount = await this.inventory.findConnection(ctx, connection)
    if (Option.isNone(maybeAccount)) return { reason: `its connection ${connection} is no longer one of the organization's` }
    const account = maybeAccount.value
    if (!account.types.some((type) => type.provider === input.declared.provider && type.type === input.declared.type)) {
      return { reason: `its connection ${connection} (${account.system}) no longer provides a ${inWords(input.declared)}` }
    }
    return { bound }
  }

  private async unboundAmong(ctx: Reads, workflows: Iterable<string>): Promise<ReadonlyArray<UnboundResource>> {
    const unbound: Array<UnboundResource> = []
    for (const workflow of workflows) {
      for (const state of await this.requirementsFor(ctx, workflow)) {
        if (state.status === "unbound" && !this.workerResources(workflow).includes(state.name) &&
            !isModelAlternative(this.byName.get(workflow)!.definition.graph, state.name)) {
          unbound.push({ workflow, resource: state.name, reason: state.reason })
        }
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
      if (!names.includes(resource) || this.workerResources(input.workflow).includes(resource)) continue
      const state = await this.stateOf(ctx, { workflow: input.workflow, resource, declared })
      if ("bound" in state) bound[resource] = state.bound
    }
    return bound
  }

  modelOfRun(ctx: Reads, workflow: string, run: string) {
    return ctx.db.query("modelRunClaims").withIndex("by_workflow_run", (q) => q.eq("workflow", workflow).eq("run", run)).unique()
  }

  /** The account index serializes competing claims across workflows. Only a live lease holds its slot. */
  private async slot(ctx: Reads, account: Reservation) {
    const claim = await ctx.db.query("modelRunClaims").withIndex("by_account", (q) =>
      q.eq("connection", account.connection).eq("instance", account.instance)).unique()
    const owner = claim && this.byName.get(claim.workflow)
    if (claim && owner && (await ctx.runQuery(owner.component.worker.runOf, { run: claim.run }))?.status === "running") return null
    return { previous: claim?._id, connection: account.connection, instance: account.instance }
  }

  /** Legacy generation steps select an installed instance without an exact model declaration. */
  async firstAvailableModel(ctx: Reads, workflow: string, names: ReadonlyArray<string>, bound: Bindings) {
    for (const resource of names) {
      const binding = bound[resource]
      if (!binding) continue
      const slot = await this.slot(ctx, binding)
      if (slot && await this.inventory.inferenceAvailable(ctx, binding, workflowHolder(workflow))) {
        return { resource, binding, ...slot }
      }
    }
    return null
  }

  private permits(workflow: string, group: Group, choice: ModelChoice, binding: BoundResource) {
    const declared = this.byName.get(workflow)?.definition.graph.resources?.[choice.resource]
    if (!declared || declared.provider !== binding.provider || declared.type !== binding.type) return false
    return group.kind === "agent"
      ? binding.provider === "agentic" && binding.type === "generative-inference" && declared.permissions?.includes("generate")
      : binding.provider === "classifier" && binding.type === "classifier" && declared.permissions?.includes("classify") && binding.instance === choice.model
  }

  /** An existing run checks its own model without competing against its own reservation. */
  async stillAvailable(ctx: Reads, workflow: string, group: Group, choice: SelectedModel, binding: BoundResource) {
    if (!group.choices.some(one => one.resource === choice.resource && one.model === choice.model) ||
        !this.permits(workflow, group, choice, binding) || binding.connection === "worker") return false
    return Option.exists(await this.inventory.findModelCapacity(ctx, binding, workflowHolder(workflow), choice.model), ({ available, connector }) => available && connector === choice.connector)
  }

  /** Keep one device snapshot per member. A prior snapshot never authorizes a claim. */
  reportOf(ctx: Reads, workflow: string, account: string) {
    return ctx.db.query("workerModelReports").withIndex("by_workflow_account", q =>
      q.eq("workflow", workflow).eq("account", account)).unique()
  }

  /** Each group checks exact pairs. The same installed account shares its windows and busy state across groups. */
  private async modelReadings(ctx: Reads, workflow: string, groups: readonly Group[], bound: Bindings, report?: ModelReport) {
    const graph = this.byName.get(workflow)!.definition.graph
    const local = this.workerResources(workflow)
    const readings = new Map<string, ActivityModelBinding | undefined>()
    const windows = new Map<string, ActivityModelBinding["windows"]>()
    const key = (choice: ModelChoice) => JSON.stringify([choice.resource, choice.model])
    const choices = new Map<string, { reading: ActivityModelBinding; binding: BoundResource; slot: Awaited<ReturnType<OrganizationResources["slot"]>> }>()
    for (const group of groups) {
      for (const choice of group.choices) {
        const { resource, model } = choice
        if (choices.has(key(choice))) continue
        const declared = graph.resources?.[resource]
        if (!declared) continue
        const provided = local.includes(resource)
        const binding = provided
          ? { provider: declared.provider, type: declared.type, connection: "worker", instance: model }
          : bound[resource]
        if (!binding || !this.permits(workflow, group, choice, binding)) continue
        const account = provided && report
          ? { connection: JSON.stringify(["worker", report.account, report.device]), instance: resource }
          : binding
        const id = JSON.stringify([account.connection, account.instance, binding.provider, binding.type, model])
        if (!readings.has(id)) {
          const offer = report?.offers.find(one => one.resource === resource && one.model === model)
          const reading = provided
            ? offer && {
              icon: "", connector: offer.connector, available: offer.available, windows: offer.windows ?? null,
              ...(offer.plan === undefined ? {} : { plan: offer.plan }),
            }
            : Option.getOrUndefined(await this.inventory.findModelCapacity(ctx, binding, workflowHolder(workflow), model))
          readings.set(id, reading)
        }
        const reading = readings.get(id)
        if (!reading) continue
        const allowance = provided ? resource : binding.connection
        if (!windows.has(allowance)) windows.set(allowance, reading.windows)
        const slot = await this.slot(ctx, account)
        choices.set(key(choice), { binding, slot, reading: {
          ...reading, windows: windows.get(allowance) ?? null, available: reading.available && slot !== null,
          // Only tells the platform which choices share a subscription. It publishes a number in its place.
          account: JSON.stringify([provided ? "worker" : "connection", allowance]),
        } })
      }
    }
    return {
      resolve: (choice: ModelChoice) => choices.get(key(choice))?.reading,
      details: (choice: ModelChoice) => choices.get(key(choice)),
    }
  }

  async selectModel(ctx: Reads, workflow: string, group: Group, bound: Bindings, report?: ModelReport) {
    const { resolve, details } = await this.modelReadings(ctx, workflow, [group], bound, report)
    const selected = firstAvailableModel({ group, resolve })
    if (!selected) return null
    const { resource, model, connector } = selected
    const found = details(selected)
    return found?.slot ? { resource, binding: found.binding, ...found.slot, modelChoice: { resource, model, connector } } : null
  }

  /** A step may require a local classifier in addition to its generation choice. */
  additionalModels(workflow: string, step: string, report?: ModelReport) {
    const graph = this.byName.get(workflow)!.definition.graph
    const definition = graph.steps.find(one => one.id === step)
    const group = definition?.modelGroup && graph.modelGroups?.[definition.modelGroup]
    const bindings: Record<string, BoundResource> = {}
    const local = this.workerResources(workflow)
    const localWriter = group && group.kind === "agent" && group.choices.some(choice => local.includes(choice.resource))
    for (const resource of definition?.access?.resources ?? []) {
      if (group && group.choices.some(one => one.resource === resource)) continue
      const declared = graph.resources?.[resource]
      if (!local.includes(resource)) {
        if (localWriter && declared?.provider === "classifier" && declared.type === "classifier") return null
        continue
      }
      const offers = report?.offers.filter(one => one.resource === resource && one.available)
      if (!declared || declared.provider !== "classifier" || declared.type !== "classifier" ||
          !declared.permissions?.includes("classify") || offers?.length !== 1) return null
      bindings[resource] = { provider: declared.provider, type: declared.type, connection: "worker", instance: offers[0]!.model }
    }
    return bindings
  }

  async modelGroups(ctx: Reads, workflow: string, report?: ModelReport) {
    const graph = this.byName.get(workflow)!.definition.graph
    const groups = Object.values(graph.modelGroups ?? {})
    const local = this.workerResources(workflow)
    const bound: Record<string, BoundResource> = {}
    for (const resource of new Set(groups.flatMap(group => group.choices.map(choice => choice.resource)))) {
      const declared = graph.resources?.[resource]
      if (!declared || local.includes(resource)) continue
      const state = await this.stateOf(ctx, { workflow, resource, declared })
      if ("bound" in state) bound[resource] = state.bound
    }
    const { resolve } = await this.modelReadings(ctx, workflow, groups, bound, report)
    return activityModelGroups({ graph, resolve })
  }

  private declared(input: { readonly workflow: string; readonly resource: string }): ResourceDeclaration {
    if (!this.byName.has(input.workflow)) throw new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${input.workflow} is not installed in this organization` })
    const declared = this.declaredBy(input.workflow).find(([name]) => name === input.resource)
    if (declared === undefined) throw new ConvexError({ tag: "ResourceNotDeclared", message: `${input.workflow} declares no resource ${input.resource}` })
    return declared[1]
  }

  /** Apply only the declared permissions, on exactly the instances bound to this connection. */
  private async regrant(ctx: Writes, input: { readonly workflow: string; readonly connection: string }, checked?: Connection): Promise<void> {
    const maybeAddress = this.inventory.findAddress(input.connection)
    if (Option.isNone(maybeAddress)) return
    const address = maybeAddress.value
    const account = checked ?? Option.getOrUndefined(await this.inventory.findConnection(ctx, input.connection))
    if (!account) return
    const holder = workflowHolder(input.workflow)
    const grants: ConnectorGrant[] = []
    const mountPins = new Map<string, string | undefined>()
    for (const [resource, declared] of this.declaredBy(input.workflow)) {
      if (this.workerResources(input.workflow).includes(resource)) continue
      const binding = await this.bindingOf(ctx, { workflow: input.workflow, resource })
      if (binding === null || binding.connection !== input.connection || binding.provider !== declared.provider || binding.type !== declared.type) continue
      const permissions = declared.permissions ?? []
      const { instance, immutableId } = binding
      const mountsFilesystem = isComputeFilesystem(declared) && permissions.includes("mount")
      if (mountsFilesystem) {
        if (immutableId !== undefined && account.system !== "digitalocean") {
          throw new ConvexError({ tag: "ResourcePinInvalid", message: "The installed connector does not support the filesystem mount pin." })
        }
        // The connector combines matching grants. A second grant must authorize the same share.
        if (mountPins.has(instance) && mountPins.get(instance) !== immutableId) {
          throw new ConvexError({ tag: "ResourcePinConflict", message: `Mount bindings for ${instance} on ${input.connection} must agree on the immutable share ID.` })
        }
        mountPins.set(instance, immutableId)
      }
      if (binding.provider === "compute" && !await this.computeAvailable(ctx, binding.connection, binding.type, instance, permissions)) continue
      for (const permission of permissions) grants.push({
        resourceType: declared.type, instance, permission,
        maybeImmutableId: mountsFilesystem && permission === "mount" ? Option.fromUndefinedOr(immutableId) : Option.none(),
      })
    }
    if (grants.length > MAX_CONNECTOR_GRANTS) throw new Error("Too many connector grants to replace safely")
    if (account.types.some(isComputeWorker)) {
      // A legacy worker has no creator receipt. The old installation must finish its cleanup before cutover.
      let remaining = MAX_CONNECTOR_GRANTS
      for (const state of ["starting", "running"] as const) {
        const live = await ctx.db.query("computeLaunches").withIndex("by_workflow_state", (q) =>
          q.eq("workflow", input.workflow).eq("state", state)).take(remaining + 1)
        if (live.length > remaining) throw new Error("Too many live machines to replace grants safely")
        remaining -= live.length
        for (const row of live) {
          if (row.holder !== holder || row.connection !== address.componentConnection ||
              (row.assignment && row.assignment.mount !== address.connector.mount)) continue
          if (!row.receipt) {
            throw new ConvexError({ tag: "ComputeDrainRequired", message: "Drain legacy workers before replacing their grants." })
          }
        }
      }
    }
    await this.inventory.allow(ctx, { connection: input.connection, holder, grants })
  }

  /** A removed declaration has no bind call at deploy. Revoke its stale grants as part of registration. */
  async reconcileComputeBindings(ctx: Writes, workflow: string) {
    const stored = ctx.db.query("resourceBindings").withIndex("by_provider_workflow", (q) =>
      q.eq("provider", "compute").eq("workflow", workflow))
    const connections = new Set<string>()
    for await (const row of stored) connections.add(row.connection)
    for (const connection of connections) {
      await this.regrant(ctx, { workflow, connection })
    }
  }

  /**
   * Binds a declared resource to one resource of one of the organization's connections, replacing what it was bound to,
   * and grants the workflow the declared permissions on it at the connector, in the same transaction: the organization's
   * binding is its consent to the workflow using that resource. The grant on a connection it was bound to before is
   * taken away. A permission the connector doesn't have refuses the binding.
   */
  async bind(ctx: Writes, input: ResourceBinding): Promise<void> {
    const declared = this.declared(input)
    if (this.workerResources(input.workflow).includes(input.resource)) {
      throw new ConvexError({ tag: "ResourceTypeMismatch", message: "Worker-provided models cannot be bound to a connector." })
    }
    const what = `resource ${input.resource} of ${input.workflow}`
    const maybeConnection = await this.inventory.findConnection(ctx, input.connection)
    if (Option.isNone(maybeConnection)) {
      throw new ConvexError({ tag: "ConnectionNotTheOrganizations", message: `${what} can't be bound: ${input.connection} is not one of the organization's connections` })
    }
    const connection = maybeConnection.value
    if (!connection.types.some((type) => type.provider === declared.provider && type.type === declared.type)) {
      const provides = connection.types.length === 0 ? "nothing" : connection.types.map(inWords).join(", ")
      throw new ConvexError({ tag: "ResourceTypeMismatch", message: `${what} is a ${inWords(declared)}, and ${input.connection} (${connection.system}) provides ${provides}` })
    }
    if (input.instance.trim() === "" || input.instance === "*") {
      throw new ConvexError({ tag: "ResourceInstanceInvalid", message: `${what} is bound to one resource, named by its id, never to ${input.instance === "*" ? "every one" : "none"}` })
    }
    const { immutableId } = input
    if (immutableId !== undefined && (connection.system !== "digitalocean" || !isComputeFilesystem(declared) ||
        !declared.permissions?.includes("mount") || !validDigitalOceanShareId(immutableId))) {
      throw new ConvexError({ tag: "ResourcePinInvalid", message: `${what} can pin only a declared DigitalOcean filesystem mount to a share UUID.` })
    }
    if (declared.provider === "compute" && !(await this.computeAvailable(ctx, input.connection, declared.type, input.instance, declared.permissions ?? []))) {
      throw new ConvexError({ tag: "ResourceInstanceInvalid", message: "The compute resource is unavailable on this connection." })
    }
    const row = {
      workflow: input.workflow, resource: input.resource, connection: input.connection,
      instance: canonicalBindingId(declared, input.instance), provider: declared.provider, type: declared.type,
      ...(immutableId === undefined ? {} : { immutableId }),
    }
    const existing = await this.bindingOf(ctx, input)
    if (existing === null) await ctx.db.insert("resourceBindings", row)
    else await ctx.db.replace(existing._id, row)
    await this.regrant(ctx, { workflow: input.workflow, connection: input.connection }, connection)
    if (existing !== null && existing.connection !== input.connection) await this.regrant(ctx, { workflow: input.workflow, connection: existing.connection })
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
        if (binding.provider === "compute") await this.regrant(ctx, { workflow: binding.workflow, connection: input.from })
        continue
      }
      const { workflow, resource, instance, immutableId } = binding
      await this.bind(ctx, { workflow, resource, connection: input.to, instance, ...(immutableId === undefined ? {} : { immutableId }) })
    }
    return bindings.length
  }

  /** Takes a binding away, declared still or not, so one left from a removed declaration can go too, and the grant it made. */
  async unbind(ctx: Writes, input: { readonly workflow: string; readonly resource: string }): Promise<void> {
    const existing = await this.bindingOf(ctx, input)
    if (existing === null) return
    await ctx.db.delete(existing._id)
    await this.regrant(ctx, { workflow: input.workflow, connection: existing.connection })
  }

  /**
   * The connection and instance a run of `step` reaches `resource` on: refused unless the step's access lists it and the
   * organization bound it. Answers why otherwise, in words a step's record can keep.
   */
  async ofRun(ctx: Reads, input: { readonly workflow: string; readonly step: string; readonly resource: string }): Promise<{ readonly status: "bound"; readonly bound: BoundResource } | { readonly status: "refused"; readonly reason: string }> {
    if (this.workerResources(input.workflow).includes(input.resource)) return { status: "refused", reason: "A worker-provided model has no connector operations." }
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
  /** One requirements read shares each step's bounded history across all of its resources. */
  private readonly recent = new Map<string, FunctionReturnType<InstalledWorkflow["component"]["steps"]["recentRuns"]>>()

  constructor(private readonly byName: ReadonlyMap<string, InstalledWorkflow>) {}

  async latest(ctx: Reads, input: { readonly workflow: string; readonly resource: string }): Promise<EndedResourceUse | null> {
    const installed = this.byName.get(input.workflow)
    if (installed === undefined) return null
    let latest: EndedResourceUse | null = null
    for (const step of installed.definition.graph.steps) {
      if (!(step.access?.resources ?? []).includes(input.resource)) continue
      const group = step.modelGroup === undefined ? undefined : installed.definition.graph.modelGroups?.[step.modelGroup]
      const alternative = group?.choices.some(choice => choice.resource === input.resource)
      let runs = this.recent.get(step.id)
      if (!runs) {
        runs = await ctx.runQuery(installed.component.steps.recentRuns, {
          workflow: input.workflow, step: step.id, limit: STEP_RUNS_READ,
        })
        this.recent.set(step.id, runs)
      }
      const ended = runs.find((run) => run.endedAt !== undefined && run.status !== "running" &&
        (!alternative || run.modelChoice?.resource === input.resource))
      if (ended === undefined || ended.endedAt === undefined || (latest !== null && ended.endedAt <= latest.at)) continue
      latest = ended.status === "ended"
        ? { status: "worked", at: ended.endedAt, step: step.id, endState: ended.endState ?? "unknown" }
        : { status: "failed", at: ended.endedAt, by: "step", name: step.id, reason: ended.error ?? "unknown" }
    }
    return latest
  }
}
