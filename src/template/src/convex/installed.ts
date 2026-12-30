import { convexIdentity } from "jive-connector-convex";
import { githubIdentity } from "jive-connector-github";
import type { InstalledConnector } from "jive-abstract-organization/app/index.js";

export { organization } from "./organization";

/**
 * The names of the workflows the organization runs, each package's names from its `<package>/workflow-names`, a module
 * that imports nothing. `convex.config.ts` installs one component per name, and Convex evaluates that config within one
 * second on every push, so it loads none of the workflows' code. Their definitions are in `installedWorkflows.ts`, and
 * `workflows.ts` refuses definitions that name other workflows than these. None yet.
 */
export const workflowNames: ReadonlyArray<string> = [];

/**
 * The connectors the organization installs, each a dependency in `package.json`: the name its component is mounted
 * under and the connector package's own identity (`githubIdentity`: its system, its name and how a person signs in).
 * `requestedResources` lets an owner pick, at sign-in, which of the connector's resource types to enable. `modelGroups` is
 * for a connector that checks a workflow's models, and `movesFrom` names the connectors one replaces.
 * `convex.config.ts` mounts each one's component under that name, and `connectors.ts` and `workflows.ts` read their
 * connections. A GitHub sign-in that enables repositories lets this server commit added packages to its own repository.
 */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "backendHostConvex", identity: convexIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
  { mount: "github", identity: githubIdentity, requestedResources: true, modelGroups: false, movesFrom: [] },
];
