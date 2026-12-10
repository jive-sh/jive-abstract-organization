import type { Workflow } from "@jive-sh/workflow-platform"
import { githubIdentity } from "jive-connector-github"
import type { InstalledConnector } from "jive-abstract-organization/app/index.js"
import manifest from "../../package.json"

/**
 * The Jive organization this server is, as `package.json` names it for the deploy (`jive.organization.name`): the name
 * its connectors keep its connections under, and the audience of every token for it.
 */
export const organization: string = manifest.jive.organization.name

/**
 * The workflows the organization runs, each a definition a workflow package exports from `<package>/workflows`. Both
 * `convex.config.ts` (their components) and `workflows.ts` (the functions over them) read this list, and each workflow
 * in it is installed once. None yet.
 */
export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []

/**
 * The connectors the organization installs, each a dependency in `package.json`: the name its component is mounted
 * under and the connector package's own identity (`githubIdentity`: its system, its name and how a person signs in).
 * `requestedResources` lets an owner pick, at sign-in, which of the connector's resource types to enable.
 * `convex.config.ts` mounts each one's component under that name, and `connectors.ts` and `workflows.ts` read their
 * connections. A GitHub sign-in that enables repositories lets this server commit added packages to its own repository.
 */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: githubIdentity, requestedResources: true },
]
