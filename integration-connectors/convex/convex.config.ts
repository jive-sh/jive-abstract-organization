import { defineApp } from "convex/server";
import computeDigitalOcean from "jive-connector-digitalocean/convex.config.js";
import digitalOceanManifest from "jive-connector-digitalocean/package.json";
import github from "jive-connector-github/convex.config.js";
import githubManifest from "jive-connector-github/package.json";
import { connectorAppEnv, installConnectors, type ConnectorEnvManifest } from "../../app/index";
import { connectors } from "./installed";
import signer from "./signer/convex.config";

const signerManifest: ConnectorEnvManifest = {
  jive: { connector: { environment: ["CONNECTION_KEY", "SIGNER_CUSTOM_TAG"] } },
};

/**
 * Every connector's app env (including `GITHUB_API_URL`, `WORKER_REPORT_URL`, `DIGITALOCEAN_API_URL`, and the custom
 * connector's `SIGNER_CUSTOM_TAG`) is derived from each connector's manifest plus `CONNECTION_KEY`.
 */
const components = {
  github: { component: github, manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
  computeDigitalOcean: { component: computeDigitalOcean, manifest: digitalOceanManifest, env: { WORKER_SCOPED_POOL: "jive-compute-test" } },
  signer: { component: signer, manifest: signerManifest, env: {} },
};
const app = defineApp({ env: connectorAppEnv(components) });
installConnectors({ app, installed: connectors, components });
export default app;
