import type { Workflow } from "@jive-sh/workflow-platform"

/**
 * The workflows the organization runs, each a definition a workflow package exports from `<package>/workflows`. Both
 * `convex.config.ts` (their components) and `workflows.ts` (the functions over them) read this list, and each workflow
 * in it is installed once. None yet.
 */
export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []
