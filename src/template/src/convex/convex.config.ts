import { defineApp } from "convex/server"

/**
 * The organization's Convex app, its server, hosted by Jive (managed) or self-hosted. It installs a workflow's component
 * here, beside the workforce's functions in `workforce.ts`, once its workforce runs that workflow.
 */
const app = defineApp()

export default app
