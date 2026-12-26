import { defineApp } from "convex/server"
import { v } from "convex/values"
import computeDigitalOcean from "jive-connector-digitalocean/convex.config.js"
import github from "jive-connector-github/convex.config.js"
import { connectorAppEnv, installConnectors } from "../../app/index"
import { connectors } from "./installed"
import signer from "./signer/convex.config"

/** The fixture's own addresses for GitHub's and DigitalOcean's APIs: fakes the test serves on this machine. */
const app = defineApp({ env: { ...connectorAppEnv, GITHUB_API_URL: v.optional(v.string()), DIGITALOCEAN_API_URL: v.optional(v.string()) } })
installConnectors({
  app,
  installed: connectors,
  components: {
    github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true", GITHUB_API_URL: app.env.GITHUB_API_URL } },
    computeDigitalOcean: { component: computeDigitalOcean, env: { WORKER_SCOPED_POOL: "jive-compute-test", WORKER_REPORT_URL: app.env.WORKER_REPORT_URL, DIGITALOCEAN_API_URL: app.env.DIGITALOCEAN_API_URL } },
    signer: { component: signer, env: {} },
  },
})
export default app
