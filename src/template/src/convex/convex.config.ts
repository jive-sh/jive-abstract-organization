import { defineApp } from "convex/server"
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js"
import gitHostGithub from "jive-connector-git-host-github/convex.config.js"
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js"
import { connectors, workflows } from "./installed"

/**
 * The organization's Convex app, its server, hosted by Jive (managed) or self-hosted. It installs the workflow
 * platform's component once for each workflow in `installed.ts`, under the workflow's name, and each connector in
 * `installed.ts` under its mount name, sealing under this server's own `CONNECTION_KEY`. A connector joins by importing
 * its component here (`import gitHostGithub from "jive-connector-git-host-github/convex.config.js"`) and adding it to
 * `components` below, with the environment it takes besides `CONNECTION_KEY`.
 */
const app = defineApp({ env: connectorAppEnv })
installWorkflows({ app, component: workflowPlatform, workflows })
installConnectors({ app, installed: connectors, components: {
  gitHostGithub: { component: gitHostGithub },
} })

export default app
