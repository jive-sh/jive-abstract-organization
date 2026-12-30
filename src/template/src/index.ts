import { CONNECTOR_SPEC_DEFAULTS, ORGANIZATION_DEFAULTS, connector, createOrganization } from "jive-abstract-organization";
import { convexIdentity } from "jive-connector-convex";
import { githubIdentity } from "jive-connector-github";

export const backendHostConvex = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "backendHostConvex",
  identity: convexIdentity,
});

export const github = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "github",
  identity: githubIdentity,
  componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
});

/**
 * Declarative Infrastructure-as-Code definition of `example-jive-organization`.
 *
 * `jive-organization cicd build` compiles this declaration into the deployable backend under `dist/`, wiring all
 * connectors, workflows, resources, teams, keys, session sync, and HTTP routes automatically. The default `admin` team
 * (`orgPermissions.all`) is always included.
 */
export const organizationDefinition = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: "example-jive-organization",
  connectors: [backendHostConvex, github],
  workflows: [],
  resources: [],
  teams: [],
});

export default organizationDefinition;
