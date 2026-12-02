import { ConvexError } from "convex/values"

/** What installing reads of a workflow: its name, which its component is installed under. */
interface NamedWorkflow {
  readonly name: string
}

/** Refuses a list naming one workflow twice: each workflow has one component, so one queue, one set of budgets and one lock. */
const refuseNamedTwice = (workflows: ReadonlyArray<NamedWorkflow>): void => {
  const twice = [...new Set(workflows.map((workflow) => workflow.name).filter((name, index, names) => names.indexOf(name) !== index))]
  if (twice.length > 0) {
    throw new ConvexError({ tag: "WorkflowListedTwice", message: `the organization lists ${twice.join(", ")} more than once; each workflow is installed once` })
  }
}

/**
 * Installs `component`, the workflow platform's (`@jive-sh/workflow-platform/component/convex.config.js`), once for each
 * workflow the organization runs, under the workflow's name, in the organization's `convex.config.ts`. `workflows` is
 * the organization's own list, the one `workflowFunctions` is given, so the components and the functions over them never
 * disagree. The config imports the component itself: Convex's CLI finds a component only where the app's config imports
 * it, and a push whose config reaches it through another module fails.
 */
export const installWorkflows = <Component>(input: {
  readonly app: { use(component: NoInfer<Component>, options: { readonly name: string }): unknown }
  readonly component: Component
  readonly workflows: ReadonlyArray<NamedWorkflow>
}): void => {
  refuseNamedTwice(input.workflows)
  for (const workflow of input.workflows) input.app.use(input.component, { name: workflow.name })
}

/** The installed workflows by name, refusing a list that names one twice. */
export const installedByName = <Installed extends { readonly definition: NamedWorkflow }>(workflows: ReadonlyArray<Installed>): ReadonlyMap<string, Installed> => {
  refuseNamedTwice(workflows.map((workflow) => workflow.definition))
  return new Map(workflows.map((workflow) => [workflow.definition.name, workflow]))
}
