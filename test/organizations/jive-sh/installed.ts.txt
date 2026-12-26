import { workflowNames as computeCheckWorkflowNames } from "jive-agentic-workflow-compute-check/workflow-names";
import { workflowNames as commandDocMaintenanceWorkflowNames } from "jive-agentic-workflow-command-doc-maintenance/workflow-names";
import { workflowNames as commentAnsweringWorkflowNames } from "jive-agentic-workflow-comment-answering/workflow-names";
import { workflowNames as skillRefinementWorkflowNames } from "jive-agentic-workflow-skill-refinement/workflow-names";
import type { InstalledConnector } from "jive-abstract-organization/app/index.js";
import { convexIdentity } from "jive-connector-convex";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { cloudflareIdentity } from "jive-connector-cloudflare";
import { githubIdentity } from "jive-connector-github";
import { mapleIdentity } from "jive-connector-maple";
import { npmIdentity } from "jive-connector-npm";
import { jiraIdentity } from "jive-connector-jira";

export { organization } from "./organization";

// These declarations are supplied by a version-matched managed device. No connector connection is granted.
export const workerModelResources = {
  skillRefinement: ["writer1", "writer2", "writer3", "writer4", "jev"],
} as const;

/**
 * The names of the workflows the organization runs, each package's from its `<package>/workflow-names`, a module that
 * imports nothing. `convex.config.ts` installs one component per name, and Convex evaluates that config within one
 * second on every push, so it loads none of the workflows' code. Their definitions are in `installedWorkflows.ts`, and
 * `workflows.ts` refuses definitions that name other workflows than these.
 */
export const workflowNames: ReadonlyArray<string> = [
  ...computeCheckWorkflowNames,
  ...commentAnsweringWorkflowNames,
  ...skillRefinementWorkflowNames,
  ...commandDocMaintenanceWorkflowNames,
];

/**
 * The connectors the organization installs, each a dependency in `package.json`: the name its component is mounted
 * under, the one Jive's server mounted it under, and the connector package's own identity (its system, its name and how a
 * person signs in).
 * `convex.config.ts` mounts each one's component under that name.
 */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: githubIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "packageRegistryNpm", identity: npmIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "backendHostConvex", identity: convexIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "taskBoardJira", identity: jiraIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "cloudflare", identity: cloudflareIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "computeDigitalOcean", identity: digitalOceanIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "maple", identity: mapleIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
];
