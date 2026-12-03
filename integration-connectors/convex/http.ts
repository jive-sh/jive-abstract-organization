import { componentsGeneric, httpRouter } from "convex/server"
import { computeFunctions, connectorFunctions, installCiHttp, PAGES_UPLOAD_PATH, pipelineSiteFunctions } from "../../app/index"
import { connectors, organization } from "./installed"

const compute = computeFunctions({ organization, mount: "computeDigitalOcean", system: "digitalocean", components: componentsGeneric() })
const http = httpRouter()
http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport })
const api = connectorFunctions({ organization, installed: connectors, components: componentsGeneric() })
const pages = pipelineSiteFunctions({ organization, mount: "staticSiteHostGithubPages", components: componentsGeneric(), module: "pipelineSites" })
installCiHttp(http, { organization, operations: { ...api.ci, ...compute.ci, ...pages.ci }, githubActionsJwks: process.env.CI_FIXTURE_JWKS })
http.route({ path: PAGES_UPLOAD_PATH, method: "POST", handler: pages.upload })
export default http
