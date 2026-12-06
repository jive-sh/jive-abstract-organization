import { paginationOptsValidator, queryGeneric } from "convex/server"
import { ConvexError, v } from "convex/values"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import type { Workflow } from "@jive-sh/workflow-platform"
import { placeRefValidator } from "@jive-sh/workflow-platform"
import { type InstalledWorkflow, readInstalledOverview } from "./functions"
import { installedByName } from "./install"
import { requireWorkflowPerson } from "./person"

/**
 * WHAT A MEMBER SEES of the organization's workflows: the reads `@jive-sh/workflow-platform`'s dashboard makes
 * (`WorkforceQueries`: `workflow`, `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`), each under the same name and
 * arguments, and `list`, every installed workflow with its counts. The app exports them from its `workflowView` module
 * and hands that module's references to `mountWorkflowView` as they are. Each answers only a person of this
 * organization, by the token Jive's server signed for them; a worker's or a CI job's token reads nothing. They change
 * nothing.
 *
 * `workflows` and `components` are the ones `workflowFunctions` is given: the organization's list, and the app's
 * components, each found under its workflow's name.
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
    /** The tasks on each line, in each step and at each end state of a workflow. */
    counts: queryGeneric({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        await member(ctx)
        return ctx.runQuery(componentOf(args.workflow).workflows.counts, args)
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
        return ctx.runQuery(componentOf(args.workflow).steps.stepRuns, args)
      },
    }),
    /** One task's record, for its name in a panel. */
    task: queryGeneric({
      args: { workflow: v.string(), task: v.string() },
      handler: async (ctx, args) => {
        await member(ctx)
        return ctx.runQuery(componentOf(args.workflow).tasks.get, { task: args.task })
      },
    }),
  }
}
