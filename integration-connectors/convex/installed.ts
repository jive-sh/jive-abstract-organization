import type { Workflow } from "@jive-sh/workflow-platform"
import type { InstalledConnector } from "../../app/index"
import { digitalOceanIdentity } from "jive-connector-digitalocean"
import { githubIdentity } from "jive-connector-github"

/** The organization the fixture's server is: the one its connectors keep connections for, and its tokens' audience. */
export const organization = "fixture"

export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []

/** Two real connectors, as an organization's `installed.ts` lists them. GitHub's also hosts Pages sites. */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: githubIdentity, requestedResources: true },
  { mount: "computeDigitalOcean", identity: digitalOceanIdentity, requestedResources: true },
]
