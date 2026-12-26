import { componentsGeneric, httpRouter } from "convex/server";
import { Option } from "effect";
import { CI_HTTP_DEFAULTS, computeFunctions, CONNECTOR_DEFAULTS, connectorFunctions, installCiHttp } from "../../app/index";
import { connectors, organization } from "./installed";

const compute = computeFunctions({
  organization,
  installed: connectors,
  mount: "computeDigitalOcean",
  system: "digitalocean",
  components: componentsGeneric(),
});
const http = httpRouter();
http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport });
const api = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, components: componentsGeneric() });
installCiHttp(http, {
  ...CI_HTTP_DEFAULTS,
  organization,
  installed: connectors,
  operations: { ...api.ci, ...compute.ci },
  maybePipelineJwks: Option.fromUndefinedOr(process.env["CI_FIXTURE_JWKS"]),
});
export default http;
