import { defineApp } from "convex/server"
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js"
import github from "jive-connector-github/convex.config.js"
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js"
import { connectors, workflowNames } from "./installed"

/**
 * The organization's Convex app, its server, hosted by Jive (managed) or self-hosted. It installs the workflow
 * platform's component once for each workflow `installed.ts` names, under that name, and each connector in
 * `installed.ts` under its mount name, sealing under this server's own `CONNECTION_KEY`. It reads the workflows' names
 * alone, never their definitions, because Convex evaluates this config within one second on every push. A connector
 * joins by importing its component here (`import github from "jive-connector-github/convex.config.js"`) and adding it
 * to `components` below, with the environment it takes besides `CONNECTION_KEY`. GitHub's `REQUIRE_ACCOUNT_ACTIVATION`
 * keeps the organization on its first GitHub account until the app activates more, so one account writes to this
 * repository.
 */
const app = defineApp({ env: connectorAppEnv })
installWorkflows({ app, component: workflowPlatform, workflowNames })
installConnectors({ app, installed: connectors, components: {
  github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
} })

export default app
