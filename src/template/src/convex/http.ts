import { componentsGeneric, httpRouter } from "convex/server";
import { Option } from "effect";
import {
  CI_HTTP_DEFAULTS,
  CONNECTOR_DEFAULTS,
  connectorFunctions,
  installCiHttp,
  installSessionSyncHttp,
  lockCallback,
} from "jive-abstract-organization/app/index.js";
import { connectors, organization } from "./installed";

const http = httpRouter();
const functions = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, components: componentsGeneric() });
installCiHttp(http, {
  ...CI_HTTP_DEFAULTS,
  organization,
  installed: connectors,
  operations: functions.ci,
  maybeLockPreparation: Option.some(lockCallback("dependencies")),
});
installSessionSyncHttp(http, { organization });
export default http;
