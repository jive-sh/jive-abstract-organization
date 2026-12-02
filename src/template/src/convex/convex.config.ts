import { defineApp } from "convex/server"
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js"
import { installWorkflows } from "jive-abstract-organization/app/index.js"
import { workflows } from "./installed"

/**
 * The organization's Convex app, its server, hosted by Jive (managed) or self-hosted. It installs the workflow
 * platform's component once for each workflow in `installed.ts`, under the workflow's name.
 */
const app = defineApp()
installWorkflows({ app, component: workflowPlatform, workflows })

export default app
