import { describe, expect, test } from "bun:test";
import { Option, Result } from "effect";
import { connectorManifestOf } from "../app/dependencies/connector-manifest";
import type { PublishedPackage } from "../app/dependencies/kinds";
import { publishedConnector } from "./connector-versions";

describe("how a connector of the redesign is installed, read from its version document's jive.connector", () => {
  test.each([
    {
      name: "jive-connector-github",
      manifest: {
        identity: "githubIdentity",
        component: "github",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_API_URL", "GITHUB_WEB_URL"],
      },
    },
    {
      name: "jive-connector-cloudflare",
      manifest: {
        identity: "cloudflareIdentity",
        component: "cloudflare",
        environment: ["CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "CLOUDFLARE_API_URL", "CLOUDFLARE_AUTH_URL"],
      },
    },
    {
      name: "jive-connector-jira",
      manifest: {
        identity: "jiraIdentity",
        component: "taskBoardJira",
        environment: [
          "CONNECTION_KEY",
          "JIRA_OAUTH_CLIENT_ID",
          "JIRA_OAUTH_CLIENT_SECRET",
          "JIRA_OAUTH_REDIRECT_URI",
          "REQUIRE_ACCOUNT_ACTIVATION",
          "JIRA_API_URL",
          "JIRA_AUTH_URL",
        ],
      },
    },
    {
      name: "jive-connector-convex",
      manifest: { identity: "convexIdentity", component: "backendHostConvex", environment: ["CONNECTION_KEY", "CONVEX_MANAGEMENT_API_URL", "CONVEX_AUTH_URL"] },
    },
    {
      name: "jive-connector-digitalocean",
      manifest: {
        identity: "digitalOceanIdentity",
        component: "computeDigitalocean",
        environment: ["CONNECTION_KEY", "WORKER_REPORT_URL", "DIGITALOCEAN_API_URL", "DIGITALOCEAN_OAUTH_URL"],
      },
    },
    {
      name: "jive-connector-npm",
      manifest: {
        identity: "npmIdentity",
        component: "packageRegistryNpm",
        environment: ["NPM_REGISTRY_URL", "CONNECTION_KEY", "REQUIRE_ACCOUNT_ACTIVATION", "GITHUB_ACTIONS_JWKS_URL"],
      },
    },
  ] as const)("$name", ({ name, manifest }) => {
    expect(connectorManifestOf(publishedConnector(name))).toEqual(Result.succeed(manifest));
  });

  test("accepts a connector depending on a jive-resource-provider-<kind> package", () => {
    const manifest = { identity: "sentryIdentity", component: "observabilitySentry", environment: ["CONNECTION_KEY"] };
    const published: PublishedPackage = {
      name: "jive-connector-sentry",
      version: "0.1.0",
      dependencies: { "jive-abstract-connector": "0.11.0", "jive-resource-provider-observability": "0.1.0" },
      maybeJive: Option.some({ connector: manifest }),
      maybeExports: Option.none(),
    };
    expect(connectorManifestOf(published)).toEqual(Result.succeed(manifest));
  });

  test("accepts a connector mixing jive-resource-provider-<kind> and legacy jive-abstract-resource-provider-<kind> packages", () => {
    const manifest = { identity: "hybridIdentity", component: "hybrid", environment: ["CONNECTION_KEY"] };
    const published: PublishedPackage = {
      name: "jive-connector-hybrid",
      version: "0.1.0",
      dependencies: {
        "jive-abstract-connector": "0.11.0",
        "jive-resource-provider-observability": "0.1.0",
        "jive-abstract-resource-provider-git-host": "0.3.0",
      },
      maybeJive: Option.some({ connector: manifest }),
      maybeExports: Option.none(),
    };
    expect(connectorManifestOf(published)).toEqual(Result.succeed(manifest));
  });
});

describe("what is refused", () => {
  const jira = publishedConnector("jive-connector-jira");
  const withConnector = (connector: unknown): PublishedPackage => ({ ...jira, maybeJive: Option.some({ connector }) });
  const NOT_REDESIGNED =
    "jive-connector-jira@0.1.1 isn't a connector of the connector redesign: one depends on jive-abstract-connector and on at least one jive-resource-provider-<kind> (or legacy jive-abstract-resource-provider-<kind>) package";
  const UNDECLARED =
    "jive-connector-jira@0.1.1's manifest declares no jive.connector, which says how to install it: rebuild it with jive-abstract-connector 0.10.2 or later and publish it again";
  const UNREADABLE =
    "jive-connector-jira@0.1.1's manifest declares a jive.connector this server can't read: it needs the identity's export name, the component's name and its environment variables";

  const refusals: ReadonlyArray<{ readonly name: string; readonly published: PublishedPackage; readonly reason: string }> = [
    {
      name: "a retired connector, which depends on a jive-abstract-connector-<kind>",
      published: { ...jira, dependencies: { "jive-abstract-connector": "0.8.1", "jive-abstract-connector-task-board": "0.1.3" } },
      reason: NOT_REDESIGNED,
    },
    {
      name: "a provider with no connector abstract",
      published: { ...jira, dependencies: { "jive-abstract-resource-provider-task-board": "0.1.0" } },
      reason: NOT_REDESIGNED,
    },
    {
      name: "a jive-resource-provider-<kind> with no connector abstract",
      published: { ...jira, dependencies: { "jive-resource-provider-observability": "0.1.0" } },
      reason: NOT_REDESIGNED,
    },
    {
      name: "a bare jive-resource-provider- prefix with no kind",
      published: { ...jira, dependencies: { "jive-abstract-connector": "0.11.0", "jive-resource-provider-": "0.1.0" } },
      reason: NOT_REDESIGNED,
    },
    {
      name: "a bare jive-abstract-resource-provider- prefix with no kind",
      published: { ...jira, dependencies: { "jive-abstract-connector": "0.11.0", "jive-abstract-resource-provider-": "0.1.0" } },
      reason: NOT_REDESIGNED,
    },
    { name: "a manifest with no jive block", published: { ...jira, maybeJive: Option.none() }, reason: UNDECLARED },
    { name: "a jive block that is text", published: { ...jira, maybeJive: Option.some("connector") }, reason: UNDECLARED },
    { name: "a jive block with no connector", published: { ...jira, maybeJive: Option.some({ cicd: {} }) }, reason: UNDECLARED },
    {
      name: "an identity that isn't an export name",
      published: withConnector({ identity: "jira-identity", component: "taskBoardJira", environment: [] }),
      reason: UNREADABLE,
    },
    {
      name: "a component that isn't a mount name",
      published: withConnector({ identity: "jiraIdentity", component: "task board", environment: [] }),
      reason: UNREADABLE,
    },
    {
      name: "an environment that isn't a list of variable names",
      published: withConnector({ identity: "jiraIdentity", component: "taskBoardJira", environment: "CONNECTION_KEY" }),
      reason: UNREADABLE,
    },
    { name: "a connector block missing a field", published: withConnector({ identity: "jiraIdentity", environment: [] }), reason: UNREADABLE },
  ];

  test.each(refusals)("refuses $name", ({ published, reason }) => {
    expect(connectorManifestOf(published)).toEqual(Result.fail(reason));
  });
});
