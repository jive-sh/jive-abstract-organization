import { componentsGeneric, httpRouter } from "convex/server";
import { CONNECTOR_DEFAULTS, connectorFunctions, installCiHttp, lockCallback } from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";

const http = httpRouter();
const functions = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, components: componentsGeneric() });
installCiHttp(http, { organization, installed: connectors, operations: functions.ci, lockPreparation: lockCallback("dependencies") });
export default http;
