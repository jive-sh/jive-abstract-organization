import type { Workflow } from "@jive-sh/workflow-platform"

/** The fixture runs no workflow, as an organization's `installedWorkflows.ts` lists none. */
export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []
