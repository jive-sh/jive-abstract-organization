import { defineApp } from "convex/server";
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js";
import backendHostConvex from "jive-connector-convex/convex.config.js";
import backendHostConvexManifest from "jive-connector-convex/package.json";
import github from "jive-connector-github/convex.config.js";
import githubManifest from "jive-connector-github/package.json";
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js";
import { connectors, workflowNames } from "./installed";

/**
 * The organization's Convex app, its server, hosted by Jive (managed) or self-hosted. It installs the workflow
 * platform's component once for each workflow `installed.ts` names, under that name, and each connector in
 * `installed.ts` under its mount name, sealing under this server's own `CONNECTION_KEY`. It reads the workflows' names
 * alone, never their definitions, because Convex evaluates this config within one second on every push. A connector
 * joins by importing its component (`import github from "jive-connector-github/convex.config.js"`) and manifest
 * (`import githubManifest from "jive-connector-github/package.json"`) here and adding it to `components` below, with
 * any static overrides besides `CONNECTION_KEY`; `connectorAppEnv(components)` declares every other variable from the
 * installed connectors' manifests on the app, and `installConnectors` wires each connector only what its own manifest
 * declares. GitHub's `REQUIRE_ACCOUNT_ACTIVATION` keeps the organization on its first GitHub account until the app
 * activates more, so one account writes to this repository.
 */
const components = {
  backendHostConvex: { component: backendHostConvex, manifest: backendHostConvexManifest, env: {} },
  github: { component: github, manifest: githubManifest, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
};
const app = defineApp({ env: connectorAppEnv(components) });
installWorkflows({ app, component: workflowPlatform, workflowNames });
installConnectors({ app, installed: connectors, components });

export default app;
