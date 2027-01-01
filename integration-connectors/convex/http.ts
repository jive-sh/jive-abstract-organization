import { componentsGeneric, httpRouter } from "convex/server";
import { Option } from "effect";
import { CI_HTTP_DEFAULTS, CONNECTOR_DEFAULTS, computeFunctions, connectorFunctions, installCiHttp, organizationAuthz } from "../../app/index";
import { connectors, organization } from "./installed";
import { authzPolicy } from "./teams";

const compute = computeFunctions({
  mount: "computeDigitalOcean",
  system: "digitalocean",
  components: componentsGeneric(),
  launcherModule: "computeLauncher",
});
const http = httpRouter();
http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport });
const api = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  ...organizationAuthz(authzPolicy),
  organization,
  installed: connectors,
  components: componentsGeneric(),
});
installCiHttp(http, {
  ...CI_HTTP_DEFAULTS,
  organization,
  installed: connectors,
  operations: api.ci,
  maybePipelineJwks: Option.fromUndefinedOr(process.env["CI_FIXTURE_JWKS"]),
});
export default http;
