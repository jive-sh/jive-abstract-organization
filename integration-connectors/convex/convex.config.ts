import { defineApp } from "convex/server"
import { v } from "convex/values"
import computeDigitalOcean from "jive-connector-compute-digitalocean/convex.config.js"
import gitHostGithub from "jive-connector-git-host-github/convex.config.js"
import staticSiteHostGithubPages from "jive-connector-static-site-host-github-pages/convex.config.js"
import { connectorAppEnv, installConnectors } from "../../app/index"
import { connectors } from "./installed"

/** The fixture's own addresses for GitHub's and DigitalOcean's APIs: fakes the test serves on this machine. */
const app = defineApp({ env: { ...connectorAppEnv, GITHUB_API_URL: v.optional(v.string()), DIGITALOCEAN_API_URL: v.optional(v.string()) } })
installConnectors({
  app,
  installed: connectors,
  components: {
    gitHostGithub: { component: gitHostGithub, env: { REQUIRE_ACCOUNT_ACTIVATION: "true", GITHUB_API_URL: app.env.GITHUB_API_URL } },
    staticSiteHostGithubPages: { component: staticSiteHostGithubPages, env: { REQUIRE_ACCOUNT_ACTIVATION: "true", GITHUB_API_URL: app.env.GITHUB_API_URL } },
    computeDigitalOcean: { component: computeDigitalOcean, env: { WORKER_REPORT_URL: app.env.WORKER_REPORT_URL, DIGITALOCEAN_API_URL: app.env.DIGITALOCEAN_API_URL } },
  },
})
export default app
