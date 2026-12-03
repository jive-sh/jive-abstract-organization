import type { Workflow } from "@jive-sh/workflow-platform"
import type { InstalledConnector } from "../../app/index"
import { digitalOceanIdentity } from "jive-connector-compute-digitalocean"
import { githubIdentity } from "jive-connector-git-host-github"
import { githubPagesIdentity } from "jive-connector-static-site-host-github-pages"

/** The organization the fixture's server is: the one its connectors keep connections for, and its tokens' audience. */
export const organization = "fixture"

export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []

/** Three real connectors, as an organization's `installed.ts` lists them. */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "gitHostGithub", identity: githubIdentity },
  { mount: "computeDigitalOcean", identity: digitalOceanIdentity },
  { mount: "staticSiteHostGithubPages", identity: githubPagesIdentity },
]
