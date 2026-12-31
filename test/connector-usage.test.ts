import { seedSyncedCallerToken } from "./synced-session-fixture";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TaskSchema, Workflow, type OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import { gitHost } from "jive-resource-provider-git-host";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../app/dependencies/source-repository";
import { connector, RESOURCE_METADATA_DEFAULTS, resourceProvider } from "../app/teams/index";
import { GITHUB_OWNER_ID, NULL, ORGANIZATION, owner } from "./callers";
import { account, GITHUB, MAPLE, NO_ROWS, resourceType, SERVER, start, type Server } from "./connector-server";

/**
 * Verifies generic `neededFor` and `usedBy` metadata on both `connectors:groups` and `connectors:discover`,
 * derived dynamically from organization required resources, installed workflows, live `resourceBindings`,
 * `connectorRepositoryBindings`, `repositoryAccounts`, and the deploying source repository — with zero `offers` fields.
 */

const REPOSITORY = { provider: "git-host", resourceType: "repository" };
const SITE = { provider: "static-site-host", resourceType: "site" };

const noopStep = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const workflowNamed = (
  name: string,
  resources: Readonly<
    Record<
      string,
      {
        readonly provider: string;
        readonly type: string;
        readonly permissions: ReadonlyArray<string>;
      }
    >
  >,
): OrganizationWorkflow => {
  const base = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (steps) => ({ run: steps.code(noopStep) }),
    lines: [
      {
        ...Workflow.LINE_DEFAULTS,
        from: { event: "arrive" },
        to: { step: "run" },
      },
      {
        ...Workflow.LINE_DEFAULTS,
        from: { step: "run", endState: "done" },
        to: { end: "done" },
      },
    ],
  });
  return {
    ...base,
    graph: {
      ...base.graph,
      resources: Object.fromEntries(
        Object.entries(resources).map(([key, value]) => [
          key,
          {
            provider: value.provider,
            type: value.type,
            permissions: [...value.permissions],
          },
        ]),
      ),
    },
  };
};

const skillRefinement = workflowNamed("skillRefinement", {
  repo: { provider: "git-host", type: "repository", permissions: ["read"] },
  metrics: {
    provider: "observability",
    type: "metric",
    permissions: ["write"],
  },
});

const codeReview = workflowNamed("codeReview", {
  repo: { provider: "git-host", type: "repository", permissions: ["read"] },
});

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
});

afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
  delete process.env[SOURCE_REPOSITORY_VARIABLE];
  delete process.env[SOURCE_REPOSITORY_ID_VARIABLE];
});

const multiProviderGithub = {
  ...SERVER.connectors.github,
  types: [
    {
      provider: "git-host",
      type: "repository",
      permissions: ["read", "write"],
    },
    { provider: "static-site-host", type: "site", permissions: ["publish"] },
  ],
  maybeSchema: Option.some(() => [
    {
      provider: "git-host",
      resourceTypes: [resourceType("repository", "repositories")],
    },
    {
      provider: "static-site-host",
      resourceTypes: [resourceType("site", "sites")],
    },
  ]),
  accounts: [
    { ...account("gh-1"), resources: [REPOSITORY, SITE] },
    { ...account("gh-unused"), resources: [REPOSITORY] },
  ],
};

describe("neededFor and usedBy on connectors:groups and connectors:discover", () => {
  test("derives neededFor from organization repository and installed workflows, and usedBy from live bindings and source repository", async () => {
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/organization";
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "9901";

    const server: Server = {
      ...SERVER,
      installed: [GITHUB, MAPLE],
      settings: {
        ...SERVER.settings,
        workflows: [skillRefinement, codeReview],
      },
      connectors: {
        ...SERVER.connectors,
        github: multiProviderGithub,
      },
      maybeRows: Option.some({
        ...NO_ROWS,
        resourceBindings: [
          {
            workflow: "skillRefinement",
            resource: "repo",
            connection: "github:gh-1",
            provider: "git-host",
            type: "repository",
            instance: "jive-sh/skills",
          },
          {
            workflow: "skillRefinement",
            resource: "metrics",
            connection: "observabilityMaple:m-1",
            provider: "observability",
            type: "metric",
            instance: "prod",
          },
        ],
        connectorRepositoryBindings: [
          {
            organization: ORGANIZATION,
            scopeKind: "repository",
            scopeId: "9901",
            provider: "git-host",
            connectionId: "github:gh-1",
            updatedAt: 0,
          },
        ],
      }),
    };

    const running = await start(server);
    const groups = await running.app.query(makeFunctionReference<"query">("connectors:groups"), {
      sessionToken: await seedSyncedCallerToken(running.app.run, owner, owner.organization),
    });
    const discovered = await running.owner.discover();

    // Confirm zero `offers` fields anywhere in either response.
    expect(JSON.stringify(groups)).not.toContain('"offers"');
    expect(JSON.stringify(discovered)).not.toContain('"offers"');

    // `connectors:groups`: git-host/repository needed for Organization repository + installed workflows, site needed for none.
    expect(groups).toMatchObject({
      categories: [
        {
          kind: "git-host",
          connectors: [
            {
              mount: "github",
              resourcePermissions: [
                {
                  provider: "git-host",
                  resourceType: "repository",
                  neededFor: ["Organization repository", "codeReview", "skillRefinement"],
                  neededBy: { workflows: ["codeReview", "skillRefinement"], repositories: ["jive-sh/organization"] },
                },
                {
                  provider: "static-site-host",
                  resourceType: "site",
                  neededFor: [],
                  neededBy: { workflows: [], repositories: [] },
                },
              ],
              connections: [
                {
                  connectionId: "github:gh-1",
                  usedBy: ["Organization repository", "skillRefinement"],
                  usedByItems: [
                    {
                      kind: "repository",
                      label: "Organization repository",
                      repository: "jive-sh/organization",
                      url: "https://github.com/jive-sh/organization",
                    },
                    {
                      kind: "workflow",
                      label: "skillRefinement",
                      workflow: "skillRefinement",
                    },
                  ],
                },
                { connectionId: "github:gh-unused", usedBy: [] },
              ],
            },
          ],
        },
        {
          kind: "static-site-host",
          connectors: [{ mount: "github" }],
        },
        {
          kind: "observability",
          connectors: [
            {
              mount: "observabilityMaple",
              resourcePermissions: [
                {
                  provider: "observability",
                  resourceType: "monitor",
                  neededFor: [],
                  neededBy: { workflows: [], repositories: [] },
                },
                {
                  provider: "observability",
                  resourceType: "metric",
                  neededFor: ["skillRefinement"],
                  neededBy: { workflows: ["skillRefinement"], repositories: [] },
                },
              ],
              connections: [
                {
                  connectionId: "observabilityMaple:m-1",
                  usedBy: ["skillRefinement"],
                },
                { connectionId: "observabilityMaple:m-2", usedBy: [] },
              ],
            },
          ],
        },
      ],
    });

    // `connectors:discover`: same `neededFor` on `providers[].resourceTypes` and `usedBy` on connections.
    expect(discovered).toMatchObject({
      status: "discovered",
      connectors: [
        {
          mount: "github",
          providers: [
            {
              provider: "git-host",
              resourceTypes: [
                {
                  name: "repository",
                  neededFor: ["Organization repository", "codeReview", "skillRefinement"],
                  neededBy: { workflows: ["codeReview", "skillRefinement"], repositories: ["jive-sh/organization"] },
                },
              ],
            },
            {
              provider: "static-site-host",
              resourceTypes: [{ name: "site", neededFor: [], neededBy: { workflows: [], repositories: [] } }],
            },
          ],
          connections: [
            {
              connectionId: "github:gh-1",
              usedBy: ["Organization repository", "skillRefinement"],
            },
            { connectionId: "github:gh-unused", usedBy: [] },
          ],
        },
        {
          mount: "observabilityMaple",
          providers: [
            {
              provider: "observability",
              resourceTypes: [
                { name: "monitor", neededFor: [], neededBy: { workflows: [], repositories: [] } },
                { name: "metric", neededFor: ["skillRefinement"], neededBy: { workflows: ["skillRefinement"], repositories: [] } },
              ],
            },
          ],
          connections: [
            {
              connectionId: "observabilityMaple:m-1",
              usedBy: ["skillRefinement"],
            },
            { connectionId: "observabilityMaple:m-2", usedBy: [] },
          ],
        },
      ],
    });
  });

  test("marks the sole active git-host repository connection as used by Organization repository when deploying repository env is set", async () => {
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/organization";
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "9901";

    const server: Server = {
      ...SERVER,
      installed: [GITHUB],
      connectors: {
        ...SERVER.connectors,
        github: {
          ...SERVER.connectors.github,
          accounts: [{ ...account("gh-1"), resources: [REPOSITORY] }],
        },
      },
    };
    const running = await start(server);
    expect(
      await running.app.query(makeFunctionReference<"query">("connectors:groups"), {
        sessionToken: await seedSyncedCallerToken(running.app.run, owner, owner.organization),
      }),
    ).toMatchObject({
      categories: [
        {
          connectors: [
            {
              connections: [
                {
                  connectionId: "github:gh-1",
                  usedBy: ["Organization repository"],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(await running.owner.discover()).toMatchObject({
      connectors: [
        {
          connections: [
            {
              connectionId: "github:gh-1",
              usedBy: ["Organization repository"],
            },
          ],
        },
      ],
    });
  });

  test("a single-account connector shows only the bound repository by name and offers no picker", async () => {
    const docs = { id: "1444982662", name: "jive-sh/docs" };
    const unused = () => Promise.reject(new Error("no account assignments should be read"));
    const running = await start({
      ...SERVER,
      installed: [MAPLE],
      settings: {
        ...SERVER.settings,
        maybeRepositoryAccounts: Option.some({
          supportsMultipleAccounts: () => false,
          knownRepositories: () => Promise.resolve([docs, { id: "43", name: "jive-sh/unbound" }]),
          list: unused,
          findAccount: unused,
          observeJob: unused,
          reconcileSignIn: unused,
          movePins: unused,
        }),
      },
      connectors: { ...SERVER.connectors, observabilityMaple: { ...SERVER.connectors.observabilityMaple, accounts: [account("m-1")] } },
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorRepositoryBindings: [
          {
            organization: ORGANIZATION,
            scopeKind: "repository",
            scopeId: docs.id,
            provider: "observability",
            connectionId: "observabilityMaple:m-1",
            updatedAt: 0,
          },
        ],
      }),
    });
    const groups = await running.app.query(makeFunctionReference<"query">("connectors:groups"), {
      sessionToken: await seedSyncedCallerToken(running.app.run, owner, owner.organization),
    });
    const connection = { connectionId: "observabilityMaple:m-1", usedBy: [docs.name] };
    const usedByItems = [{ kind: "repository", label: docs.name, repository: docs.name, url: "https://github.com/jive-sh/docs" }];
    expect(groups).toMatchObject({ categories: [{ connectors: [{ connections: [{ ...connection, usedByItems }] }] }] });
    expect(groups).not.toHaveProperty("categories.0.connectors.0.repositories");
    expect(await running.owner.discover()).toMatchObject({ connectors: [{ connections: [connection] }] });
  });

  test("derives usedBy from repositoryAccounts pins when configured", async () => {
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/organization";
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "9901";

    const encodeAccount = Schema.encodeSync(Schema.Struct({ connectionId: Schema.OptionFromNullOr(Schema.String) }));
    const choices = [
      { id: "9901", name: "jive-sh/organization", ...encodeAccount({ connectionId: Option.some("github:gh-1") }) },
      { id: "42", name: "jive-sh/site", ...encodeAccount({ connectionId: Option.some("github:gh-unused") }) },
      { id: "43", name: "jive-sh/unpinned", ...encodeAccount({ connectionId: Option.none() }) },
    ];
    const unused = () => Promise.reject(new Error("unused"));
    const server: Server = {
      ...SERVER,
      installed: [GITHUB],
      settings: {
        ...SERVER.settings,
        maybeRepositoryAccounts: Option.some({
          supportsMultipleAccounts: (mount) => mount === GITHUB.mount,
          knownRepositories: () => Promise.resolve(choices.map(({ id, name }) => ({ id, name }))),
          list: (_ctx, mount) => Promise.resolve(mount === GITHUB.mount ? choices : []),
          findAccount: unused,
          observeJob: unused,
          reconcileSignIn: unused,
          movePins: unused,
        }),
      },
      connectors: { ...SERVER.connectors, github: multiProviderGithub },
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorRepositoryBindings: [
          {
            organization: ORGANIZATION,
            scopeKind: "repository",
            scopeId: "42",
            provider: "git-host",
            connectionId: "github:gh-unused",
            updatedAt: 0,
          },
        ],
      }),
    };
    const running = await start(server);
    expect(await running.owner.discover()).toMatchObject({
      connectors: [
        {
          connections: [{ usedBy: ["Organization repository"] }, { usedBy: ["jive-sh/site"] }],
        },
      ],
    });
    expect(
      await running.app.query(makeFunctionReference<"query">("connectors:groups"), {
        sessionToken: await seedSyncedCallerToken(running.app.run, owner, owner.organization),
      }),
    ).toMatchObject({
      categories: [
        {
          kind: "git-host",
          connectors: [
            {
              repositories: [
                { id: "9901", name: "jive-sh/organization", connectionId: "github:gh-1" },
                { id: "42", name: "jive-sh/site", connectionId: "github:gh-unused" },
                { id: "43", name: "jive-sh/unpinned", connectionId: NULL },
              ],
              connections: [
                {
                  connectionId: "github:gh-1",
                  usedBy: ["Organization repository"],
                },
                { connectionId: "github:gh-unused", usedBy: ["jive-sh/site"] },
              ],
            },
          ],
        },
        { kind: "static-site-host" },
      ],
    });
  });

  test("falls back to connection.types when connection.schema is absent while still populating neededFor", async () => {
    const server: Server = {
      ...SERVER,
      installed: [GITHUB],
      connectors: {
        ...SERVER.connectors,
        github: { ...SERVER.connectors.github, maybeSchema: Option.none() },
      },
    };
    const running = await start(server);
    const groups = await running.app.query(makeFunctionReference<"query">("connectors:groups"), {
      sessionToken: await seedSyncedCallerToken(running.app.run, owner, owner.organization),
    });
    expect(groups).toMatchObject({
      categories: [
        {
          kind: "git-host",
          connectors: [
            {
              resourcePermissions: [
                {
                  provider: "git-host",
                  resourceType: "repository",
                  label: "repository",
                  description: "",
                  permissions: ["read", "write"],
                  neededFor: ["Organization repository"],
                  neededBy: { workflows: [], repositories: ["Organization repository"] },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(groups).not.toHaveProperty("categories.0.connectors.0.resourcePermissions.0.permissionCapabilities");
  });

  test("populates neededBy from declaredResources and CLI bindings, and forwards permissionCapabilities on groups and discover", async () => {
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/organization";
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "9901";

    const githubConnector = connector(GITHUB);
    const git = resourceProvider(gitHost);
    const docsRepo = git.resource("repository", { connector: githubConnector, id: "jive-sh/docs" }, RESOURCE_METADATA_DEFAULTS);
    const wildcardRepo = git.resource("repository", { connector: githubConnector, id: "*" }, RESOURCE_METADATA_DEFAULTS);
    const orgResource = git.resource("organization", { connector: githubConnector, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const capabilities = { read: ["Read repository contents"], write: ["Push commits and open pull requests"] };

    const running = await start({
      ...SERVER,
      installed: [GITHUB, MAPLE],
      settings: {
        ...SERVER.settings,
        declaredResources: [orgResource, wildcardRepo, docsRepo],
      },
      connectors: {
        ...SERVER.connectors,
        github: {
          ...SERVER.connectors.github,
          maybeSchema: Option.some(() => [
            {
              provider: "git-host",
              resourceTypes: [{ ...resourceType("repository", "repositories"), permissionCapabilities: capabilities }],
            },
          ]),
        },
      },
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorRepositoryBindings: [
          {
            organization: ORGANIZATION,
            scopeKind: "workflow",
            scopeId: "cliAudit",
            provider: "observability",
            resource: "metric",
            connectionId: "observabilityMaple:m-1",
            updatedAt: 0,
          },
          {
            organization: ORGANIZATION,
            scopeKind: "repository",
            scopeId: "jive-sh/docs",
            provider: "observability",
            connectionId: "observabilityMaple:m-1",
            updatedAt: 0,
          },
        ],
      }),
    });

    const groups = await running.app.query(makeFunctionReference<"query">("connectors:groups"), {
      sessionToken: await seedSyncedCallerToken(running.app.run, owner, owner.organization),
    });
    const discovered = await running.owner.discover();

    expect(groups).toMatchObject({
      categories: [
        {
          kind: "git-host",
          connectors: [
            {
              mount: "github",
              resourcePermissions: [
                {
                  provider: "git-host",
                  resourceType: "repository",
                  permissionCapabilities: capabilities,
                  neededFor: ["Organization repository"],
                  neededBy: { workflows: [], repositories: ["jive-sh/docs", "jive-sh/organization"] },
                },
              ],
            },
          ],
        },
        {
          kind: "observability",
          connectors: [
            {
              mount: "observabilityMaple",
              resourcePermissions: [
                {
                  provider: "observability",
                  resourceType: "monitor",
                  neededFor: [],
                  neededBy: { workflows: [], repositories: ["jive-sh/docs"] },
                },
                {
                  provider: "observability",
                  resourceType: "metric",
                  neededFor: [],
                  neededBy: { workflows: ["cliAudit"], repositories: ["jive-sh/docs"] },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(groups).not.toHaveProperty("categories.1.connectors.0.resourcePermissions.0.permissionCapabilities");

    expect(discovered).toMatchObject({
      status: "discovered",
      connectors: [
        {
          mount: "github",
          providers: [
            {
              provider: "git-host",
              resourceTypes: [
                {
                  name: "repository",
                  permissionCapabilities: capabilities,
                  neededFor: ["Organization repository"],
                  neededBy: { workflows: [], repositories: ["jive-sh/docs", "jive-sh/organization"] },
                },
              ],
            },
          ],
        },
        {
          mount: "observabilityMaple",
          providers: [
            {
              provider: "observability",
              resourceTypes: [
                { name: "monitor", neededFor: [], neededBy: { workflows: [], repositories: ["jive-sh/docs"] } },
                { name: "metric", neededFor: [], neededBy: { workflows: ["cliAudit"], repositories: ["jive-sh/docs"] } },
              ],
            },
          ],
        },
      ],
    });
    expect(discovered).not.toHaveProperty("connectors.1.providers.0.resourceTypes.0.permissionCapabilities");
  });
});
