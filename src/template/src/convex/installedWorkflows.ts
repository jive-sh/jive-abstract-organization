import type { Workflow } from "@jive-sh/workflow-platform"

/**
 * The definitions of the workflows `installed.ts` names, each package's from its `<package>/workflows`, which loads
 * every step's code. Only the modules that run workflows import this list (`workflows.ts`), never `convex.config.ts`,
 * which installs the workflows' components by their names alone. None yet.
 */
export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []
