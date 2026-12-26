import type { OrganizationWorkflow } from "jive-abstract-organization/app/index.js";

/**
 * The definitions of the workflows `installed.ts` names, each package's from its `<package>/workflows`, which loads
 * every step's code. The workflow functions and member view import this list, never `convex.config.ts`,
 * which installs the workflows' components by their names alone. None yet.
 */
export const workflows: ReadonlyArray<OrganizationWorkflow> = [];
