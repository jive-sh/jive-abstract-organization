import { defineApp } from "convex/server";
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js";
import { installWorkflows } from "../../app/index";
import { workflowNames } from "./installed";

const app = defineApp();
installWorkflows({ app, component: workflowPlatform, workflowNames });
export default app;
