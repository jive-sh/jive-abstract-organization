import { makeFunctionReference, mutationGeneric, paginationOptsValidator, queryGeneric } from "convex/server"
import { ConvexError, v } from "convex/values"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { Workflow } from "@jive-sh/workflow-platform"
import { budgetsValidator, placeRefValidator, SpendingLimit } from "@jive-sh/workflow-platform"
import { type InstalledWorkflow, readInstalledOverview } from "./functions"
import { generativeResourceNames } from "@jive-sh/workflow-platform"
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows"
import { installedByName } from "./install"
import { requireWorkflowPerson } from "./person"
import { readSpendingLimit, setSpendingLimit } from "./spending-limit"
import { workflowsPaused, writeWorkflowPause } from "./admission"

/** Historical labels come from the claim. Keep the private resource reference inside the component. */
function memberRun<T extends { modelChoice?: { model: string; connector: string } }>(run: T) {
  const { modelChoice, ...rest } = run
  return { ...rest, ...(modelChoice && { modelChoice: { model: modelChoice.model, connector: modelChoice.connector } }) }
}

/**
 * WHAT A MEMBER SEES of the organization's workflows: the reads `@jive-sh/workflow-platform`'s dashboard makes
 * (`workflow`, `activityRuntime`, `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`), each under the same name and
 * arguments, and `list`, every installed workflow with its counts. The app exports them from its `workflowView` module
 * and hands that module's references to `mountWorkflowView` as they are. Each answers only a person of this
 * organization, by the token Jive's server signed for them; a worker's or a CI job's token reads nothing. They change
 * nothing, except the owner controls that change run limits, budgets, spending limits, or pause workflow admission.
 *
 * `workflows` and `components` are the ones `workflowFunctions` is given: the organization's workflow definitions
 * (`installedWorkflows.ts`), and the app's components, each found under its workflow's name.
 */
export const workflowViewFunctions = (input: {
  readonly organization: string
  readonly workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>>
  readonly components: Readonly<Record<string, object>>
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
  const componentOf = (name: string): ComponentApi<any> => {
    const workflow = byName.get(name)
    if (workflow === undefined) throw new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${name} is not installed in this organization` })
    return workflow.component
  }
  const member = (ctx: Parameters<typeof requireWorkflowPerson>[0]) => requireWorkflowPerson(ctx, { organization: input.organization, ownerOnly: false })

  return {
    workflowPause: queryGeneric({
      args: {},
      returns: v.boolean(),
      handler: async (ctx) => {
        await member(ctx)
        return workflowsPaused(ctx)
      },
    }),
    /** The flag and all registered component gates change in the same transaction. */
    setWorkflowPause: mutationGeneric({
      args: { paused: v.boolean() },
      returns: v.null(),
      handler: async (ctx, { paused }) => {
        await requireWorkflowPerson(ctx, { organization: input.organization, ownerOnly: true })
        await writeWorkflowPause(ctx, paused)
        for (const { component, definition } of list) {
          await ctx.runMutation(component.workflows.setPaused, { workflow: definition.name, paused })
        }
        return null
      },
    }),
    /** Every installed workflow, in install order, with its version, its tasks queued, in steps and at each end state, and its budgets. */
    list: queryGeneric({
      args: {},
      handler: async (ctx) => {
        await member(ctx)
        return readInstalledOverview(ctx, list)
      },
    }),
    /** The graph a workflow runs now and its version, as registered. */
    workflow: queryGeneric({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        await member(ctx)
        return ctx.runQuery(componentOf(args.workflow).workflows.get, args)
      },
    }),
    activityRuntime: queryGeneric({
      args: { workflow: v.string(), asOf: v.number() },
      handler: async (ctx, args) => {
        await member(ctx)
        const runtime = await ctx.runQuery(componentOf(args.workflow).steps.activityRuntime, args)
        if (!runtime || !byName.get(args.workflow)!.definition.graph.modelGroups) return runtime
        const modelGroups = await ctx.runQuery(makeFunctionReference<"query">(`${WORKFLOW_FUNCTIONS_MODULE}:modelGroups`), { workflow: args.workflow })
        return modelGroups === null ? runtime : { ...runtime, modelGroups }
      },
    }),
    /** The tasks on each line, in each step and at each end state of a workflow. */
    counts: queryGeneric({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        await member(ctx)
        const component = componentOf(args.workflow)
        const graph = byName.get(args.workflow)!.definition.graph
        if (graph.steps.some((step) => step.modelGroup !== undefined || generativeResourceNames(graph, step).length > 0)) {
          return ctx.runQuery(makeFunctionReference<"query">(`${WORKFLOW_FUNCTIONS_MODULE}:counts`), args)
        }
        return ctx.runQuery(component.workflows.counts, args)
      },
    }),
    /** The tasks at one place of a workflow's diagram (a line, a step, the queue in front of a step or an end state), oldest first, a page at a time. */
    tasksAt: queryGeneric({
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
      handler: async (ctx, args) => {
        await member(ctx)
        return ctx.runQuery(componentOf(args.workflow).places.tasksAt, args)
      },
    }),
    /** One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`. */
    stepStats: queryGeneric({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) },
      handler: async (ctx, args) => {
        await member(ctx)
        return ctx.runQuery(componentOf(args.workflow).steps.stepStats, args)
      },
    }),
    /** One step's runs, newest first, a page at a time. */
    stepRuns: queryGeneric({
      args: { workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator },
      handler: async (ctx, args) => {
        await member(ctx)
        const runs = await ctx.runQuery(componentOf(args.workflow).steps.stepRuns, args)
        return { ...runs, page: runs.page.map(memberRun) }
      },
    }),
    /** Controls how many tasks can be admitted to one workflow at once; an owner's call only. */
    setRunLimit: mutationGeneric({
      args: { workflow: v.string(), limit: v.union(v.number(), v.null()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        await requireWorkflowPerson(ctx, { organization: input.organization, ownerOnly: true })
        await ctx.runMutation(componentOf(args.workflow).workflows.setRunLimit, args)
        return null
      },
    }),
    /** Sets how many of a workflow's agent steps and code steps may run at once; an owner's call only. */
    setBudgets: mutationGeneric({
      args: { workflow: v.string(), budgets: budgetsValidator },
      returns: v.null(),
      handler: async (ctx, args) => {
        await requireWorkflowPerson(ctx, { organization: input.organization, ownerOnly: true })
        if (!(Number.isInteger(args.budgets.agents) && Number.isInteger(args.budgets.cpu) && args.budgets.agents >= 0 && args.budgets.cpu >= 0)) {
          throw new ConvexError({ tag: "InvalidBudgets", message: "Each limit is a whole number, 0 or more." })
        }
        await ctx.runMutation(componentOf(args.workflow).workflows.setBudgets, args)
        return null
      },
    }),
    /** The organization's spending limit, its newest reading and whether it holds every agent step back now. */
    spendingLimit: queryGeneric({
      args: {},
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: async (ctx) => {
        await member(ctx)
        return readSpendingLimit(ctx)
      },
    }),
    setSpendingLimit: mutationGeneric({
      args: { limit: v.number() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await requireWorkflowPerson(ctx, { organization: input.organization, ownerOnly: true })
        if (!SpendingLimit.isValidSpendingLimit(args.limit)) {
          throw new ConvexError({ tag: "InvalidSpendingLimit", message: "The spending limit is a number, 0 or more." })
        }
        await setSpendingLimit(ctx, { limit: args.limit, at: Date.now() })
        return null
      },
    }),
    /** One task's record, for its name in a panel. */
    task: queryGeneric({
      args: { workflow: v.string(), task: v.string() },
      handler: async (ctx, args) => {
        await member(ctx)
        const task = await ctx.runQuery(componentOf(args.workflow).tasks.get, { task: args.task })
        return task && { ...task, stepRuns: task.stepRuns.map(memberRun) }
      },
    }),
  }
}
