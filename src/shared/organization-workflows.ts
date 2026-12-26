/**
 * The module of an organization's Convex app that exports `workflowFunctions` (`src/convex/workflows.ts` in the
 * template). The deploy runs its `register`, and `register` hands each workflow the handles of its sub-workflow hooks
 * there.
 */
export const WORKFLOW_FUNCTIONS_MODULE = "workflows";
