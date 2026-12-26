import {
  createFunctionHandle,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type Auth,
  paginationOptsValidator,
  type GenericDataModel,
  type GenericQueryCtx,
} from "convex/server"
import { compareValues, ConvexError, v } from "convex/values"
import { Option, Result } from "effect"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { Workflow } from "@jive-sh/workflow-platform"
import {
  budgetsValidator,
  computeTakeAllowed,
  entryStepOfEvent,
  generativeResourceNames,
  outsideFailureValidator,
  parentRefValidator,
  SpendingLimit,
  placeRefValidator,
  resumableEndsOf,
  type StepAccessGraph,
  type SelectedModel,
  type WorkflowGraph,
  stepMeasurementsValidator,
  taskFileValidator,
  workforceHooksValidator,
} from "@jive-sh/workflow-platform"
import { boundArguments } from "./resource-call"
import { modelReport, permittedOffers, type ModelReport, type WorkerModelResources } from "./model-offers"
import { provisionResource } from "../compute/provision"
import { requireWorkflowPerson } from "./person"
import { installedByName, refuseWorkflowListsThatDiffer } from "./install"
import { checkWorkflowNeeds, workflowNeedsInput, workflowNeedsResult } from "./needs"
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory"
import { resourceFunctionOf } from "../connectors/resource-function"
import { OrganizationResources, resourceBindingArgs, resourceBindingValidator, resourceRequirementWithUseValidator, type ResourceUseRecords, unboundResourceValidator, workflowHolder } from "./resources"
import { encodedTaskFields } from "./task-fields"
import { readSpendingLimit, recordSpendingReading, spendingReadArgs } from "./spending-limit"
import { workflowsPaused } from "./admission"
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows"

/** One workflow an organization installs: its definition, and the platform's component installed in the app under the workflow's name. */
export interface InstalledWorkflow {
  readonly definition: Workflow.WorkflowDefinition<any, any>
  readonly component: ComponentApi<any>
}

const stepsValidator = v.array(v.object({ workflow: v.string(), step: v.string() }))

/** A device reading lasts at most one device access token lifetime. */
const MODEL_REPORT_TTL_MS = 3 * 60_000

/** How many sub-workflow tasks one transaction makes: each costs two component calls, about 50 ms each on a loaded machine. */
const SUB_WORKFLOW_TASKS_PER_TRANSACTION = 5

/**
 * Every installed workflow, in install order: whether it has agent steps and code steps (which its agent and CPU budgets
 * limit), and, once registered, its version, its tasks queued on lines and in steps, its tasks at each end state and its
 * budgets with what runs on them now. A task waiting at an end state counts only there, never also on the line out of it.
 */
export const readInstalledOverview = async (ctx: GenericQueryCtx<GenericDataModel>, list: ReadonlyArray<InstalledWorkflow>) => {
  const rows = []
  for (const workflow of list) {
    const graph = workflow.definition.graph
    const name = workflow.definition.name
    const registered = await ctx.runQuery(workflow.component.workflows.get, { workflow: name })
    const counts = registered === null ? null : await ctx.runQuery(workflow.component.workflows.counts, { workflow: name })
    const queuedLines = new Set(graph.lines.filter((line) => !("end" in line.from) && !("end" in line.to)).map((line) => line.id))
    rows.push({
      name,
      usesAgents: graph.steps.some((step) => step.kind === "agent"),
      usesCode: graph.steps.some((step) => step.kind === "code"),
      registered:
        registered === null || counts === null
          ? null
          : {
              version: registered.version,
              ...(registered.package === undefined ? {} : { package: registered.package }),
              queued: counts.lines.filter((line) => queuedLines.has(line.line)).reduce((sum, line) => sum + line.tasks, 0),
              inSteps: counts.steps.reduce((sum, step) => sum + step.tasks, 0),
              ends: counts.ends,
              budgets: counts.budgets,
              ...(counts.runLimit === undefined ? {} : { runLimit: counts.runLimit }),
            },
    })
  }
  return rows
}

/** The run lookup `callResource` reads its binding through, exported from the app's `workflows` module. */
const resourceOfRunReference = makeFunctionReference<"query">(`${WORKFLOW_FUNCTIONS_MODULE}:resourceOfRun`)

/** The hooks a workflow's component schedules in the organization's `workflows` module. */
type WorkflowHook = "startSubWorkflowTasks" | "subWorkflowTaskEnded" | "timerTurnDue"
const workflowHook = (name: WorkflowHook) => makeFunctionReference<"mutation">(`${WORKFLOW_FUNCTIONS_MODULE}:${name}`)

/**
 * Each sub-workflow step that names a workflow missing from the organization's list, as "step S of W runs X". Such a
 * step could never hand its tasks on, so registration is refused.
 */
const subWorkflowsNotInstalled = (workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>>): ReadonlyArray<string> => {
  const names = new Set(workflows.map((workflow) => workflow.name))
  return workflows.flatMap((workflow) =>
    workflow.graph.steps.flatMap((step) =>
      step.workflow !== undefined && !names.has(step.workflow.name) ? [`step ${step.id} of ${workflow.name} runs ${step.workflow.name}`] : [],
    ),
  )
}

export interface WorkflowInstallation {
  readonly workerModelResources?: WorkerModelResources
  readonly workflowNames: ReadonlyArray<string>
  readonly workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>>
  readonly components: Readonly<Record<string, object>>
  readonly connectors: { readonly organization: string; readonly installed: ReadonlyArray<InstalledConnector> }
  /** Where uses of the workflows' resources are recorded beside their step runs (`machineLaunchUses` with the compute launcher), read for `requirements`. */
  readonly otherUses?: ReadonlyArray<ResourceUseRecords>
}

export const workflowInstallation = (input: WorkflowInstallation) => {
  refuseWorkflowListsThatDiffer({ workflowNames: input.workflowNames, workflows: input.workflows })
  const list: ReadonlyArray<InstalledWorkflow> = input.workflows.map((definition) => {
    // Convex types `componentsGeneric()` loosely; each entry is the platform's component, installed by installWorkflows.
    const component = input.components[definition.name] as ComponentApi<any> | undefined
    if (component === undefined) {
      throw new ConvexError({ tag: "WorkflowNotInstalled", message: `${definition.name} has no component; convex.config.ts installs it with installWorkflows` })
    }
    return { definition, component }
  })
  const byName = installedByName(list)
  const installed = (name: string): InstalledWorkflow => {
    const workflow = byName.get(name)
    if (workflow === undefined) throw new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${name} is not installed in this organization` })
    return workflow
  }
  const inventory = new ConnectorInventory({ ...input.connectors, components: input.components })
  const resources = new OrganizationResources(byName, inventory, input.otherUses, input.workerModelResources)
  return { list, installed, inventory, resources }
}

/**
 * The Convex functions of an organization's workflows, each routed to the component of the workflow it names. The app
 * functions verify a person's organization token. Runtime operations stay internal, and workers reach the few they may
 * through `workerFunctions`. Task fields are checked
 * against each workflow's task schema here, at the boundary.
 *
 * These functions also carry tasks between workflows. `register` gives every workflow the handles of
 * `startSubWorkflowTasks` and `subWorkflowTaskEnded`, which the app exports from its `workflows` module. When a task
 * reaches a sub-workflow step, the parent's component schedules `startSubWorkflowTasks`, which creates the child tasks
 * in the sub-workflow's component. When a child ends, its component schedules `subWorkflowTaskEnded`, which tells the
 * parent's component.
 *
 * `workflowNames` is the organization's list of its workflows' names (`installed.ts`), the one `installWorkflows`
 * installs a component per name from in `convex.config.ts`. `workflows` holds their definitions (`installedWorkflows.ts`),
 * and definitions naming other workflows than `workflowNames` are refused (`WorkflowListsDiffer`), so the components and
 * the functions over them never disagree. `components` is the app's `components` (generated, or `componentsGeneric()`,
 * which needs no generated code), where each one is found under its workflow's name. `connectors` is the organization's
 * name and its connector list (`installed.ts`, the one `installConnectors` mounts): a resource is bound to one of those
 * connectors' connections, read from them when the binding is checked.
 */
export const workflowFunctions = (input: WorkflowInstallation) => {
  const { list, installed, inventory, resources } = workflowInstallation(input)
  const requirePerson = (ctx: { auth: Auth }, ownerOnly = false) => requireWorkflowPerson(ctx, { organization: input.connectors.organization, ownerOnly })
  const checkedFields = (workflow: string, fields: unknown) => {
    const result = encodedTaskFields({ workflow: installed(workflow).definition, fields })
    if (Result.isFailure(result)) throw new ConvexError({ tag: "InvalidTaskFields", message: result.failure })
    return result.success
  }
  /** A running run of `workflow`, with its step's declared access as the workflow's definition states it. */
  const runOfStep = async (ctx: GenericQueryCtx<GenericDataModel>, input: { readonly workflow: string; readonly run: string }) => {
    const run = await ctx.runQuery(installed(input.workflow).component.worker.runOf, { run: input.run })
    if (run === null || run.status !== "running") {
      throw new ConvexError({ tag: "StepRunNotRunning", message: `run ${input.run} of ${input.workflow} is ${run === null ? "missing" : run.status}, not running` })
    }
    const { component, definition } = installed(input.workflow)
    const graph = resources.workerResources(input.workflow).length
      ? (await ctx.runQuery(component.workflows.get, { workflow: input.workflow }))?.graph : definition.graph
    const step = graph?.steps.find((candidate) => candidate.id === run.step)
    return { workflow: input.workflow, step: run.step, task: run.task, access: step?.access ?? { services: [] } }
  }
  /** Refuses a read or write of `workflow`'s tasks that the run's step does not declare, saying which step and which workflow. */
  const refuseOutsideAccess = (input: {
    readonly run: { readonly workflow: string; readonly step: string; readonly access: StepAccessGraph }
    readonly workflow: string
    readonly writes: boolean
  }) => {
    const allowed = (input.writes ? input.run.access.tasks?.write : input.run.access.tasks?.read) ?? []
    if (allowed.includes(input.workflow)) return
    const verb = input.writes ? "write" : "read"
    const lists = allowed.length === 0 ? `lists no workflow to ${verb}` : `lets it ${verb} only ${allowed.join(", ")}`
    throw new ConvexError({
      tag: "AccessRefused",
      message: `step ${input.run.step} of ${input.run.workflow} may not ${verb} tasks of ${input.workflow}: its access ${lists}`,
    })
  }

  const installedOverview = (ctx: GenericQueryCtx<GenericDataModel>) => readInstalledOverview(ctx, list)

  return {
    /** The organization's installed workflows, for a member signed in directly to this server. */
    list: queryGeneric({
      args: {},
      handler: async (ctx) => {
        await requirePerson(ctx)
        return installedOverview(ctx)
      },
    }),
    /** A member reads an installed workflow's declarations and effective bindings. */
    requirements: queryGeneric({
      args: { workflow: v.string() },
      returns: v.array(resourceRequirementWithUseValidator),
      handler: async (ctx, { workflow }) => {
        await requirePerson(ctx)
        return resources.requirementsWithUse(ctx, installed(workflow).definition.name)
      },
    }),
    /** A member previews resource needs, including for a package the organization is considering installing. */
    checkNeeds: queryGeneric({
      args: { workflows: v.array(workflowNeedsInput) },
      returns: v.array(workflowNeedsResult),
      handler: async (ctx, { workflows }) => {
        await requirePerson(ctx)
        return checkWorkflowNeeds(ctx, inventory, workflows)
      },
    }),
    bind: mutationGeneric({
      args: resourceBindingArgs,
      returns: v.null(),
      handler: async (ctx, args) => {
        await requirePerson(ctx, true)
        await resources.bind(ctx, args)
        return null
      },
    }),
    unbind: mutationGeneric({
      args: { workflow: v.string(), resource: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await requirePerson(ctx, true)
        await resources.unbind(ctx, args)
        return null
      },
    }),
    /**
     * Registers every installed workflow with the hooks that carry tasks between workflows, each in a transaction of its
     * own, so many workflows never near Convex's one-second limit on one. Refuses, registering none, when a sub-workflow
     * step names a workflow the organization doesn't install.
     */
    register: internalActionGeneric({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        const missing = subWorkflowsNotInstalled(input.workflows)
        if (missing.length > 0) {
          throw new ConvexError({
            tag: "SubWorkflowNotInstalled",
            message: `${missing.join("; ")}, which this organization does not install; add it to the organization's workflows`,
          })
        }
        const hooks = {
          startSubWorkflowTasks: await createFunctionHandle(workflowHook("startSubWorkflowTasks")),
          subWorkflowTaskEnded: await createFunctionHandle(workflowHook("subWorkflowTaskEnded")),
        }
        const timerTurnDue = list.some(({ definition }) => definition.graph.events.some((event) => event.kind === "timer"))
          ? await createFunctionHandle(workflowHook("timerTurnDue"))
          : undefined
        for (const { definition: { graph } } of list) {
          const timerHooks = timerTurnDue !== undefined && graph.events.some((event) => event.kind === "timer") ? { ...hooks, timerTurnDue } : hooks
          await ctx.runMutation(makeFunctionReference<"mutation">(`${WORKFLOW_FUNCTIONS_MODULE}:registerOne`), { workflow: graph.name, hooks: timerHooks })
        }
        return null
      },
    }),
    /** Reads the pause state and registers the component in one transaction, including during a rollout. */
    registerOne: internalMutationGeneric({
      args: { workflow: v.string(), hooks: workforceHooksValidator },
      returns: v.null(),
      handler: async (ctx, { workflow, hooks }) => {
        const { component, definition } = installed(workflow)
        await resources.reconcileComputeBindings(ctx, workflow)
        const source = definition.package === undefined ? undefined : Option.getOrUndefined(definition.package)
        return ctx.runMutation(component.workflows.register, {
          graph: definition.graph, hooks, paused: await workflowsPaused(ctx),
          ...(definition.review === undefined ? {} : { review: definition.review }),
          ...(source === undefined ? {} : { package: source }),
        })
      },
    }),
    /** Deletes the installed workflows with all their tasks and records, each in a transaction of its own. */
    remove: internalActionGeneric({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        for (const workflow of list) await ctx.runMutation(workflow.component.workflows.remove, { workflow: workflow.definition.name })
        return null
      },
    }),
    setBudgets: internalMutationGeneric({
      args: { workflow: v.string(), budgets: budgetsValidator },
      returns: v.null(),
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.workflows.setBudgets, args),
    }),
    provisionResource: provisionResource(input.connectors.organization, inventory, input.components),
    /** Binds a resource a workflow declares to one resource (`instance`) of one of the organization's connections. */
    bindResource: internalMutationGeneric({
      args: { ...resourceBindingValidator.fields, provider: v.optional(v.string()), type: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { provider, type, ...args }) => {
        if (provider !== undefined || type !== undefined) {
          const declared = installed(args.workflow).definition.graph.resources?.[args.resource]
          if (!declared || declared.provider !== provider || declared.type !== type) throw new Error("Named resource does not match the workflow declaration")
        }
        await resources.bind(ctx, args)
        return null
      },
    }),
    /** Points every binding on a moved connection at the one it moved to (`OrganizationResources.moveBindings`), answering how many. */
    moveBindings: internalMutationGeneric({
      args: { from: v.string(), to: v.string() },
      returns: v.number(),
      handler: (ctx, args) => resources.moveBindings(ctx, args),
    }),
    unbindResource: internalMutationGeneric({
      args: { workflow: v.string(), resource: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await resources.unbind(ctx, args)
        return null
      },
    }),
    /** The connection and instance a run of `step` reaches `resource` on, or why it may not (`OrganizationResources.ofRun`). */
    resourceOfRun: internalQueryGeneric({
      args: { workflow: v.string(), step: v.string(), resource: v.string(), run: v.optional(v.string()), generation: v.optional(v.boolean()) },
      handler: async (ctx, args) => {
        const resolved = await resources.ofRun(ctx, args)
        if (resolved.status === "refused") return resolved
        const graph = installed(args.workflow).definition.graph
        const step = graph.steps.find((candidate) => candidate.id === args.step)
        const group = step?.modelGroup === undefined ? undefined : graph.modelGroups?.[step.modelGroup]
        const candidates = step === undefined ? [] : generativeResourceNames(graph, step)
        const runId = args.run
        const claim = runId === undefined ? null : await resources.modelOfRun(ctx, args.workflow, runId)
        const refused = (reason: string) => ({ status: "refused" as const, reason })
        const classifier = resolved.bound.provider === "classifier" && resolved.bound.type === "classifier"
        if (!candidates.includes(args.resource) && claim?.resource !== args.resource && !(classifier && step?.modelGroup !== undefined)) {
          if (args.generation || (resolved.bound.provider === "agentic" && resolved.bound.type === "generative-inference")) {
            return refused("inference requires the run's selected model resource")
          }
          if (runId === undefined) return refused("resource calls require a running step")
          const active = await ctx.runQuery(installed(args.workflow).component.worker.runOf, { run: runId })
          if (active?.status !== "running" || active.workflow !== args.workflow || active.step !== args.step || (classifier && active.modelChoice)) {
            return refused("the resource call does not belong to the current run")
          }
          return resolved
        }
        if (runId === undefined) return refused("this inference resource requires a running step's model selection")
        const run = await ctx.runQuery(installed(args.workflow).component.worker.runOf, { run: runId })
        if (run?.status !== "running" || run.step !== args.step) return refused("the inference resource requires a live run of this step")
        if (claim?.resource !== args.resource) return refused("the run did not take this inference resource")
        const binding = resolved.bound
        if (binding.connection !== claim.binding.connection || binding.instance !== claim.binding.instance ||
            binding.provider !== claim.binding.provider || binding.type !== claim.binding.type || binding.immutableId !== claim.binding.immutableId) {
          return refused("the inference resource binding changed after the run took it")
        }
        if (step?.modelGroup !== undefined || claim.model !== undefined || run.modelChoice) {
          const choice = run.modelChoice
          if (!group || !choice || run.workflow !== args.workflow || choice.resource !== claim.resource || choice.model !== claim.model ||
              !await resources.stillAvailable(ctx, args.workflow, group, choice, binding)) {
            return refused("the claimed model is no longer authorized or available")
          }
          return { ...resolved, model: choice.model, ...(classifier ? {} : { modelInstance: binding.instance }) }
        }
        return { ...resolved, modelInstance: binding.instance }
      },
    }),
    /**
     * One resource function of the connector a run's resource is bound to, as the run's workflow (`workflow:<name>`):
     * the worker functions' `resourceCall` calls it once it has checked that the run is the worker's. It refuses a
     * resource the step doesn't list or the organization didn't bind, and a function no caller may call
     * (`resourceFunctionOf`); the connector refuses whatever the binding's grant doesn't cover. Answers the connector's
     * own answer, or `{ status: "refused", reason }`.
     */
    callResource: internalActionGeneric({
      args: { workflow: v.string(), step: v.string(), run: v.optional(v.string()), resource: v.string(), module: v.string(), function: v.string(), args: v.optional(v.any()) },
      handler: async (ctx, args): Promise<unknown> => {
        const run = await ctx.runQuery(resourceOfRunReference as any, { workflow: args.workflow, step: args.step, resource: args.resource, ...(args.module === "inference" && args.function === "generate" ? { generation: true } : {}), ...(args.run === undefined ? {} : { run: args.run }) }) as Awaited<ReturnType<OrganizationResources["ofRun"]>> & { readonly modelInstance?: string; readonly model?: string }
        if (run.status === "refused") return run
        if (run.bound.provider === "compute") {
          if (run.bound.type !== "filesystem" || args.module !== "filesystems" ||
              args.function !== "get" || (args.args?.id !== undefined && args.args.id !== run.bound.instance)) {
            return { status: "refused", reason: "A step can read only its bound filesystem." }
          }
        }
        const target = await resourceFunctionOf({ findAddress: async () => inventory.findAddress(run.bound.connection), components: input.components, module: args.module, function: args.function, args: args.args })
        if (target.status === "refused") return target
        const declared = installed(args.workflow).definition.graph.resources?.[args.resource]
        if (!declared || declared.provider !== run.bound.provider || declared.type !== run.bound.type) {
          return { status: "refused", reason: "The resource declaration changed." }
        }
        const own = boundArguments({
          binding: run.bound, permissions: declared.permissions ?? [],
          module: args.module, operation: args.function, args: target.args, modelInstance: run.modelInstance, model: run.model,
        })
        if (!own) return { status: "refused", reason: "The requested operation is outside this resource binding." }
        return await ctx.runAction(target.reference, {
          ...own,
          connection: target.address.componentConnection,
          caller: { holder: workflowHolder(args.workflow), organization: input.connectors.organization },
        })
      },
    }),
    /** Every declared resource that is unbound, with why. A workflow with one starts nothing. */
    unboundResources: internalQueryGeneric({
      args: {},
      returns: v.array(unboundResourceValidator),
      handler: async (ctx) => [...(await resources.unbound(ctx))],
    }),
    /** One installed workflow's resource declarations and effective bindings on this organization server. */
    resourceRequirements: internalQueryGeneric({
      args: { workflow: v.string() },
      returns: v.array(resourceRequirementWithUseValidator),
      handler: async (ctx, { workflow }) => resources.requirementsWithUse(ctx, installed(workflow).definition.name),
    }),
    createTask: internalMutationGeneric({
      args: { workflow: v.string(), event: v.optional(v.string()), fields: v.any(), files: v.optional(v.array(taskFileValidator)) },
      returns: v.string(),
      handler: async (ctx, args) => {
        await resources.refuseUnbound(ctx, args.workflow)
        return ctx.runMutation(installed(args.workflow).component.tasks.create, { ...args, fields: checkedFields(args.workflow, args.fields) })
      },
    }),
    /** Scheduled by the platform to check organization-wide admission before a timer creates its task. */
    timerTurnDue: internalMutationGeneric({
      args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const { component, definition } = installed(args.workflow)
        const unbound = await resources.unboundReason(ctx, args.workflow)
        if (unbound !== null) return ctx.runMutation(component.events.refuseTimerTurn, { ...args, reason: unbound })
        const step = entryStepOfEvent(definition.graph, args.event)
        if (step?.kind === "agent" && (await readSpendingLimit(ctx)).holds) {
          return ctx.runMutation(component.events.refuseTimerTurn, { ...args, reason: "the organization's spending limit holds agent steps" })
        }
        return ctx.runMutation(component.events.startTimerTurn, args)
      },
    }),
    /** Moves these tasks of `workflow` to the front of the queues they wait in, in this order, with `note` as why. */
    moveToFront: internalMutationGeneric({
      args: { workflow: v.string(), tasks: v.array(v.string()), note: v.string() },
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.tasks.moveToFront, args),
    }),
    /**
     * Sends a task back through one of its workflow's task or request events, from the end state it stopped at, with
     * `note` as why; `fields`, when given, change some of its fields first.
     */
    requeueTask: internalMutationGeneric({
      args: { workflow: v.string(), task: v.string(), event: v.string(), fields: v.optional(v.any()), note: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const component = installed(args.workflow).component
        await resources.refuseUnbound(ctx, args.workflow)
        const task = await ctx.runQuery(component.tasks.get, { task: args.task })
        if (task === null) throw new ConvexError({ tag: "TaskNotFound", message: `task ${args.task} of ${args.workflow} does not exist` })
        return ctx.runMutation(component.tasks.requeue, {
          task: args.task,
          event: args.event,
          note: args.note,
          ...(args.fields !== undefined ? { fields: checkedFields(args.workflow, { ...task.fields, ...args.fields }) } : {}),
        })
      },
    }),
    /** Changes some fields of a task; the rest stay as they were. */
    setTaskFields: internalMutationGeneric({
      args: { workflow: v.string(), task: v.string(), fields: v.any() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const component = installed(args.workflow).component
        const task = await ctx.runQuery(component.tasks.get, { task: args.task })
        if (task === null) throw new ConvexError({ tag: "TaskNotFound", message: `task ${args.task} of ${args.workflow} does not exist` })
        return ctx.runMutation(component.tasks.setFields, { task: args.task, fields: checkedFields(args.workflow, { ...task.fields, ...args.fields }) })
      },
    }),
    task: internalQueryGeneric({
      args: { workflow: v.string(), task: v.string() },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.tasks.get, { task: args.task }),
    }),
    /** Activity reads never reserve a slot. Only the reporting account can see its latest device snapshot. */
    modelGroups: internalQueryGeneric({
      args: { workflow: v.string() },
      handler: async (ctx, { workflow }) => {
        const { component, definition } = installed(workflow)
        const identity = await ctx.auth.getUserIdentity()
        let report: ModelReport | undefined
        if (resources.workerResources(workflow).length) {
          await requirePerson(ctx)
          const registered = await ctx.runQuery(component.workflows.get, { workflow })
          const source = Option.getOrUndefined(definition.package)
          if (!registered?.package || !source || compareValues(registered.package, source) !== 0 ||
              compareValues(registered.graph, definition.graph) !== 0) return null
          const saved = identity && await resources.reportOf(ctx, workflow, identity.subject)
          if (saved && saved.expiresAt > Date.now() && source.version === saved.version) {
            report = { ...saved, offers: permittedOffers(definition.graph, resources.workerResources(workflow), saved.offers) }
          }
        }
        return resources.modelGroups(ctx, workflow, report)
      },
    }),
    counts: internalQueryGeneric({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        const { component, definition: { graph } } = installed(args.workflow)
        const counts = await ctx.runQuery(component.workflows.counts, args)
        const priorities = new Map(graph.steps.map((step) => [step.id, step.modelGroup === undefined ? generativeResourceNames(graph, step) : []]))
        if (!graph.modelGroups && ![...priorities.values()].some((names) => names.length > 0)) return counts
        const requirements = await resources.requirementsFor(ctx, args.workflow)
        const bound = Object.fromEntries(requirements.flatMap((one) => one.status === "bound" ? [[one.name, one.binding] as const] : []))
        const allBound = requirements.every((one) => one.status === "bound" || resources.workerResources(args.workflow).includes(one.name))
        const waiting = new Set(counts.lines.filter((line) => line.tasks > 0).map((line) => line.line))
        const held = (await readSpendingLimit(ctx)).holds
        const steps = await Promise.all(counts.steps.map(async (row) => {
          const step = graph.steps.find(one => one.id === row.step)
          const group = step?.modelGroup === undefined ? undefined : graph.modelGroups?.[step.modelGroup]
          const queued = graph.lines.some((line) => "step" in line.to && line.to.step === row.step && waiting.has(line.id))
          if (group) {
            if (!queued || (held && group.kind === "agent") || group.choices.some(choice => resources.workerResources(args.workflow).includes(choice.resource))) return row
            return await resources.selectModel(ctx, args.workflow, group, bound) ? row : { ...row, blockedReason: "Waiting for model account capacity" }
          }
          const names = priorities.get(row.step) ?? []
          if (names.length === 0 || !names.every((name) => Object.hasOwn(bound, name))) return row
          const modelPriority = names.map((name) => bound[name]!.instance)
          if (queued && allBound && !held && !await resources.firstAvailableModel(ctx, args.workflow, names, bound)) {
            return { ...row, modelPriority, blockedReason: "Waiting for model account capacity" }
          }
          return { ...row, modelPriority }
        }))
        return { ...counts, steps }
      },
    }),
    /**
     * Every installed workflow, in install order, for an overview of them all: whether it has agent steps and code steps
     * (which its agent and CPU budgets limit), and, once registered, its version, its tasks queued on lines and in steps,
     * its tasks at each end state and its budgets with what runs on them now. A task waiting at an end state counts only
     * there, never also on the line out of it.
     */
    installedWorkflows: internalQueryGeneric({
      args: {},
      handler: installedOverview,
    }),
    /** The tasks at one place of a workflow's diagram (a line, a step or an end state), oldest first, a page at a time. */
    tasksAt: internalQueryGeneric({
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.places.tasksAt, args),
    }),
    /** One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`. */
    stepStats: internalQueryGeneric({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.steps.stepStats, args),
    }),
    /** The graph a workflow runs now and its `version`, as registered, so a diagram can be matched to the version running. */
    workflow: internalQueryGeneric({
      args: { workflow: v.string() },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.workflows.get, args),
    }),
    /**
     * Each installed workflow's budget limits, or null for one not registered, so a worker asks `take` only for steps a
     * budget can admit (`@jive-sh/workflow-platform`'s `WorkerFunctions.budgets`). It reads only the workflow rows, which
     * change only on registration and `setBudgets`, so Convex answers it from its cache; `installedWorkflows` reads the
     * task counts too, which every timer tick changes.
     */
    budgets: internalQueryGeneric({
      args: {},
      handler: async (ctx) => {
        const rows = []
        for (const workflow of list) {
          const name = workflow.definition.name
          const registered = await ctx.runQuery(workflow.component.workflows.get, { workflow: name })
          rows.push({ workflow: name, budgets: registered === null ? null : registered.budgets })
        }
        return rows
      },
    }),
    /** The organization's spending limit against its newest reading (`SpendingLimit`), for the organization's own code. */
    spendingLimit: internalQueryGeneric({
      args: {},
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: (ctx) => readSpendingLimit(ctx),
    }),
    /** Records a reading of what the organization has spent, or a read that failed, for the spending limit to judge. */
    recordSpendingReading: internalMutationGeneric({
      args: spendingReadArgs,
      returns: v.null(),
      handler: async (ctx, args) => {
        await recordSpendingReading(ctx, args)
        return null
      },
    }),
    /**
     * Gives a worker the task that has waited longest in front of any of its steps, across every installed workflow: each
     * component says when its candidate entered its queue, and the oldest is taken, in one transaction. A workflow with an
     * unbound resource is passed over rather than refused, so the others' tasks are still taken. While the organization's
     * spending limit holds, no agent step is given out, so only code steps are taken; a step already running goes on.
     */
    take: internalMutationGeneric({
      args: {
        worker: v.string(), steps: stepsValidator, leaseMs: v.number(), modelPriority: v.optional(v.boolean()),
        modelGroups: v.optional(v.boolean()), modelReports: v.optional(v.array(modelReport)), managed: v.optional(v.boolean()),
      },
      handler: async (ctx, args) => {
        if (args.worker.startsWith("compute:")) {
          const name = args.steps[0]?.workflow
          if (!name) return null
          const preparation = await ctx.db.query("computePreparation").unique()
          if (!preparation?.active || preparation.organization !== input.connectors.organization) return null
          const workflow = installed(name)
          // A task may have waited across a deploy or rebind. Re-resolve before any queue or model claim.
          if (!(await computeTakeAllowed({
            db: ctx.db, device: args.worker, steps: args.steps, workerScopedPool: preparation.workerScopedPool,
            definition: workflow.definition, registered: await ctx.runQuery(workflow.component.workflows.get, { workflow: name }),
            requirements: await resources.requirementsFor(ctx, name),
          }))) return null
        }
        const reports = new Map<string, ModelReport>()
        const draining = new Map<string, WorkflowGraph>()
        for (const report of args.modelReports ?? []) {
          const { workflow, account, device, version } = report
          if (device !== args.worker || device.startsWith("compute:") ||
              !args.steps.some(one => one.workflow === workflow)) continue
          const { component, definition } = installed(workflow)
          const grants = resources.workerResources(workflow)
          const source = Option.getOrUndefined(definition.package)
          const registered = await ctx.runQuery(component.workflows.get, { workflow })
          if (!grants.length || !source || registered?.package?.version !== version ||
              registered.package.name !== source.name || registered.package.repository !== source.repository) continue
          // While registration is held, a matching old worker can finish its resource-free graph.
          // It receives none of the incoming package's model grants, even when step names coincide.
          if (source.version !== version) {
            if (!registered.graph.modelGroups && !Object.keys(registered.graph.resources ?? {}).length &&
                Object.keys(definition.graph.resources ?? {}).every(name => grants.includes(name))) {
              draining.set(workflow, registered.graph)
            }
            continue
          }
          if (compareValues(registered.graph, definition.graph) !== 0) continue
          const offers = args.managed && args.modelGroups ? permittedOffers(definition.graph, grants, report.offers) : []
          const current = { workflow, account, device, version, offers }
          reports.set(workflow, current)
          if (!args.modelGroups || !args.managed) continue
          const previous = await resources.reportOf(ctx, workflow, account)
          const snapshot = { ...current, expiresAt: Date.now() + MODEL_REPORT_TTL_MS }
          if (previous) await ctx.db.replace(previous._id, snapshot)
          else await ctx.db.insert("workerModelReports", snapshot)
        }
        // Only a take that asks for agent steps reads the limit, so recording a reading never makes a code step's take retry.
        const agent = ({ workflow, step }: typeof args.steps[number]) =>
          (draining.get(workflow) ?? installed(workflow).definition.graph).steps.some(one => one.id === step && one.kind === "agent")
        const held = args.steps.some(agent) && (await readSpendingLimit(ctx)).holds
        const steps = held ? args.steps.filter((step) => !agent(step)) : args.steps
        type Model = NonNullable<Awaited<ReturnType<typeof resources.firstAvailableModel>>> & { modelChoice?: SelectedModel }
        type EligibleStep = typeof steps[number] & { drainOnly?: true }
        type Candidate = { workflow: InstalledWorkflow; enteredAt: number; steps: EligibleStep[]; models: Map<string, Model> }
        let oldest: Candidate | null = null
        for (const name of new Set(steps.map((step) => step.workflow))) {
          const workflow = installed(name)
          if (resources.workerResources(name).length && !reports.has(name) && !draining.has(name)) continue
          if ((await resources.unboundFor(ctx, name)).length > 0) continue
          const eligible: EligibleStep[] = []
          const models = new Map<string, Model>()
          for (const offered of steps.filter((step) => step.workflow === name)) {
            const graph = draining.get(name) ?? workflow.definition.graph
            const step = graph.steps.find((one) => one.id === offered.step)
            if (draining.has(name)) {
              if (step && !step.machine && !step.access?.resources?.length) eligible.push({ ...offered, drainOnly: true })
              continue
            }
            const report = reports.get(name)
            if (!step || !resources.additionalModels(name, offered.step, report)) continue
            if (step.modelGroup !== undefined) {
              const group = graph.modelGroups?.[step.modelGroup]
              if (!args.modelGroups || !group || await ctx.runMutation(workflow.component.worker.oldestTakeable, { steps: [offered] }) === null) continue
              const bound = await resources.boundFor(ctx, offered)
              const selected = await resources.selectModel(ctx, name, group, bound ?? {}, report)
              if (!selected) continue
              models.set(offered.step, selected)
              eligible.push(offered)
              continue
            }
            const names = generativeResourceNames(graph, step)
            if (names.length) {
              if (!args.modelPriority || await ctx.runMutation(workflow.component.worker.oldestTakeable, { steps: [offered] }) === null) continue
              const bound = await resources.boundFor(ctx, offered)
              const model = await resources.firstAvailableModel(ctx, name, names, bound ?? {})
              if (model === null) continue
              models.set(offered.step, model)
            }
            eligible.push(offered)
          }
          if (eligible.length === 0) continue
          const enteredAt = await ctx.runMutation(workflow.component.worker.oldestTakeable, { steps: eligible })
          if (enteredAt !== null && (oldest === null || enteredAt < oldest.enteredAt)) oldest = { workflow, enteredAt, steps: eligible, models }
        }
        if (oldest === null) return null
        const taken = await ctx.runMutation(oldest.workflow.component.worker.take, {
          worker: args.worker, leaseMs: args.leaseMs, steps: oldest.steps.map(offered => {
            const modelChoice = oldest.models.get(offered.step)?.modelChoice
            return modelChoice ? { ...offered, modelChoice } : offered
          }),
        })
        if (taken === null || draining.has(taken.workflow)) return taken
        const bound = await resources.boundFor(ctx, { workflow: taken.workflow, step: taken.step })
        const additional = resources.additionalModels(taken.workflow, taken.step, reports.get(taken.workflow))
        const selected = oldest.models.get(taken.step)
        const choice = selected?.modelChoice
        if (!additional || choice?.resource !== taken.modelChoice?.resource || choice?.model !== taken.modelChoice?.model ||
            choice?.connector !== taken.modelChoice?.connector) throw new Error("The claimed model differs from the authorized choice.")
        if (selected) {
          const { resource, binding, previous, connection, instance } = selected
          const claim = { workflow: taken.workflow, run: taken.run, resource, binding, connection, instance, ...(choice && { model: choice.model }) }
          if (previous) await ctx.db.replace(previous, claim)
          else await ctx.db.insert("modelRunClaims", claim)
        }
        const graph = oldest.workflow.definition.graph
        const group = graph.steps.find(step => step.id === taken.step)?.modelGroup
        const alternatives = group === undefined ? [] : graph.modelGroups?.[group]?.choices ?? []
        const ordinary = Object.entries(bound ?? {}).filter(([name]) => !alternatives.some(one => one.resource === name))
        const bindings = choice && selected ? { ...Object.fromEntries(ordinary), ...additional, [choice.resource]: selected.binding } : bound
        return { ...taken, ...(bindings !== undefined ? { resources: bindings } : {}), ...(selected ? { modelResource: selected.resource } : {}) }
      },
    }),
    complete: internalMutationGeneric({
      args: {
        workflow: v.string(),
        run: v.string(),
        endState: v.string(),
        fields: v.optional(v.any()),
        files: v.optional(v.array(taskFileValidator)),
        measurements: v.optional(stepMeasurementsValidator),
        note: v.optional(v.string()),
        /** From a step that syncs a declared item list: every item on it, each checked like a task's fields. */
        listed: v.optional(v.array(v.any())),
        /** Writes to other tasks (`StepOutcome.others`), applied with the run's own result in this one transaction. */
        others: v.optional(
          v.array(
            v.object({
              workflow: v.string(),
              task: v.string(),
              fields: v.optional(v.any()),
              files: v.optional(v.array(taskFileValidator)),
              note: v.string(),
              requeue: v.optional(v.object({ event: v.string() })),
            }),
          ),
        ),
      },
      returns: v.null(),
      handler: async (ctx, args) => {
        const { others, ...own } = args
        const skippedOthers: Array<{ workflow: string; task: string; reason: string }> = []
        if (others !== undefined && others.length > 0) {
          const run = await runOfStep(ctx, { workflow: args.workflow, run: args.run })
          for (const other of others) refuseOutsideAccess({ run, workflow: other.workflow, writes: true })
          for (const other of others) {
            const skip = (reason: string) => skippedOthers.push({ workflow: other.workflow, task: other.task, reason })
            if (other.workflow === args.workflow && other.task === run.task) {
              skip("it is the run's own task, whose result is the run's own outcome")
              continue
            }
            const target = installed(other.workflow).component
            const current = await ctx.runQuery(target.tasks.get, { task: other.task })
            if (current === null) {
              skip(`there is no such task in ${other.workflow}`)
              continue
            }
            const fields = other.fields === undefined ? undefined : checkedFields(other.workflow, { ...current.fields, ...other.fields })
            const files =
              other.files === undefined
                ? undefined
                : [...current.files.filter((file: { name: string }) => !other.files!.some((added) => added.name === file.name)), ...other.files]
            const reason = await ctx.runMutation(target.tasks.writeOther, {
              task: other.task,
              note: other.note,
              by: { workflow: args.workflow, step: run.step, task: run.task },
              ...(fields !== undefined ? { fields } : {}),
              ...(files !== undefined ? { files } : {}),
              ...(other.requeue !== undefined ? { requeue: other.requeue } : {}),
            })
            if (reason !== null) skip(reason)
          }
        }
        return ctx.runMutation(installed(args.workflow).component.worker.complete, {
          ...own,
          ...(args.fields !== undefined ? { fields: checkedFields(args.workflow, args.fields) } : {}),
          ...(args.listed !== undefined ? { listed: args.listed.map((item) => checkedFields(args.workflow, item)) } : {}),
          ...(skippedOthers.length > 0 ? { skippedOthers } : {}),
        })
      },
    }),
    /**
     * Tasks of `in` that a running step's run asks for (`Tasks.find`): those whose fields equal `where`, narrowed by
     * `at`, at most `limit`, with their fields, files, notes and place. Refused unless the step's access lists `in`.
     */
    findTasks: internalQueryGeneric({
      args: { workflow: v.string(), run: v.string(), in: v.string(), where: v.optional(v.any()), at: v.optional(placeRefValidator), limit: v.number() },
      handler: async (ctx, args) => {
        const run = await runOfStep(ctx, { workflow: args.workflow, run: args.run })
        refuseOutsideAccess({ run, workflow: args.in, writes: false })
        const found = await ctx.runQuery(installed(args.in).component.tasks.find, {
          workflow: args.in,
          limit: args.limit,
          ...(args.where !== undefined ? { where: args.where } : {}),
          ...(args.at !== undefined ? { at: args.at } : {}),
        })
        return found.map((task: Record<string, unknown>) => ({ ...task, workflow: args.in }))
      },
    }),
    /**
     * A retention pass over every workflow now, or as if at `now` (unix milliseconds): each deletes the records it no
     * longer keeps (`retentionOf`). The same pass runs on its own once a day; this one is for a person or a test.
     */
    prune: internalActionGeneric({
      args: { now: v.optional(v.number()) },
      handler: async (ctx, args) => {
        const passes = []
        for (const workflow of list) {
          const pass = await ctx.runAction(workflow.component.retention.pruneNow, { workflow: workflow.definition.name, ...(args.now !== undefined ? { now: args.now } : {}) })
          passes.push({ workflow: workflow.definition.name, ...pass })
        }
        return passes
      },
    }),
    /** One step's runs, newest first, a page at a time, from `since` when given: each with its task, try, times, end, agent, spend and transcripts. */
    stepRuns: internalQueryGeneric({
      args: { workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.steps.stepRuns, args),
    }),
    fail: internalMutationGeneric({
      args: { workflow: v.string(), run: v.string(), error: v.string(), measurements: v.optional(stepMeasurementsValidator), outside: v.optional(outsideFailureValidator) },
      returns: v.null(),
      handler: (ctx, args) => {
        const { workflow, ...failure } = args
        return ctx.runMutation(installed(workflow).component.worker.fail, failure)
      },
    }),
    heartbeat: internalMutationGeneric({
      args: { workflow: v.string(), run: v.string(), leaseMs: v.number() },
      returns: v.null(),
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.worker.heartbeat, { run: args.run, leaseMs: args.leaseMs }),
    }),
    /**
     * Scheduled by a parent's component when a task enters a sub-workflow step: creates one task in the sub-workflow's
     * component per entry and records each one's id on the parent. A few entries per transaction, the rest scheduled
     * after them: each entry costs two component calls, and a parent listing every function of a game (2,779 on
     * 2026-11-29) would pass Convex's one-second limit in one, so none would ever be made.
     */
    startSubWorkflowTasks: internalMutationGeneric({
      args: {
        parent: v.object({ workflow: v.string(), step: v.string(), task: v.string(), flow: v.string() }),
        workflow: v.string(),
        entries: v.array(v.object({ entryIndex: v.number(), fields: v.any(), files: v.array(taskFileValidator) })),
      },
      returns: v.null(),
      handler: async (ctx, args) => {
        const child = installed(args.workflow).component
        const parent = installed(args.parent.workflow).component
        for (const entry of args.entries.slice(0, SUB_WORKFLOW_TASKS_PER_TRANSACTION)) {
          // The sweep schedules a hook again for an entry it thinks lost (`sweepSubWorkflowTasks`). Read in this
          // transaction, the record says whether the first one made the task after all, or the parent has left the step.
          const recorded = await ctx.runQuery(parent.tasks.subWorkflowTaskOf, { flow: args.parent.flow, entryIndex: entry.entryIndex })
          if (recorded === null || recorded.task !== undefined) continue
          const task = await ctx.runMutation(child.tasks.create, {
            workflow: args.workflow,
            fields: checkedFields(args.workflow, entry.fields),
            files: entry.files,
            parent: { ...args.parent, entryIndex: entry.entryIndex },
          })
          await ctx.runMutation(parent.tasks.recordSubWorkflowTask, { flow: args.parent.flow, entryIndex: entry.entryIndex, task })
        }
        const rest = args.entries.slice(SUB_WORKFLOW_TASKS_PER_TRANSACTION)
        if (rest.length > 0) await ctx.scheduler.runAfter(0, workflowHook("startSubWorkflowTasks"), { ...args, entries: rest })
        return null
      },
    }),
    /**
     * Scheduled by a sub-workflow's component when one of its tasks ends: tells the parent's component, which collects
     * its fields or copies the ones it `returns`, and ends its step once every child has ended. A child at an end state
     * one of its change events resumes is parked, not done, so the parent's step waits on and hears of it only when it
     * ends for good.
     */
    subWorkflowTaskEnded: internalMutationGeneric({
      args: { parent: parentRefValidator, task: v.string(), workflow: v.string(), endState: v.string(), fields: v.any() },
      returns: v.null(),
      handler: async (ctx, args) => {
        if (resumableEndsOf(installed(args.workflow).definition.graph).has(args.endState)) return null
        return ctx.runMutation(installed(args.parent.workflow).component.tasks.subWorkflowTaskEnded, {
          flow: args.parent.flow,
          entryIndex: args.parent.entryIndex,
          endState: args.endState,
          fields: args.fields,
          task: args.task,
          workflow: args.workflow,
        })
      },
    }),
    /**
     * Sends again what a sub-workflow step lost, in every workflow with one, each in a transaction of its own: an entry
     * whose task a timed-out hook never made, or a fan-out whose next batch was lost (the component's
     * `sweepSubWorkflowSteps`). Only what has waited `olderThanMs` is sent, and nothing is made twice.
     */
    sweepSubWorkflowTasks: internalActionGeneric({
      args: { olderThanMs: v.number() },
      returns: v.array(v.object({ workflow: v.string(), restarted: v.number(), continued: v.number() })),
      handler: async (ctx, args) => {
        const swept = []
        for (const workflow of list.filter((one) => one.definition.graph.steps.some((step) => step.workflow !== undefined))) {
          const name = workflow.definition.name
          const result = await ctx.runMutation(workflow.component.tasks.sweepSubWorkflowSteps, { workflow: name, olderThanMs: args.olderThanMs, upTo: 100 })
          swept.push({ workflow: name, ...result })
        }
        return swept
      },
    }),
  }
}
