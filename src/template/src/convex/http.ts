import { componentsGeneric, httpRouter } from "convex/server"
import { connectorFunctions, installCiHttp } from "jive-abstract-organization/app/index.js"
import { connectors, organization } from "./installed"

const http = httpRouter()
const functions = connectorFunctions({ organization, installed: connectors, components: componentsGeneric() })
installCiHttp(http, { organization, operations: functions.ci })
export default http
