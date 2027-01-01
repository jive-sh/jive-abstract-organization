import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../app/dependencies/source-repository";
import {
  ADMIN_TEAM,
  ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  REPOSITORY_GRANTS_DEFAULTS,
  SESSION_SYNC_SECRET_VARIABLE,
  TEAM_DEFAULTS,
  connectorResourceGrant,
  createOrganizationAuthzPolicy,
  createTeamPolicy,
  defineRepositoryGrants,
  defineTeam,
  orgPermissions,
  organizationAuthz,
} from "../app/index";
import { connector, RESOURCE_METADATA_DEFAULTS, resourceProvider } from "../app/teams/index";
import { buildJob, deployJob, GITHUB_OWNER_ID, JOBS, member, NULL, ORGANIZATION, pullRequestJob, STRANGERS } from "./callers";
import {
  account,
  alias,
  chosenDefault,
  DATADOG,
  GITHUB,
  JIRA,
  MAPLE,
  NO_ROWS,
  refusal,
  resourceType,
  SERVER,
  start,
  type Connector,
  type Server,
} from "./connector-server";

/** What the organization says of its connectors and connections (`discover`), and which connection a name means. */
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
  process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-ci-session-secret";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
  delete process.env[SOURCE_REPOSITORY_VARIABLE];
  delete process.env[SOURCE_REPOSITORY_ID_VARIABLE];
});

const named = [alias(MAPLE, "prod", "m-1"), alias(DATADOG, "main", "dd-1")];
const withRows = (rows: typeof NO_ROWS): Server => ({ ...SERVER, maybeRows: Option.some(rows) });
const maple = SERVER.connectors.observabilityMaple;
const withMaple = (observabilityMaple: Connector): Server => ({ ...SERVER, connectors: { ...SERVER.connectors, observabilityMaple } });
const repository = { provider: "git-host", resourceType: "repository" };

describe("what a person is told", () => {
  test("is each connector with how it signs in, what it provides and what it can do, and the accounts attached to it", async () => {
    const attached = { ...account("gh-1"), expiresAt: 1_900_000_000_000, resources: [{ ...repository, since: "private" }], reach: ["private"] };
    const only = { ...SERVER, installed: [GITHUB], connectors: { ...SERVER.connectors, github: { ...SERVER.connectors.github, accounts: [attached] } } };
    const connection = { ref: "github.gh-1", connector: "github", mount: "github", connectionId: "github:gh-1" };
    expect(await (await start(only)).owner.discover()).toEqual({
      status: "discovered",
      organization: ORGANIZATION,
      canManage: true,
      bindings: [],
      declaredResources: [],
      connectors: [
        {
          connector: "github",
          mount: "github",
          name: "GitHub",
          connect: NULL,
          connectOptions: githubIdentity.signIn.options.map(({ declaration, ...option }) => ({ ...option, ...declaration })),
          schemaAvailable: true,
          providers: [
            {
              provider: "git-host",
              resourceTypes: [
                {
                  ...resourceType("repository", "repositories"),
                  neededFor: ["Organization repository"],
                  neededBy: { workflows: [], repositories: ["Organization repository"] },
                },
              ],
            },
          ],
          connections: [
            {
              ...connection,
              id: "gh-1",
              canonicalId: "account.id-gh-1",
              account: { id: "id-gh-1", name: "name-gh-1" },
              expiresAt: 1_900_000_000_000,
              enabled: [repository],
              enabledRestricted: true,
              usedBy: [],
            },
          ],
        },
      ],
      defaults: { "git-host": { ...connection, provider: "git-host", id: "gh-1", source: "first-connected" } },
    });
  });

  test("reports each connection's method in the catalog only when supplied by its connector", async () => {
    const accounts = [{ ...account("m-1"), method: "personal-account" }, { ...account("m-2"), method: "jive-app" }, account("m-3")];
    const server = await start({ ...withMaple({ ...maple, accounts }), installed: [MAPLE] });
    const discovered = await server.owner.discover();
    expect(discovered).toMatchObject({
      connectors: [{ connections: [{ id: "m-1", method: "personal-account" }, { id: "m-2", method: "jive-app" }, { id: "m-3" }] }],
    });
    expect(discovered).not.toHaveProperty("connectors.0.connections.2.method");
  });

  test("is that a member may read it and not manage it", async () => {
    expect(await (await start(SERVER)).member.discover()).toMatchObject({ status: "discovered", canManage: false });
  });

  test("is no expiry and nothing enabled for an account whose connector doesn't say", async () => {
    const { expiresAt: _unsaid, ...older } = account("m-1");
    expect(await (await start(withMaple({ ...maple, accounts: [older, account("m-2")] }))).owner.discover()).toMatchObject({
      connectors: [
        {},
        {
          connections: [
            { id: "m-1", expiresAt: NULL, enabled: [], enabledRestricted: false },
            { id: "m-2", expiresAt: NULL, enabled: [], enabledRestricted: false },
          ],
        },
        {},
      ],
    });
  });

  test("distinguishes all four enabledRestricted discovery states for git-host connections", async () => {
    const organizationResource = { provider: "git-host", resourceType: "organization" };
    const accounts = [
      account("gh-unrestricted"),
      { ...account("gh-empty"), resources: [] },
      { ...account("gh-org"), resources: [{ ...organizationResource, since: "jive-sh" }] },
      { ...account("gh-repo-only"), resources: [{ ...repository, since: "jive-sh" }] },
    ];
    const server = await start({
      ...SERVER,
      installed: [GITHUB],
      connectors: { ...SERVER.connectors, github: { ...SERVER.connectors.github, accounts } },
    });
    expect(await server.owner.discover()).toMatchObject({
      status: "discovered",
      connectors: [
        {
          mount: "github",
          connections: [
            { id: "gh-unrestricted", enabled: [], enabledRestricted: false },
            { id: "gh-empty", enabled: [], enabledRestricted: true },
            { id: "gh-org", enabled: [organizationResource], enabledRestricted: true },
            { id: "gh-repo-only", enabled: [repository], enabledRestricted: true },
          ],
        },
      ],
    });
  });

  test("is no sign-in for a connector that declares none", async () => {
    const without = { ...MAPLE, identity: { ...MAPLE.identity, signIn: { _tag: "NotOffered" as const } } };
    expect(await (await start({ ...SERVER, installed: [without] })).owner.discover()).toMatchObject({
      connectors: [{ connector: "maple", connect: NULL, connectOptions: [] }],
    });
    const localOnly = { ...MAPLE, identity: { ...MAPLE.identity, signIn: { _tag: "None" as const } } };
    expect(await (await start({ ...SERVER, installed: [localOnly] })).owner.discover()).toMatchObject({
      connectors: [{ connector: "maple", connect: NULL, connectOptions: [] }],
    });
  });

  test("exposes single-option Options in both connectOptions and legacy connect, and multi-option Options with legacy connect null", async () => {
    const personal = {
      id: "personal-account",
      label: "Personal account",
      description: "Connect with your personal account.",
      declaration: {
        inputs: [{ name: "region", input: { _tag: "Choice" as const, options: ["us", "eu"] } }],
        steps: [{ kind: "device-code" as const }, { kind: "done" as const }] as const,
      },
    };
    const appOption = {
      id: "jive-app",
      label: "Jive App",
      description: "Connect using the Jive App installation.",
      declaration: { inputs: [], steps: [{ kind: "device-code" as const }, { kind: "done" as const }] as const },
    };
    const singleOption = { ...MAPLE, identity: { ...MAPLE.identity, signIn: { _tag: "Options" as const, options: [appOption] } } };
    expect(await (await start({ ...SERVER, installed: [singleOption] })).owner.discover()).toMatchObject({
      connectors: [
        {
          connector: "maple",
          connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
          connectOptions: [
            {
              id: "jive-app",
              label: "Jive App",
              description: "Connect using the Jive App installation.",
              inputs: [],
              steps: [{ kind: "device-code" }, { kind: "done" }],
            },
          ],
        },
      ],
    });
    const multiOption = { ...MAPLE, identity: { ...MAPLE.identity, signIn: { _tag: "Options" as const, options: [personal, appOption] } } };
    expect(await (await start({ ...SERVER, installed: [multiOption] })).owner.discover()).toMatchObject({
      connectors: [
        {
          connector: "maple",
          connect: NULL,
          connectOptions: [
            {
              id: "personal-account",
              label: "Personal account",
              description: "Connect with your personal account.",
              inputs: [{ name: "region", input: { _tag: "Choice", options: ["us", "eu"] } }],
              steps: [{ kind: "device-code" }, { kind: "done" }],
            },
            {
              id: "jive-app",
              label: "Jive App",
              description: "Connect using the Jive App installation.",
              inputs: [],
              steps: [{ kind: "device-code" }, { kind: "done" }],
            },
          ],
        },
      ],
    });
  });

  test("prefers live non-empty connection.options and falls back to identity signIn when absent, empty, failing, or malformed", async () => {
    const livePersonal = {
      id: "personal",
      label: "Personal",
      description: "Personal OAuth",
      inputs: [],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    };
    const liveApp = {
      id: "app",
      label: "App",
      description: "App installation",
      inputs: [{ name: "org", input: { _tag: "FreeText" } }],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    };
    const liveTwo = [livePersonal, liveApp];
    const overridden = await start({ ...withMaple({ ...maple, maybeOptions: Option.some(() => liveTwo) }), installed: [MAPLE] });
    expect(await overridden.owner.discover()).toMatchObject({
      connectors: [{ connector: "maple", connect: NULL, connectOptions: liveTwo }],
    });

    const liveOne = [liveApp];
    const overriddenSingle = await start({ ...withMaple({ ...maple, maybeOptions: Option.some(() => liveOne) }), installed: [MAPLE] });
    expect(await overriddenSingle.owner.discover()).toMatchObject({
      connectors: [
        {
          connector: "maple",
          connect: { inputs: [{ name: "org", input: { _tag: "FreeText" } }], steps: [{ kind: "device-code" }, { kind: "done" }] },
          connectOptions: liveOne,
        },
      ],
    });

    for (const maybeOptions of [
      Option.none<() => unknown>(),
      Option.some(() => []),
      Option.some(() => {
        throw new Error("options unavailable");
      }),
      Option.some(() => [{ id: "bad" }]),
    ]) {
      const fallback = await start({ ...withMaple({ ...maple, maybeOptions }), installed: [MAPLE] });
      expect(await fallback.owner.discover()).toMatchObject({
        connectors: [
          {
            connector: "maple",
            connect: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
            connectOptions: [
              {
                id: "default",
                label: "Default",
                description: "Connect with the default sign-in method.",
                inputs: [],
                steps: [{ kind: "device-code" }, { kind: "done" }],
              },
            ],
          },
        ],
      });
    }
  });

  const unread = (): never => {
    throw new Error("unavailable");
  };
  test.each([
    { name: "has no schema", maybeSchema: Option.none() },
    { name: "fails to say its schema", maybeSchema: Option.some(unread) },
    {
      name: "says its schema in no form this server knows",
      maybeSchema: Option.some(() => [{ provider: "observability" }]),
    },
  ])("is only the names of what a connector provides that $name", async ({ maybeSchema }) => {
    const types = [
      { provider: "observability", type: "monitor" },
      { provider: "alerting", type: "rule" },
      { provider: "observability", type: "metric" },
      { provider: "observability", type: "monitor" },
    ];
    const undescribed = (name: string) => ({
      name,
      module: "",
      label: name,
      description: "",
      permissions: [],
      requires: { create: "", get: "", list: "", update: "", remove: "" },
      spec: NULL,
      resource: NULL,
      changes: NULL,
      parent: NULL,
      operations: [],
      neededFor: [],
      neededBy: { workflows: [], repositories: [] },
    });
    const server = await start({ ...withMaple({ ...maple, types, maybeSchema }), installed: [MAPLE] });
    expect(await server.owner.discover()).toMatchObject({
      connectors: [
        {
          schemaAvailable: false,
          providers: [
            { provider: "observability", resourceTypes: [undescribed("monitor"), undescribed("metric")] },
            { provider: "alerting", resourceTypes: [undescribed("rule")] },
          ],
        },
      ],
      defaults: { observability: { ref: "maple.m-1" }, alerting: { ref: "maple.m-1" } },
    });
  });

  test("forwards permissionCapabilities, neededBy, canonicalId, and 0.34 option metadata on discover", async () => {
    const liveOptions = [
      {
        id: "personal-account",
        label: "Personal account",
        description: "Personal OAuth",
        signInHost: "github.com",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        setupSteps: [{ _tag: "OrganizationSshKey", step: "ssh-key", canAutomate: true, methods: ["personal-account"] }],
      },
      {
        id: "jive-app",
        label: "Jive GitHub App",
        description: "App install",
        canonicalType: "github-app",
        signInHost: "github.com",
        deviceCodeHasUserCode: false,
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ];
    const capabilities = { read: ["Read repositories"], write: ["Push commits"] };
    const githubConnector = connector(GITHUB);
    const git = resourceProvider(gitHost);
    const siteRepo = git.resource("repository", { connector: githubConnector, id: "jive-sh/site" }, RESOURCE_METADATA_DEFAULTS);
    const running = await start({
      ...SERVER,
      installed: [GITHUB, MAPLE],
      settings: { ...SERVER.settings, declaredResources: [siteRepo] },
      connectors: {
        ...SERVER.connectors,
        github: {
          ...SERVER.connectors.github,
          maybeOptions: Option.some(() => liveOptions),
          maybeSchema: Option.some(() => [
            {
              provider: "git-host",
              resourceTypes: [{ ...resourceType("repository", "repositories"), permissionCapabilities: capabilities }],
            },
          ]),
          accounts: [
            { ...account("gh-1"), method: "personal-account" },
            { ...account("gh-2"), method: "jive-app" },
          ],
        },
      },
    });

    const discovered = await running.owner.discover();
    expect(discovered).toMatchObject({
      status: "discovered",
      connectors: [
        {
          connector: "github",
          connectOptions: liveOptions,
          providers: [
            {
              provider: "git-host",
              resourceTypes: [
                {
                  name: "repository",
                  permissionCapabilities: capabilities,
                  neededFor: ["Organization repository"],
                  neededBy: { workflows: [], repositories: ["jive-sh/site", "Organization repository"] },
                },
              ],
            },
          ],
          connections: [
            { id: "gh-1", method: "personal-account", canonicalId: "personal-account.id-gh-1" },
            { id: "gh-2", method: "jive-app", canonicalId: "github-app.id-gh-2" },
          ],
        },
        {
          connector: "maple",
          providers: [
            {
              provider: "observability",
              resourceTypes: [
                { name: "monitor", neededFor: [], neededBy: { workflows: [], repositories: [] } },
                { name: "metric", neededFor: [], neededBy: { workflows: [], repositories: [] } },
              ],
            },
          ],
          connections: [
            { id: "m-1", canonicalId: "account.id-m-1" },
            { id: "m-2", canonicalId: "account.id-m-2" },
          ],
        },
      ],
    });
    expect(discovered).not.toHaveProperty("connectors.1.providers.0.resourceTypes.0.permissionCapabilities");
  });
});

describe("a connection's name", () => {
  const refs = async (server: Server) => {
    const { owner: ownerCaller, functions } = await start(server);
    expect(functions).toHaveProperty("_cliState");
    return await ownerCaller.discover();
  };

  test("is the one the organization gave it, or its connector's own id", async () => {
    const foreign = { ...alias(DATADOG, "theirs", "dd-1"), organization: "other-org" };
    expect(await refs(withRows({ ...NO_ROWS, connectorConnectionAliases: [alias(MAPLE, "prod", "m-1"), foreign] }))).toMatchObject({
      connectors: [
        { connections: [{ ref: "github.gh-1", id: "gh-1" }] },
        {
          connections: [
            { ref: "maple.prod", id: "prod", connectionId: "observabilityMaple:m-1" },
            { ref: "maple.m-2", id: "m-2", connectionId: "observabilityMaple:m-2" },
          ],
        },
        { connections: [{ ref: "datadog.dd-1", id: "dd-1" }] },
      ],
    });
  });

  test("is its connector's own id on a server without the tables that name it", async () => {
    expect(await refs({ ...SERVER, maybeRows: Option.none() })).toMatchObject({
      connectors: [{}, { connections: [{ ref: "maple.m-1" }, { ref: "maple.m-2" }] }, {}],
      defaults: { observability: { ref: "maple.m-1", source: "first-connected" } },
      bindings: [],
    });
  });

  const chosen = (ref: string, connectionId: string) => ({ status: "updated", provider: "observability", ref, connectionId });
  test.each([
    { connection: "maple.prod" },
    { connection: "Maple.prod" },
    { connection: "observabilityMaple.prod" },
    { connection: "maple.m-1" },
    { connection: "observabilityMaple.m-1" },
    { connection: "observabilityMaple:m-1" },
  ])("$connection means the first of Maple's accounts", async ({ connection }) => {
    const { owner: person } = await start(withRows({ ...NO_ROWS, connectorConnectionAliases: named }));
    expect(await person.change("setProviderDefault", { provider: "observability", connection })).toEqual(chosen("maple.prod", "observabilityMaple:m-1"));
  });

  test.each([
    { connection: "maple.staging" },
    { connection: "datadog.prod" },
    { connection: "observabilitymaple.prod" },
    { connection: "observabilityMaple:prod" },
    { connection: "maple:m-1" },
    { connection: "ObservabilityMaple:m-1" },
    { connection: "maple.Prod" },
    { connection: "maple" },
    { connection: "maple.prod " },
    { connection: "" },
  ])('"$connection" means none', async ({ connection }) => {
    const { app, owner: person } = await start(withRows({ ...NO_ROWS, connectorConnectionAliases: named }));
    expect(await person.change("setProviderDefault", { provider: "observability", connection })).toEqual(
      refusal(`Connection ${connection} is not an active connection of this organization.`),
    );
    expect(await app.run(({ db }) => db.query("connectorProviderDefaults").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test.each([...STRANGERS, ...JOBS, { name: "a member", maybeIdentity: Option.some(member) }])(
    "lets $name neither disconnect it nor call protected connector operations on it",
    async ({ maybeIdentity }) => {
      const { as, calls } = await start(withRows({ ...NO_ROWS, connectorConnectionAliases: named }));
      expect(await as(maybeIdentity).act("disconnect", { connection: "maple.prod" })).toEqual({ status: "refused", reason: expect.any(String) });
      expect(
        await as(maybeIdentity).act("on", {
          provider: "observability",
          resource: "metric",
          action: "get",
          connector: "maple.prod",
          args: { id: "prod" },
        }),
      ).toMatchObject({ status: "refused", reason: expect.any(String) });
      expect(calls).toEqual([]);
    },
  );

  test("is what an owner disconnects it by", async () => {
    const { owner: person, calls } = await start(withRows({ ...NO_ROWS, connectorConnectionAliases: named }));
    expect(await person.act("disconnect", { connection: "maple.prod" })).toEqual({
      status: "disconnected",
      connectionId: "observabilityMaple:m-1",
      ref: "maple.prod",
    });
    expect(await person.act("disconnect", { connection: "maple.prod" })).toEqual(refusal("That account is not connected."));
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "disconnect", args: { organization: ORGANIZATION, connection: "m-1" } }]);
  });
});

describe("a provider's default connection", () => {
  const first = {
    provider: "observability",
    connector: "maple",
    mount: "observabilityMaple",
    connectionId: "observabilityMaple:m-1",
    ref: "maple.prod",
    id: "prod",
  };
  const datadog = {
    provider: "observability",
    connector: "datadog",
    mount: "observabilityDatadog",
    connectionId: "observabilityDatadog:dd-1",
    ref: "datadog.main",
    id: "main",
  };
  const defaultOf = async (server: Server) => await (await start(server)).owner.discover();

  test("is the one the organization chose", async () => {
    expect(
      await defaultOf(
        withRows({ ...NO_ROWS, connectorConnectionAliases: named, connectorProviderDefaults: [chosenDefault("observability", "observabilityDatadog:dd-1")] }),
      ),
    ).toMatchObject({ defaults: { observability: { ...datadog, source: "configured" } } });
  });

  test.each([
    { name: "none is chosen", rows: [] },
    { name: "the chosen one is no longer attached", rows: [chosenDefault("observability", "observabilityDatadog:dd-9")] },
    { name: "the chosen one doesn't provide it", rows: [chosenDefault("observability", "github:gh-1")] },
    { name: "one is chosen for another provider", rows: [chosenDefault("git-host", "observabilityDatadog:dd-1")] },
    { name: "another organization chose one", rows: [{ ...chosenDefault("observability", "observabilityDatadog:dd-1"), organization: "other-org" }] },
  ])("is the first attached one that provides it when $name", async ({ rows }) => {
    expect(await defaultOf(withRows({ ...NO_ROWS, connectorConnectionAliases: named, connectorProviderDefaults: rows }))).toMatchObject({
      defaults: { observability: { ...first, source: "first-connected" } },
    });
  });

  test("is none for a provider no attached account provides", async () => {
    const { owner: person } = await start({ ...SERVER, installed: [GITHUB, JIRA] });
    const discovered = await person.discover();
    expect(discovered).toMatchObject({ connectors: [{}, { connector: "jira", connections: [] }] });
    expect(discovered).toHaveProperty("defaults", { "git-host": expect.anything() });
  });
});

describe("the bindings a caller is told", () => {
  const binding = (scopeKind: string, scopeId: string, more: object = {}) => ({
    organization: ORGANIZATION,
    scopeKind,
    scopeId,
    provider: "observability",
    connectionId: "observabilityMaple:m-1",
    updatedAt: 0,
    ...more,
  });
  const server = withRows({
    ...NO_ROWS,
    connectorConnectionAliases: named,
    connectorRepositoryBindings: [
      binding("repository", "42"),
      binding("repository", "Jive-sh/Jive", { resource: "metric" }),
      binding("repository", "99"),
      binding("repository", "jive-sh/other"),
      binding("workflow", "reviewing"),
      binding("workflow", "42"),
      binding("repository", "42", { connectionId: "observabilityMaple:m-9" }),
      binding("repository", "42", { organization: "other-org" }),
    ],
  });
  const told = (scopeKind: string, scopeId: string, more: object = {}) => ({
    scopeKind,
    scopeId,
    provider: "observability",
    ref: "maple.prod",
    connectionId: "observabilityMaple:m-1",
    ...more,
  });

  test("are all of the organization's for a person, without those whose connection has ended", async () => {
    expect(await (await start(server)).member.discover()).toHaveProperty("bindings", [
      told("repository", "42"),
      told("repository", "Jive-sh/Jive", { resource: "metric" }),
      told("repository", "99"),
      told("repository", "jive-sh/other"),
      told("workflow", "reviewing"),
      told("workflow", "42"),
    ]);
  });

  test.each([
    { name: "a deploy job", identity: deployJob },
    { name: "a build job", identity: buildJob },
    { name: "a pull request's job", identity: pullRequestJob },
  ])("are its own repository's alone (preserving unavailable bindings) for $name, which manages nothing", async ({ identity }) => {
    const discovered = await (await start(server)).as(Option.some(identity)).discover();
    expect(discovered).toMatchObject({
      status: "discovered",
      canManage: false,
      bindings: [
        told("repository", "42"),
        told("repository", "Jive-sh/Jive", { resource: "metric" }),
        told("repository", "42", { ref: "observabilityMaple:m-9", connectionId: "observabilityMaple:m-9", unavailable: true }),
      ],
    });
    expect(discovered).not.toHaveProperty("bindings.0.unavailable");
    expect(discovered).not.toHaveProperty("bindings.1.unavailable");
  });
});

describe("the declared resources a caller is told", () => {
  const githubConnector = connector(GITHUB);
  const git = resourceProvider(gitHost);
  const jiveShOrg = git.resource(
    "organization",
    { connector: githubConnector, id: "Jive-Sh" },
    { maybeImmutableId: Option.some("214628231"), maybeName: Option.some("jiveShOrganization") },
  );
  const orgRepo = git.resource("repository", { connector: githubConnector, id: "jive-sh/organization" }, RESOURCE_METADATA_DEFAULTS);
  const declared = { ...SERVER, settings: { ...SERVER.settings, declaredResources: [jiveShOrg, orgRepo] } };
  const expected = [
    {
      provider: "git-host",
      resourceType: "organization",
      connectorMount: "github",
      id: "jive-sh",
      immutableId: "214628231",
      name: "jiveShOrganization",
    },
    { provider: "git-host", resourceType: "repository", connectorMount: "github", id: "jive-sh/organization" },
  ];

  test("are the organization's IaC-declared resources for owners and members", async () => {
    const running = await start(declared);
    expect(await running.owner.discover()).toHaveProperty("declaredResources", expected);
    expect(await running.member.discover()).toHaveProperty("declaredResources", expected);
  });

  test.each([
    { name: "a deploy job", identity: deployJob },
    { name: "a build job", identity: buildJob },
    { name: "a pull request's job", identity: pullRequestJob },
  ])("are empty for $name", async ({ identity }) => {
    expect(await (await start(declared)).as(Option.some(identity)).discover()).toHaveProperty("declaredResources", []);
  });
});

test.each([...STRANGERS])("$name is told nothing", async ({ maybeIdentity }) => {
  expect(await (await start(SERVER)).as(maybeIdentity).discover()).toEqual({ status: "refused", reason: expect.any(String) });
});

test("the stored state is read by the server's own actions alone", async () => {
  const state = (await start(SERVER)).functions._cliState;
  expect(state).toHaveProperty("isInternal", true);
  expect(state).not.toHaveProperty("isPublic", true);
});

describe("the connector a sign-in names", () => {
  const AWAITS_REDIRECT = refusal("This connector signs in through a redirect back to Jive, which organization servers don't take yet.");
  const signIn = async (connector: string) => await (await start({ ...SERVER, installed: [GITHUB, JIRA] })).owner.act("connect", { connector });

  test.each([
    { connector: "jira" },
    { connector: " Jira " },
    { connector: "jive-connector-jira" },
    { connector: "Jive-Connector-Jira" },
    { connector: "taskBoardJira" },
  ])('is Jira for "$connector"', async ({ connector }) => {
    expect(await signIn(connector)).toEqual(AWAITS_REDIRECT);
  });

  test.each([{ connector: "taskboardjira" }, { connector: "jir" }])('is none installed for "$connector"', async ({ connector }) => {
    expect(await signIn(connector)).toEqual(
      refusal(`Connector jive-connector-${connector} is not installed and automatic connector installation is not enabled on this organization.`),
    );
  });

  test("is none for a package's name without a connector's", async () => {
    expect(await signIn("jive-connector-")).toEqual(refusal('"jive-connector-" is not a valid connector name.'));
  });
});

const CiSessionResponse = Schema.Struct({
  status: Schema.Literal("authenticated"),
  sessionToken: Schema.String,
  expiresAt: Schema.Number,
  kind: Schema.Literals(["job", "ci-job"]),
  holder: Schema.String,
});

const discoverViaCiSession = async (running: Awaited<ReturnType<typeof start>>, identity: object): Promise<unknown> => {
  const exchanged = Schema.decodeUnknownSync(CiSessionResponse)(await running.as(Option.some(identity)).exchangeCiSession());
  return await running.app.query(makeFunctionReference<"query">("connectors:discover"), {
    sessionToken: exchanged.sessionToken,
  });
};

describe("cross-repository isolation in connectors:discover", () => {
  const githubConnector = connector(GITHUB);
  const git = resourceProvider(gitHost);
  const secretRepoResource = git.resource("repository", { connector: githubConnector, id: "jive-sh/secret-other" }, RESOURCE_METADATA_DEFAULTS);

  const makeIsolationServer = async () => {
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/organization";
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "9901";

    const running = await start({
      ...SERVER,
      installed: [GITHUB, MAPLE],
      settings: {
        ...SERVER.settings,
        declaredResources: [secretRepoResource],
      },
      maybeAdditionalAccountMounts: Option.some([GITHUB.mount, MAPLE.mount]),
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorConnectionAliases: [alias(MAPLE, "prod", "m-1"), alias(MAPLE, "staging", "m-2")],
        connectorRepositoryBindings: [
          {
            organization: ORGANIZATION,
            scopeKind: "repository",
            scopeId: "42",
            provider: "observability",
            connectionId: "observabilityMaple:m-1",
            updatedAt: 0,
          },
          {
            organization: ORGANIZATION,
            scopeKind: "repository",
            scopeId: "99",
            provider: "observability",
            connectionId: "observabilityMaple:m-2",
            updatedAt: 0,
          },
          {
            organization: ORGANIZATION,
            scopeKind: "workflow",
            scopeId: "auditWorkflow",
            provider: "observability",
            connectionId: "observabilityMaple:m-2",
            updatedAt: 0,
          },
        ],
        resourceBindings: [
          {
            workflow: "skillRefinement",
            resource: "metrics",
            connection: "observabilityMaple:m-2",
            provider: "observability",
            type: "metric",
            instance: "prod",
          },
        ],
      }),
    });
    await running.app.run(async ({ db }) => {
      await db.insert("automationRepositories", { id: "42", name: "jive-sh/jive" });
      await db.insert("automationRepositories", { id: "99", name: "jive-sh/secret-other" });
      await db.insert("repositoryConnectorAccounts", { mount: MAPLE.mount, repositoryId: "99", connection: "m-2" });
    });
    return running;
  };

  test.each([
    { name: "a deploy job (job)", identity: deployJob },
    { name: "a build job (ci-job)", identity: buildJob },
    { name: "a pull request job (ci-job)", identity: pullRequestJob },
  ])("exposes only repo A's own usage and zero repo B or workflow usage metadata for $name", async ({ identity }) => {
    const running = await makeIsolationServer();

    for (const discovered of [await discoverViaCiSession(running, identity), await running.as(Option.some(identity)).discover()]) {
      const serialized = JSON.stringify(discovered);
      expect(serialized).not.toContain("jive-sh/secret-other");
      expect(serialized).not.toContain('"99"');
      expect(serialized).not.toContain("jive-sh/organization");
      expect(serialized).not.toContain("9901");
      expect(serialized).not.toContain("skillRefinement");
      expect(serialized).not.toContain("auditWorkflow");
      expect(discovered).toMatchObject({
        status: "discovered",
        canManage: false,
        declaredResources: [],
        connectors: [
          {
            mount: "github",
            connections: [{ connectionId: "github:gh-1", usedBy: [] }],
          },
          {
            mount: "observabilityMaple",
            connections: [
              { connectionId: "observabilityMaple:m-1", usedBy: ["jive-sh/jive"] },
              { connectionId: "observabilityMaple:m-2", usedBy: [] },
            ],
          },
        ],
      });
    }
  });

  test("keeps full organization usage and pins visible for human person callers unchanged", async () => {
    const running = await makeIsolationServer();
    for (const discovered of [await running.owner.discover(), await running.member.discover()]) {
      expect(discovered).toMatchObject({
        status: "discovered",
        connectors: [
          { mount: "github" },
          {
            mount: "observabilityMaple",
            connections: [
              { connectionId: "observabilityMaple:m-1", usedBy: ["jive-sh/jive"] },
              { connectionId: "observabilityMaple:m-2", usedBy: ["auditWorkflow", "jive-sh/secret-other", "skillRefinement"] },
            ],
          },
        ],
      });
    }
  });
});

describe("effective repository selection in discovery.bindings matches connectors:on", () => {
  const obsGrants = [
    connectorResourceGrant({
      connector: "observabilityMaple",
      provider: "observability",
      resourceType: "monitor",
      module: "monitors",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write"],
    }),
    connectorResourceGrant({
      connector: "observabilityMaple",
      provider: "observability",
      resourceType: "metric",
      module: "metrics",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write"],
    }),
    connectorResourceGrant({
      connector: "observabilityDatadog",
      provider: "observability",
      resourceType: "monitor",
      module: "monitors",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write"],
    }),
    connectorResourceGrant({
      connector: "observabilityDatadog",
      provider: "observability",
      resourceType: "metric",
      module: "metrics",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write"],
    }),
  ];
  const authzPolicy = createOrganizationAuthzPolicy({
    ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
    organization: ORGANIZATION,
    teamPolicy: createTeamPolicy(ORGANIZATION, [
      defineTeam({ ...TEAM_DEFAULTS, name: ADMIN_TEAM, permissions: [orgPermissions.all, ...obsGrants] }),
      defineTeam({ ...TEAM_DEFAULTS, name: "readers", permissions: [orgPermissions.connectors.read] }),
    ]),
    repositoryGrants: [
      defineRepositoryGrants({ ...REPOSITORY_GRANTS_DEFAULTS, repositoryId: "42", scope: "deploy", permissions: obsGrants }),
      defineRepositoryGrants({ ...REPOSITORY_GRANTS_DEFAULTS, repositoryId: "42", scope: "ci", permissions: obsGrants }),
    ],
  });
  const selectionAliases = [alias(MAPLE, "prod", "m-1"), alias(MAPLE, "staging", "m-2"), alias(DATADOG, "main", "dd-1"), alias(DATADOG, "backup", "dd-2")];

  const startSelectionServer = async (options: {
    readonly bindings: ReadonlyArray<object>;
    readonly pins: ReadonlyArray<{ readonly mount: string; readonly repositoryId: string; readonly connection: string }>;
    readonly maybeMapleAccounts: Option.Option<ReadonlyArray<object>>;
  }) => {
    const running = await start({
      ...SERVER,
      installed: [GITHUB, MAPLE, DATADOG],
      settings: { ...SERVER.settings, ...organizationAuthz(authzPolicy) },
      connectors: {
        ...SERVER.connectors,
        github: { ...SERVER.connectors.github, accounts: [] },
        observabilityMaple: {
          ...SERVER.connectors.observabilityMaple,
          accounts: Option.getOrElse(options.maybeMapleAccounts, () => [account("m-1"), account("m-2")]),
        },
        observabilityDatadog: {
          ...SERVER.connectors.observabilityDatadog,
          accounts: [account("dd-1"), account("dd-2")],
        },
      },
      maybeAdditionalAccountMounts: Option.some([MAPLE.mount, DATADOG.mount]),
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorConnectionAliases: selectionAliases,
        connectorProviderDefaults: [chosenDefault("observability", "observabilityDatadog:dd-1")],
        connectorRepositoryBindings: options.bindings,
      }),
    });
    await running.app.run(async ({ db }) => {
      await db.insert("organizationTeamMemberships", {
        organization: ORGANIZATION,
        account: member.accountId,
        team: "readers",
        addedBy: "account-owner",
        addedAt: 0,
      });
      await db.insert("automationRepositories", { id: "42", name: "jive-sh/jive" });
      await db.insert("automationRepositories", { id: "99", name: "jive-sh/secret-other" });
      for (const pin of options.pins) await db.insert("repositoryConnectorAccounts", pin);
    });
    return running;
  };

  test("(a) explicit binding takes precedence over repository account pin and org default in both discovery.bindings and connectors:on", async () => {
    const running = await startSelectionServer({
      bindings: [
        {
          organization: ORGANIZATION,
          scopeKind: "repository",
          scopeId: "42",
          provider: "observability",
          connectionId: "observabilityMaple:m-1",
          updatedAt: 0,
        },
      ],
      pins: [{ mount: MAPLE.mount, repositoryId: "42", connection: "m-2" }],
      maybeMapleAccounts: Option.none(),
    });
    const expectedBindings = [{ scopeKind: "repository", scopeId: "42", provider: "observability", ref: "maple.prod", connectionId: "observabilityMaple:m-1" }];
    for (const identity of [deployJob, buildJob]) {
      expect(await discoverViaCiSession(running, identity)).toMatchObject({ bindings: expectedBindings });
      expect(await running.as(Option.some(identity)).discover()).toMatchObject({ bindings: expectedBindings });
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "monitor", action: "list" })).toMatchObject({
        status: "answered",
        connection: { ref: "maple.prod", connectionId: "observabilityMaple:m-1", source: "binding" },
      });
    }
  });

  test("(b) unique repository account selected ahead of default appears in discovery.bindings and agrees with connectors:on", async () => {
    const running = await startSelectionServer({
      bindings: [],
      pins: [{ mount: MAPLE.mount, repositoryId: "42", connection: "m-2" }],
      maybeMapleAccounts: Option.none(),
    });
    const expectedBindings = [
      { scopeKind: "repository", scopeId: "42", provider: "observability", resource: "monitor", ref: "maple.staging", connectionId: "observabilityMaple:m-2" },
      { scopeKind: "repository", scopeId: "42", provider: "observability", resource: "metric", ref: "maple.staging", connectionId: "observabilityMaple:m-2" },
    ];
    for (const identity of [deployJob, buildJob]) {
      expect(await discoverViaCiSession(running, identity)).toMatchObject({
        bindings: expectedBindings,
        defaults: { observability: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1" } },
      });
      expect(await running.as(Option.some(identity)).discover()).toMatchObject({ bindings: expectedBindings });
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "monitor", action: "list" })).toMatchObject({
        status: "answered",
        connection: { ref: "maple.staging", connectionId: "observabilityMaple:m-2", source: "binding" },
      });
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "metric", action: "list" })).toMatchObject({
        status: "answered",
        connection: { ref: "maple.staging", connectionId: "observabilityMaple:m-2", source: "binding" },
      });
    }
  });

  test.each([
    {
      name: "two connectors both have pins (ambiguous)",
      pins: [
        { mount: MAPLE.mount, repositoryId: "42", connection: "m-2" },
        { mount: DATADOG.mount, repositoryId: "42", connection: "dd-2" },
      ],
      mapleAccounts: [account("m-1"), account("m-2")],
    },
    {
      name: "no connector has a pin on multi-account connectors",
      pins: [],
      mapleAccounts: [account("m-1"), account("m-2")],
    },
    {
      name: "the saved pin points to a disconnected account (never falls through to sole active account)",
      pins: [{ mount: MAPLE.mount, repositoryId: "42", connection: "m-9" }],
      mapleAccounts: [account("m-1")],
    },
  ])("(c) default fallback agrees with connectors:on when $name", async ({ pins, mapleAccounts }) => {
    const running = await startSelectionServer({ bindings: [], pins, maybeMapleAccounts: Option.some(mapleAccounts) });
    for (const identity of [deployJob, buildJob]) {
      expect(await discoverViaCiSession(running, identity)).toMatchObject({
        bindings: [],
        defaults: { observability: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1" } },
      });
      expect(await running.as(Option.some(identity)).discover()).toMatchObject({ bindings: [] });
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "monitor", action: "list" })).toMatchObject({
        status: "answered",
        connection: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1", source: "default" },
      });
    }
  });

  test("(d) cross-repo isolation: repo B's account selection is never leaked to repo A's job or ci-job", async () => {
    const running = await startSelectionServer({
      bindings: [],
      pins: [{ mount: MAPLE.mount, repositoryId: "99", connection: "m-2" }],
      maybeMapleAccounts: Option.none(),
    });
    for (const identity of [deployJob, buildJob, pullRequestJob]) {
      const viaSession = await discoverViaCiSession(running, identity);
      const viaAction = await running.as(Option.some(identity)).discover();
      for (const discovered of [viaSession, viaAction]) {
        expect(discovered).toMatchObject({
          bindings: [],
          defaults: { observability: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1" } },
        });
        expect(JSON.stringify(discovered)).not.toContain("jive-sh/secret-other");
        expect(JSON.stringify(discovered)).not.toContain('"99"');
      }
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "monitor", action: "list" })).toMatchObject({
        status: "answered",
        connection: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1", source: "default" },
      });
    }
  });

  test("(e) disconnected provider-wide binding is preserved as unavailable for jobs despite active default and reused alias", async () => {
    const running = await startSelectionServer({
      bindings: [
        {
          organization: ORGANIZATION,
          scopeKind: "repository",
          scopeId: "42",
          provider: "observability",
          connectionId: "observabilityMaple:m-9",
          updatedAt: 0,
        },
      ],
      pins: [{ mount: MAPLE.mount, repositoryId: "42", connection: "m-2" }],
      maybeMapleAccounts: Option.none(),
    });
    // m-9 previously held the "prod" nickname; active m-1 now reuses "prod", and datadog.main is the org default.
    await running.app.run(async ({ db }) => {
      await db.insert("connectorConnectionAliases", alias(MAPLE, "prod", "m-9"));
    });
    const expectedBindings = [
      {
        scopeKind: "repository",
        scopeId: "42",
        provider: "observability",
        ref: "observabilityMaple:m-9",
        connectionId: "observabilityMaple:m-9",
        unavailable: true,
      },
    ];
    for (const identity of [deployJob, buildJob, pullRequestJob]) {
      for (const discovered of [await discoverViaCiSession(running, identity), await running.as(Option.some(identity)).discover()]) {
        expect(discovered).toMatchObject({
          bindings: expectedBindings,
          defaults: { observability: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1" } },
        });
        expect(discovered).toHaveProperty("bindings", expectedBindings);
      }
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "monitor", action: "list" })).toEqual(
        refusal("The bound connection observabilityMaple:m-9 for repository jive-sh/jive is no longer connected."),
      );
    }
    expect(await running.owner.discover()).toHaveProperty("bindings", []);
    expect(await running.member.discover()).toHaveProperty("bindings", []);
  });

  test("(f) disconnected resource-scoped explicit binding is preserved as unavailable while active bindings omit unavailable", async () => {
    const running = await startSelectionServer({
      bindings: [
        {
          organization: ORGANIZATION,
          scopeKind: "repository",
          scopeId: "42",
          provider: "observability",
          resource: "monitor",
          connectionId: "observabilityMaple:m-1",
          updatedAt: 0,
        },
        {
          organization: ORGANIZATION,
          scopeKind: "repository",
          scopeId: "Jive-sh/Jive",
          provider: "observability",
          resource: "metric",
          connectionId: "observabilityMaple:m-9",
          updatedAt: 0,
        },
      ],
      pins: [{ mount: MAPLE.mount, repositoryId: "42", connection: "m-2" }],
      maybeMapleAccounts: Option.none(),
    });
    const expectedActive = {
      scopeKind: "repository",
      scopeId: "42",
      provider: "observability",
      resource: "monitor",
      ref: "maple.prod",
      connectionId: "observabilityMaple:m-1",
    };
    const expectedUnavailable = {
      scopeKind: "repository",
      scopeId: "Jive-sh/Jive",
      provider: "observability",
      resource: "metric",
      ref: "observabilityMaple:m-9",
      connectionId: "observabilityMaple:m-9",
      unavailable: true,
    };
    const expectedBindings = [expectedActive, expectedUnavailable];
    for (const identity of [deployJob, buildJob, pullRequestJob]) {
      for (const discovered of [await discoverViaCiSession(running, identity), await running.as(Option.some(identity)).discover()]) {
        expect(discovered).toMatchObject({
          bindings: expectedBindings,
          defaults: { observability: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1" } },
        });
        expect(discovered).toHaveProperty("bindings", expectedBindings);
        expect(discovered).not.toHaveProperty("bindings.0.unavailable");
      }
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "monitor", action: "list" })).toMatchObject({
        status: "answered",
        connection: { ref: "maple.prod", connectionId: "observabilityMaple:m-1", source: "binding" },
      });
      expect(await running.as(Option.some(identity)).act("on", { provider: "observability", resource: "metric", action: "list" })).toEqual(
        refusal("The bound connection observabilityMaple:m-9 for repository jive-sh/jive is no longer connected."),
      );
    }
    const memberDiscovered = await running.member.discover();
    expect(memberDiscovered).toHaveProperty("bindings", [expectedActive]);
    expect(memberDiscovered).not.toHaveProperty("bindings.0.unavailable");
  });

  test("(g) cross-repo isolation: repo B's disconnected explicit bindings are never shown to repo A's job or ci-job", async () => {
    const running = await startSelectionServer({
      bindings: [
        {
          organization: ORGANIZATION,
          scopeKind: "repository",
          scopeId: "99",
          provider: "observability",
          connectionId: "observabilityMaple:m-9",
          updatedAt: 0,
        },
        {
          organization: ORGANIZATION,
          scopeKind: "repository",
          scopeId: "jive-sh/secret-other",
          provider: "observability",
          resource: "metric",
          connectionId: "observabilityMaple:m-8",
          updatedAt: 0,
        },
      ],
      pins: [],
      maybeMapleAccounts: Option.none(),
    });
    for (const identity of [deployJob, buildJob, pullRequestJob]) {
      for (const discovered of [await discoverViaCiSession(running, identity), await running.as(Option.some(identity)).discover()]) {
        expect(discovered).toMatchObject({
          bindings: [],
          defaults: { observability: { ref: "datadog.main", connectionId: "observabilityDatadog:dd-1" } },
        });
        expect(discovered).toHaveProperty("bindings", []);
        const serialized = JSON.stringify(discovered);
        expect(serialized).not.toContain("observabilityMaple:m-9");
        expect(serialized).not.toContain("observabilityMaple:m-8");
        expect(serialized).not.toContain("jive-sh/secret-other");
        expect(serialized).not.toContain('"99"');
      }
    }
  });
});
