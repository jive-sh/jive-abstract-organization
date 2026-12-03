import {
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  type Auth,
  paginationOptsValidator,
  type GenericDataModel,
  type GenericQueryCtx,
} from "convex/server"
import { ConvexError, v } from "convex/values"
import { Result } from "effect"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { Workflow } from "@jive-sh/workflow-platform"
import {
  budgetsValidator,
  placeRefValidator,
  type StepAccessGraph,
  stepMeasurementsValidator,
  taskFileValidator,
} from "@jive-sh/workflow-platform"
import { callerOf } from "../callers"
import { installedByName } from "./install"
import { checkWorkflowNeeds, workflowNeedsInput, workflowNeedsResult } from "./needs"
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory"
import { OrganizationResources, resourceBindingArgs, resourceRequirementValidator, unboundResourceValidator } from "./resources"
import { encodedTaskFields } from "./task-fields"

/** One workflow an organization installs: its definition, and the platform's component installed in the app under the workflow's name. */
export interface InstalledWorkflow {
  readonly definition: Workflow.WorkflowDefinition<any, any>
  readonly component: ComponentApi<any>
}

const stepsValidator = v.array(v.object({ workflow: v.string(), step: v.string() }))

/**
 * The Convex functions of an organization's workflows, each routed to the component of the workflow it names. The app
 * functions verify a person's organization token. Runtime operations stay internal, and workers reach the few they may
 * through `workerFunctions`. Task fields are checked
 * against each workflow's task schema here, at the boundary. A workflow is registered with no hooks into another: a task
 * that reaches a sub-workflow step fails there, since nothing hands it to the other workflow.
 *
 * `workflows` is the organization's list, the one `installWorkflows` installs in `convex.config.ts`, and `components` is
 * the app's `components` (generated, or `componentsGeneric()`, which needs no generated code), where each one is found
 * under its workflow's name. `connectors` is the organization's name and its connector list (`installed.ts`, the one
 * `installConnectors` mounts): a resource is bound to one of those connectors' connections, read from them when the
 * binding is checked.
 */
export const workflowFunctions = (input: {
  readonly workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>>
  readonly components: Readonly<Record<string, object>>
  readonly connectors: { readonly organization: string; readonly installed: ReadonlyArray<InstalledConnector> }
}) => {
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
  const resources = new OrganizationResources(byName, inventory)
  const requirePerson = async (ctx: { auth: Auth }, ownerOnly = false) => {
    const answer = callerOf(await ctx.auth.getUserIdentity(), { organization: input.connectors.organization, githubOwnerId: undefined, now: Date.now() })
    if (answer.status !== "allowed" || answer.caller.kind !== "person" || (ownerOnly && answer.caller.role !== "owner")) {
      throw new ConvexError({ tag: "WorkflowAccessRefused", message: ownerOnly
        ? "Only an owner of this organization may change workflow bindings."
        : "Only a member of this organization may read its workflows." })
    }
  }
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
    const step = installed(input.workflow).definition.graph.steps.find((candidate) => candidate.id === run.step)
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

  const installedOverview = async (ctx: GenericQueryCtx<GenericDataModel>) => {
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
                queued: counts.lines.filter((line) => queuedLines.has(line.line)).reduce((sum, line) => sum + line.tasks, 0),
                inSteps: counts.steps.reduce((sum, step) => sum + step.tasks, 0),
                ends: counts.ends,
                budgets: counts.budgets,
              },
      })
    }
    return rows
  }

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
      returns: v.array(resourceRequirementValidator),
      handler: async (ctx, { workflow }) => {
        await requirePerson(ctx)
        return resources.requirementsFor(ctx, installed(workflow).definition.name)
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
    /** Registers every installed workflow, each in a transaction of its own, so many workflows never near Convex's one-second limit on one. */
    register: internalActionGeneric({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        for (const workflow of list) await ctx.runMutation(workflow.component.workflows.register, { graph: workflow.definition.graph })
        return null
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
    /** Binds a resource a workflow declares to one resource (`instance`) of one of the organization's connections. */
    bindResource: internalMutationGeneric({
      args: resourceBindingArgs,
      returns: v.null(),
      handler: async (ctx, args) => {
        await resources.bind(ctx, args)
        return null
      },
    }),
    unbindResource: internalMutationGeneric({
      args: { workflow: v.string(), resource: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await resources.unbind(ctx, args)
        return null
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
      returns: v.array(resourceRequirementValidator),
      handler: async (ctx, { workflow }) => resources.requirementsFor(ctx, installed(workflow).definition.name),
    }),
    createTask: internalMutationGeneric({
      args: { workflow: v.string(), event: v.optional(v.string()), fields: v.any(), files: v.optional(v.array(taskFileValidator)) },
      returns: v.string(),
      handler: async (ctx, args) => {
        await resources.refuseUnbound(ctx, args.workflow)
        return ctx.runMutation(installed(args.workflow).component.tasks.create, { ...args, fields: checkedFields(args.workflow, args.fields) })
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
    counts: internalQueryGeneric({
      args: { workflow: v.string() },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.workflows.counts, args),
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
    /**
     * Gives a worker the task that has waited longest in front of any of its steps, across every installed workflow: each
     * component says when its candidate entered its queue, and the oldest is taken, in one transaction. A workflow with an
     * unbound resource is passed over rather than refused, so the others' tasks are still taken.
     */
    take: internalMutationGeneric({
      args: { worker: v.string(), steps: stepsValidator, leaseMs: v.number() },
      handler: async (ctx, args) => {
        let oldest: { readonly workflow: InstalledWorkflow; readonly enteredAt: number } | null = null
        for (const name of new Set(args.steps.map((step) => step.workflow))) {
          const workflow = installed(name)
          if ((await resources.unboundFor(ctx, name)).length > 0) continue
          const enteredAt = await ctx.runMutation(workflow.component.worker.oldestTakeable, {
            steps: args.steps.filter((step) => step.workflow === name),
          })
          if (enteredAt !== null && (oldest === null || enteredAt < oldest.enteredAt)) oldest = { workflow, enteredAt }
        }
        if (oldest === null) return null
        const name = oldest.workflow.definition.name
        const taken = await ctx.runMutation(oldest.workflow.component.worker.take, { ...args, steps: args.steps.filter((step) => step.workflow === name) })
        if (taken === null) return null
        const bound = await resources.boundFor(ctx, { workflow: taken.workflow, step: taken.step })
        return { ...taken, ...(bound !== undefined ? { resources: bound } : {}) }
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
      args: { workflow: v.string(), run: v.string(), error: v.string(), measurements: v.optional(stepMeasurementsValidator) },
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
  }
}
