import { defineApp } from "convex/server"
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js"
import { installWorkflows } from "../../app/index"
import { workflows } from "./installed"

const app = defineApp()
installWorkflows({ app, component: workflowPlatform, workflows })
export default app
