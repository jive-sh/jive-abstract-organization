import { componentsGeneric, httpRouter } from "convex/server"
import { computeFunctions, CONNECTOR_DEFAULTS, connectorFunctions, installCiHttp } from "../../app/index"
import { connectors, organization } from "./installed"

const compute = computeFunctions({ organization, installed: connectors, mount: "computeDigitalOcean", system: "digitalocean", components: componentsGeneric() })
const http = httpRouter()
http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport })
const api = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, components: componentsGeneric() })
installCiHttp(http, { organization, installed: connectors, operations: { ...api.ci, ...compute.ci }, pipelineJwks: process.env.CI_FIXTURE_JWKS })
export default http
