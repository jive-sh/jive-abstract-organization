import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Record } from "effect";
import { convexIdentity } from "jive-connector-convex";
import { githubIdentity } from "jive-connector-github";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { NULL } from "./callers";
import { GITHUB_ACTIONS_ISSUER, older, PLAIN, WITH_GITHUB } from "./github-pipeline";
import { SYNCED_CALLER_DEFAULTS, isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";

/**
 * The app's Connectors flow on the organization's server: `groups` for any member, and credential or device sign-in for an
 * owner, each called with their synced session token.
 */
const ORGANIZATION = "jive-sh";
const owner = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-7",
  organization: ORGANIZATION,
  isAdmin: true,
});
const member = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-member",
  organization: ORGANIZATION,
  isAdmin: false,
});
const job = {
  issuer: GITHUB_ACTIONS_ISSUER,
  subject: "repo:jive-sh/site",
  repository_id: "42",
  repository_owner_id: "1001",
  repository: "jive-sh/site",
  workflow_ref: "jive-sh/site/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: Math.floor(Date.now() / 1000),
};

const device = { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } as const;
const region = {
  inputs: [{ name: "region", input: { _tag: "Choice", options: ["nyc2", "ams3"] } }],
  steps: [{ kind: "oauth-pkce" }, { kind: "done" }],
} as const;
const zone = { inputs: [{ name: "account", input: { _tag: "FreeText" } }], steps: [{ kind: "device-code" }, { kind: "done" }] } as const;
const GITHUB: InstalledConnector = {
  ...PLAIN,
  mount: "gitHostGithub",
  identity: { system: "github", name: "GitHub", reach: "repositoryOwner", passkeySites: [], signIn: { _tag: "Offered", declaration: device } },
};
const DIGITALOCEAN: InstalledConnector = {
  ...PLAIN,
  mount: "computeDigitalOcean",
  identity: { system: "digitalocean", name: "DigitalOcean", reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration: region } },
};
const CLOUDFLARE: InstalledConnector = {
  ...PLAIN,
  mount: "domainHostCloudflare",
  identity: { system: "cloudflare", name: "Cloudflare", reach: "account", passkeySites: [], signIn: { _tag: "Offered", declaration: zone } },
};
const JIRA: InstalledConnector = {
  ...PLAIN,
  mount: "taskBoardJira",
  identity: { system: "jira", name: "Jira", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
};

const PROVIDES: Readonly<Record<string, ReadonlyArray<{ readonly provider: string; readonly type: string }>>> = {
  backendHostConvex: [{ provider: "backend-host", type: "server" }],
  gitHostGithub: [
    { provider: "git-host", type: "repository" },
    { provider: "git-host", type: "organization" },
  ],
  computeDigitalOcean: [
    { provider: "compute", type: "worker" },
    { provider: "compute", type: "filesystem" },
  ],
  domainHostCloudflare: [{ provider: "domain-host", type: "zone" }],
  taskBoardJira: [{ provider: "task-board", type: "board" }],
};
const repository = { provider: "git-host", resourceType: "repository" };
const repositorySchema = {
  provider: "git-host",
  resourceTypes: [{ name: "repository", label: "Repositories", description: "Git repositories", permissions: ["read"] }],
};
const repositoryPermission = {
  ...repository,
  label: "Repositories",
  description: "Git repositories",
  permissions: ["read"],
  neededFor: ["Organization repository"],
};
const started = {
  status: "started",
  requestId: "req-1",
  verificationUrl: "https://github.com/login/device",
  userCode: "ABCD-1234",
  expiresAt: 1_900_000_000_000,
  pollAfterMs: 5000,
};

interface Call {
  readonly mount: string;
  readonly name: "request" | "connect" | "start" | "poll" | "present";
  readonly args: unknown;
}
type Settings = Omit<Parameters<typeof connectorFunctions>[0], "organization" | "installed" | "components">;
interface Server {
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly githubAccounts: ReadonlyArray<object>;
  /** What the organization's app gives `connectorFunctions` beside its connectors. */
  readonly settings: Settings;
  /** What each connector answers to `connection.request`, `connection.connect`, `deviceSignIn.poll` and `deviceSignIn.present`. */
  readonly request: object;
  readonly connect: object;
  readonly poll: object;
  readonly present: object;
  /** Optional live `connection.options` handlers keyed by mount. */
  readonly optionsByMount: Readonly<Record<string, () => unknown>>;
  /** Optional live `connection.setupSteps` handlers keyed by mount. */
  readonly setupStepsByMount: Readonly<Record<string, () => unknown>>;
  /** Optional live `connection.schema` handlers keyed by mount. */
  readonly schemaByMount: Readonly<Record<string, () => unknown>>;
}
const SERVER: Server = {
  installed: [GITHUB, DIGITALOCEAN, CLOUDFLARE, JIRA],
  githubAccounts: [{ connection: "g1", account: { id: "1", name: "alex-gh" }, expiresAt: NULL, resources: [repository] }],
  settings: CONNECTOR_DEFAULTS,
  request: { status: "ready", warning: "Can read repositories." },
  connect: { status: "connected", connection: "deployment-1" },
  poll: { status: "pending", pollAfterMs: 7000 },
  present: started,
  optionsByMount: {},
  setupStepsByMount: {},
  schemaByMount: {},
};

const start = (server: Server) => {
  const calls: Array<Call> = [];
  const functions = connectorFunctions({
    ...server.settings,
    organization: ORGANIZATION,
    installed: server.installed,
    components: componentsGeneric(),
  });
  const app = convexTest(
    defineSchema({
      ...connectorCliTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/connectors.ts": () => Promise.resolve(functions),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization: ORGANIZATION,
            policy: createTeamPolicy(ORGANIZATION, []),
            connectors: [],
            components: {},
          }),
        ),
    },
  );
  for (const { mount } of server.installed) {
    const answering =
      (name: Call["name"], answer: object) =>
      (_ctx: unknown, ...given: Array<unknown>) => {
        calls.push({ mount, name, args: Option.getOrThrow(Array.head(given)) });
        return answer;
      };
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () =>
        Promise.resolve({
          types: queryGeneric({ args: {}, handler: () => Option.getOrElse(Record.get(PROVIDES, mount), () => [{ provider: "other", type: "thing" }]) }),
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
            mount === "gitHostGithub" && organization === ORGANIZATION ? server.githubAccounts : [],
          ),
          schema: queryGeneric({
            args: {},
            handler: () => Option.match(Record.get(server.schemaByMount, mount), { onNone: () => [repositorySchema], onSome: (handler) => handler() }),
          }),
          ...Object.fromEntries(Array.fromOption(Record.get(server.optionsByMount, mount)).map((handler) => ["options", queryGeneric({ args: {}, handler })])),
          ...Object.fromEntries(
            Array.fromOption(Record.get(server.setupStepsByMount, mount)).map((handler) => ["setupSteps", queryGeneric({ args: {}, handler })]),
          ),
          request: queryGeneric(answering("request", server.request)),
          connect: actionGeneric(answering("connect", server.connect)),
        }),
      [`./${mount}/deviceSignIn.ts`]: () =>
        Promise.resolve({
          start: actionGeneric(answering("start", started)),
          poll: actionGeneric(answering("poll", server.poll)),
          present: queryGeneric(answering("present", server.present)),
        }),
    });
  }
  /** The functions as one caller reaches them: with their synced session or pipeline token, or with none. */
  const as = (maybeIdentity: Option.Option<object>, internal = false) => {
    const resolveCall = async (args: object) => {
      if (internal) return { caller: app, args: { ...args } };
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        return { caller: app, args: { ...args, sessionToken } };
      }
      return {
        caller: Option.match(maybeIdentity, {
          onNone: () => app,
          onSome: (identity) => app.withIdentity(identity),
        }),
        args: { ...args, sessionToken: "invalid" },
      };
    };
    return {
      groups: async (): Promise<Groups> => {
        const { caller, args } = await resolveCall({});
        return caller.query(makeFunctionReference<"query">("connectors:groups"), args);
      },
      request: async (args: object): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.query(makeFunctionReference<"query">("connectors:request"), withAuth);
      },
      startSignIn: async (mount: string, args: object = { inputs: {} }): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall({
          mount,
          ...args,
        });
        return caller.action(makeFunctionReference<"action">("connectors:startSignIn"), withAuth);
      },
      pollSignIn: async (mount: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall({
          mount,
          requestId: "req-1",
          ...args,
        });
        return caller.action(makeFunctionReference<"action">("connectors:pollSignIn"), withAuth);
      },
      call: async (name: string, args: object): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.action(makeFunctionReference<"action">(`connectors:${name}`), withAuth);
      },
    };
  };
  const signsIn = () => calls.filter(({ name }) => name !== "request");
  return { functions, app, calls, signsIn, as, owner: as(Option.some(owner)), member: as(Option.some(member)) };
};
interface Groups {
  readonly canConnect: boolean;
  readonly categories: ReadonlyArray<{ readonly kind: string; readonly name: string; readonly connectors: ReadonlyArray<{ readonly mount: string }> }>;
}
const refusal = (reason: string) => ({ status: "refused", reason });
const UNAVAILABLE = refusal("This connector sign-in is unavailable.");
const INVALID_INPUTS = refusal("Enter the requested connector inputs.");
const NOT_A_MEMBER = "Only a member of this organization may read its connectors.";

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001";
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "Jive-sh";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
});

describe("the organization's connectors, grouped", () => {
  test("group each connector under the providers it implements, with its mount, its connections and the sign-in the app can run", async () => {
    const groups = await start(SERVER).owner.groups();
    expect(groups.canConnect).toBe(true);
    expect(groups.categories.map(({ kind, name }) => ({ kind, name }))).toEqual([
      { kind: "git-host", name: "Git host" },
      { kind: "compute", name: "Compute" },
      { kind: "domain-host", name: "Domain host" },
      { kind: "task-board", name: "Task board" },
    ]);
    expect<unknown>(groups.categories.slice(0, 1)).toEqual([
      {
        kind: "git-host",
        name: "Git host",
        connectors: [
          {
            mount: "gitHostGithub",
            system: "github",
            name: "GitHub",
            connectHosts: ["app"],
            connect: device,
            connectOptions: [
              {
                id: "default",
                label: "Default",
                description: "Connect with the default sign-in method.",
                inputs: [],
                steps: [{ kind: "device-code" }, { kind: "done" }],
                flatSteps: [
                  { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
                  { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
                  { id: "sign-in-approve", kind: "sign-in-approve", title: "Approve in GitHub", doneTitle: "Signed in to GitHub" },
                ],
              },
            ],
            resourceTypes: ["organization", "repository"],
            resourcePermissions: [],
            connections: [
              {
                connectionId: "gitHostGithub:g1",
                canonicalId: "account.1",
                accountName: "alex-gh",
                resources: NULL,
                enabled: [repository],
                usedBy: [],
                usedByItems: [],
                flatSteps: [
                  { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
                  { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
                  { id: "sign-in-approve", kind: "sign-in-approve", title: "Approve in GitHub", doneTitle: "Signed in to GitHub" },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  test("lists each connection's method and omits it when the connector reports none", async () => {
    const groups = await start({
      ...SERVER,
      installed: [GITHUB],
      githubAccounts: [
        ...SERVER.githubAccounts,
        { connection: "g2", account: { id: "2", name: "team" }, method: "jive-app" },
        { connection: "g3", account: { id: "3", name: "alex" }, method: "personal-account" },
      ],
    }).member.groups();
    expect(groups).not.toHaveProperty("categories.0.connectors.0.connections.0.method");
    expect(groups).toMatchObject({
      categories: [
        {
          connectors: [
            {
              connections: [
                { connectionId: "gitHostGithub:g1" },
                { connectionId: "gitHostGithub:g2", method: "jive-app" },
                { connectionId: "gitHostGithub:g3", method: "personal-account" },
              ],
            },
          ],
        },
      ],
    });
  });

  test("lists enabled resources separately and passes only the owner's selected resources to a new sign-in", async () => {
    const server = start({ ...SERVER, installed: [{ ...GITHUB, requestedResources: true }] });
    expect(await server.owner.groups()).toMatchObject({
      categories: [{ connectors: [{ resourcePermissions: [repositoryPermission], connections: [{ enabled: [repository], usedBy: [] }] }] }],
    });
    const requested = [repository];
    expect(await server.owner.request({ mount: "gitHostGithub", requested })).toEqual({ warning: "Can read repositories." });
    expect(await server.owner.startSignIn("gitHostGithub", { inputs: {}, requested: [] })).toEqual(refusal("Select at least one resource to enable."));
    expect(await server.owner.startSignIn("gitHostGithub")).toEqual(refusal("Select at least one resource to enable."));
    expect(server.signsIn()).toEqual([]);
    expect(await server.owner.startSignIn("gitHostGithub", { inputs: {}, requested })).toMatchObject({ status: "waiting" });
    expect(server.signsIn()).toEqual([{ mount: "gitHostGithub", name: "start", args: { owner: owner.subject, organization: ORGANIZATION, requested } }]);
  });

  test("show no sign-in for a connector that needs a redirect back, or has none", async () => {
    const { categories } = await start(SERVER).owner.groups();
    const connector = (mount: string) => categories.flatMap(({ connectors }) => connectors).filter((one) => one.mount === mount);
    expect(connector("computeDigitalOcean")).toMatchObject([{ connect: NULL, connectOptions: [], connectHosts: [] }]);
    expect(connector("taskBoardJira")).toMatchObject([{ connect: NULL, connectOptions: [], connectHosts: [] }]);
    expect(connector("domainHostCloudflare")).toMatchObject([
      {
        connect: zone,
        connectOptions: [{ id: "default", label: "Default", description: "Connect with the default sign-in method.", ...zone }],
        connectHosts: ["app"],
      },
    ]);
  });

  test("expose app-capable connectOptions for multi-option connectors and support live connection.options", async () => {
    const multiGithub: InstalledConnector = {
      ...GITHUB,
      requestedResources: true,
      identity: {
        ...GITHUB.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "personal-account", label: "Personal account", description: "Personal OAuth", declaration: device },
            { id: "jive-app", label: "Jive GitHub App", description: "GitHub App install", declaration: zone },
            { id: "oauth-web", label: "Web OAuth", description: "Redirect OAuth", declaration: region },
          ],
        },
      },
    };
    const redirectOnly: InstalledConnector = {
      ...DIGITALOCEAN,
      identity: {
        ...DIGITALOCEAN.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "oauth-a", label: "OAuth A", description: "Redirect A", declaration: region },
            { id: "oauth-b", label: "OAuth B", description: "Redirect B", declaration: region },
          ],
        },
      },
    };
    const groups = await start({ ...SERVER, installed: [multiGithub, redirectOnly] }).owner.groups();
    const byMount = (mount: string) => groups.categories.flatMap(({ connectors }) => connectors).filter((one) => one.mount === mount);
    expect(byMount("gitHostGithub")).toMatchObject([
      {
        connectHosts: ["app"],
        connect: NULL,
        connectOptions: [
          { id: "personal-account", label: "Personal account", description: "Personal OAuth", ...device },
          { id: "jive-app", label: "Jive GitHub App", description: "GitHub App install", ...zone },
        ],
      },
    ]);
    expect(byMount("computeDigitalOcean")).toMatchObject([{ connectHosts: [], connect: NULL, connectOptions: [] }]);

    const liveOverride = [
      { id: "live-app", label: "Live App", description: "From connection.options", ...zone },
      { id: "live-oauth", label: "Live OAuth", description: "Redirect", ...region },
    ];
    const overridden = await start({ ...SERVER, installed: [GITHUB], optionsByMount: { gitHostGithub: () => liveOverride } }).owner.groups();
    expect(overridden).toMatchObject({
      categories: [
        {
          connectors: [
            {
              connectHosts: ["app"],
              connect: NULL,
              connectOptions: [{ id: "live-app", label: "Live App", description: "From connection.options", ...zone }],
            },
          ],
        },
      ],
    });
  });

  test("attaches flatSteps, canonicalId, permissionCapabilities, and neededBy for 0.34 connectors", async () => {
    const liveOptions = [
      {
        id: "personal-account",
        label: "Personal account",
        description: "Personal OAuth",
        canonicalType: "personal-account",
        signInHost: "github.com",
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
        setupSteps: [{ _tag: "OrganizationSshKey", step: "ssh-key", host: "github.com", canAutomate: true, methods: ["personal-account"] }],
      },
      {
        id: "jive-app",
        label: "Jive GitHub App",
        description: "GitHub App install",
        canonicalType: "github-app",
        signInHost: "github.com",
        deviceCodeHasUserCode: false,
        inputs: [],
        steps: [{ kind: "device-code" }, { kind: "done" }],
      },
    ];
    const capabilities = { read: ["Read repository contents"] };
    const groups = await start({
      ...SERVER,
      installed: [{ ...GITHUB, requestedResources: true }],
      optionsByMount: { gitHostGithub: () => liveOptions },
      schemaByMount: {
        gitHostGithub: () => [
          {
            provider: "git-host",
            resourceTypes: [
              {
                name: "repository",
                label: "Repositories",
                description: "Git repositories",
                permissions: ["read"],
                permissionCapabilities: capabilities,
              },
            ],
          },
        ],
      },
      githubAccounts: [
        {
          connection: "g1",
          account: { id: "42", name: "alex-gh" },
          method: "personal-account",
          resources: [repository],
          setup: [
            {
              _tag: "OrganizationSshKey",
              step: "ssh-key",
              keyTitle: "Jive",
              instructions: "Add key",
              sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest",
              canAutomate: true,
            },
          ],
        },
        {
          connection: "g2",
          account: { id: "9900", name: "jive-sh" },
          method: "jive-app",
          resources: [repository],
        },
      ],
    }).owner.groups();

    expect(groups).toMatchObject({
      categories: [
        {
          kind: "git-host",
          connectors: [
            {
              mount: "gitHostGithub",
              resourcePermissions: [
                {
                  ...repositoryPermission,
                  permissionCapabilities: capabilities,
                  neededBy: { workflows: [], repositories: ["Organization repository"] },
                },
              ],
              connectOptions: [
                {
                  id: "personal-account",
                  canonicalType: "personal-account",
                  signInHost: "github.com",
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
                    { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
                    { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
                    { id: "sign-in-approve", kind: "sign-in-approve", title: "Approve at github.com", doneTitle: "Signed in at github.com" },
                    {
                      id: "ssh-key",
                      kind: "ssh-key",
                      title: "Set up SSH keys (1-click)",
                      doneTitle: "SSH keys configured",
                      setupStep: "ssh-key",
                      canAutomate: true,
                    },
                  ],
                },
                {
                  id: "jive-app",
                  canonicalType: "github-app",
                  signInHost: "github.com",
                  deviceCodeHasUserCode: false,
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
                    { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
                    { id: "sign-in-approve", kind: "sign-in-approve", title: "Sign in at github.com", doneTitle: "Signed in at github.com" },
                  ],
                },
              ],
              connections: [
                {
                  connectionId: "gitHostGithub:g1",
                  canonicalId: "personal-account.42",
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
                    { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
                    { id: "sign-in-code", kind: "sign-in-code", title: "Copy sign-in code", doneTitle: "Copied sign-in code" },
                    { id: "sign-in-approve", kind: "sign-in-approve", title: "Approve at github.com", doneTitle: "Signed in at github.com" },
                    {
                      id: "ssh-key",
                      kind: "ssh-key",
                      title: "Set up SSH keys (1-click)",
                      doneTitle: "SSH keys configured",
                      setupStep: "ssh-key",
                      canAutomate: true,
                    },
                  ],
                },
                {
                  connectionId: "gitHostGithub:g2",
                  canonicalId: "github-app.9900",
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type", title: "Choose connection type", doneTitle: "Connection type" },
                    { id: "permissions", kind: "permissions", title: "Choose permissions", doneTitle: "Permissions" },
                    { id: "sign-in-approve", kind: "sign-in-approve", title: "Sign in at github.com", doneTitle: "Signed in at github.com" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  test("synthesizes passkey flatSteps from identity.passkeySites and omits permissionCapabilities for pre-0.34 connectors", async () => {
    const legacyPasskey: InstalledConnector = {
      ...GITHUB,
      requestedResources: true,
      identity: { ...GITHUB.identity, passkeySites: ["github.com"] },
    };
    const groups = await start({
      ...SERVER,
      installed: [legacyPasskey],
      githubAccounts: [{ connection: "g1", account: { name: "alex-gh" }, resources: [repository] }],
    }).owner.groups();

    expect(groups).toMatchObject({
      categories: [
        {
          connectors: [
            {
              resourcePermissions: [
                {
                  ...repositoryPermission,
                  neededBy: { workflows: [], repositories: ["Organization repository"] },
                },
              ],
              connectOptions: [
                {
                  id: "default",
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type" },
                    { id: "permissions", kind: "permissions" },
                    { id: "sign-in-code", kind: "sign-in-code" },
                    { id: "sign-in-approve", kind: "sign-in-approve" },
                    { id: "passkey:provider", kind: "passkey-provider", setupStep: "passkey", rpId: "github.com" },
                    { id: "passkey:register", kind: "passkey-register", setupStep: "passkey", rpId: "github.com" },
                    { id: "passkey:verify", kind: "passkey-verify", setupStep: "passkey", rpId: "github.com" },
                  ],
                },
              ],
              connections: [
                {
                  connectionId: "gitHostGithub:g1",
                  canonicalId: "account.alex-gh",
                },
              ],
            },
          ],
        },
      ],
    });
    expect(groups).not.toHaveProperty("categories.0.connectors.0.resourcePermissions.0.permissionCapabilities");
  });

  test("filters connection.setupSteps by option method when options do not inline setupSteps", async () => {
    const multiGithub: InstalledConnector = {
      ...GITHUB,
      identity: {
        ...GITHUB.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "personal-account", label: "Personal account", description: "Personal OAuth", declaration: device },
            { id: "jive-app", label: "Jive GitHub App", description: "GitHub App install", declaration: device },
          ],
        },
      },
    };
    const groups = await start({
      ...SERVER,
      installed: [multiGithub],
      setupStepsByMount: {
        gitHostGithub: () => [{ _tag: "OrganizationSshKey", step: "ssh-key", methods: ["personal-account"] }],
      },
    }).owner.groups();

    expect(groups).toMatchObject({
      categories: [
        {
          connectors: [
            {
              connectOptions: [
                {
                  id: "personal-account",
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type" },
                    { id: "sign-in-code", kind: "sign-in-code" },
                    { id: "sign-in-approve", kind: "sign-in-approve" },
                    { id: "ssh-key", kind: "ssh-key", title: "Add SSH keys", setupStep: "ssh-key" },
                  ],
                },
                {
                  id: "jive-app",
                  flatSteps: [
                    { id: "connection-type", kind: "connection-type" },
                    { id: "sign-in-code", kind: "sign-in-code" },
                    { id: "sign-in-approve", kind: "sign-in-approve" },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
  });

  test("keep the accounts of a connector built before identities declared a sign-in this way, and offer no sign-in to it", async () => {
    const server = start({ ...SERVER, installed: [older("gitHostGithub", { system: "github", name: "GitHub", connect: device })] });
    expect(await server.owner.groups()).toMatchObject({
      categories: [{ connectors: [{ connect: NULL, connectHosts: [], connections: [{ connectionId: "gitHostGithub:g1", accountName: "alex-gh" }] }] }],
    });
    expect(await server.owner.startSignIn("gitHostGithub")).toEqual(UNAVAILABLE);
  });

  test("say why this organization takes no new connector, where it says so", async () => {
    expect(await start(SERVER).owner.groups()).not.toHaveProperty("installBlocked");
    expect(await start({ ...SERVER, settings: { ...CONNECTOR_DEFAULTS, maybeInstallBlocked: Option.some("Not now.") } }).owner.groups()).toMatchObject({
      canConnect: true,
      installBlocked: "Not now.",
    });
  });

  test("warn of what a new credential may do only for a connector that supports a selection, and pass on its refusal", async () => {
    const plain = start(SERVER);
    for (const mount of ["gitHostGithub", "gitLab"]) {
      await expect(plain.member.request({ mount, requested: [repository] })).rejects.toThrow("This connector does not support resource selection.");
    }
    expect(plain.calls).toEqual([]);
    const selectable = start({ ...SERVER, installed: [{ ...GITHUB, requestedResources: true }], request: refusal("No such resource.") });
    await expect(selectable.member.request({ mount: "gitHostGithub", requested: [repository] })).rejects.toThrow("No such resource.");
  });

  test("validates and forwards method on connection:request while keeping legacy Offered connectors compatible", async () => {
    const legacy = start({ ...SERVER, installed: [{ ...GITHUB, requestedResources: true }] });
    expect(await legacy.owner.request({ mount: "gitHostGithub", requested: [repository], method: "default" })).toEqual({ warning: "Can read repositories." });
    expect(legacy.calls).toEqual([{ mount: "gitHostGithub", name: "request", args: { requested: [repository] } }]);
    await expect(legacy.owner.request({ mount: "gitHostGithub", requested: [repository], method: "jive-app" })).rejects.toThrow(
      'GitHub has no connection option "jive-app"; valid options: default.',
    );

    const multiGithub: InstalledConnector = {
      ...GITHUB,
      requestedResources: true,
      identity: {
        ...GITHUB.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "personal-account", label: "Personal account", description: "Personal OAuth", declaration: device },
            { id: "jive-app", label: "Jive GitHub App", description: "GitHub App install", declaration: zone },
          ],
        },
      },
    };
    const multi = start({ ...SERVER, installed: [multiGithub] });
    await expect(multi.owner.request({ mount: "gitHostGithub", requested: [repository] })).rejects.toThrow(
      "GitHub requires a connection option (method); valid options: personal-account, jive-app.",
    );
    await expect(multi.owner.request({ mount: "gitHostGithub", requested: [repository], method: "unknown" })).rejects.toThrow(
      'GitHub has no connection option "unknown"; valid options: personal-account, jive-app.',
    );
    expect(multi.calls).toEqual([]);
    expect(await multi.owner.request({ mount: "gitHostGithub", requested: [repository], method: "jive-app" })).toEqual({ warning: "Can read repositories." });
    expect(multi.calls).toEqual([{ mount: "gitHostGithub", name: "request", args: { requested: [repository], method: "jive-app" } }]);
  });

  test("a member reads them, but may not connect", async () => {
    expect((await start(SERVER).member.groups()).canConnect).toBe(false);
  });

  test.each([
    { name: "a person of another organization", maybeIdentity: Option.some<object>({ ...owner, organization: "other" }) },
    { name: "a job of the CI gate", maybeIdentity: Option.some<object>(job) },
    { name: "no token", maybeIdentity: Option.none<object>() },
  ])("refuses $name", async ({ maybeIdentity }) => {
    const server = start({ ...SERVER, installed: [...WITH_GITHUB, { ...GITHUB, requestedResources: true }] });
    await expect(server.as(maybeIdentity).groups()).rejects.toThrow(NOT_A_MEMBER);
    await expect(server.as(maybeIdentity).request({ mount: "gitHostGithub", requested: [repository] })).rejects.toThrow(NOT_A_MEMBER);
    expect(server.calls).toEqual([]);
  });
});

describe("an owner's direct credential sign-in", () => {
  const mount = "backendHostConvex";
  const installed = [{ ...PLAIN, mount, identity: convexIdentity, requestedResources: true }];
  const method = "deployment-key";
  const inputs = { "deploy-key": "test-only", "server-url": "https://example.convex.cloud" };
  const requested = [{ provider: "backend-host", resourceType: "server" }];

  test("groups offers the deployment key alongside the device code, and startSignIn completes without polling", async () => {
    const server = start({ ...SERVER, installed });
    expect(await server.owner.groups()).toMatchObject({
      categories: [
        {
          kind: "backend-host",
          connectors: [
            {
              mount,
              connectHosts: ["app"],
              connectOptions: [{ id: "convex-account" }, { id: method, steps: [{ kind: "done" }] }],
            },
          ],
        },
      ],
    });
    expect(await server.owner.startSignIn(mount, { method, inputs, requested })).toEqual({
      status: "completed",
      step: { kind: "done", connectionId: "backendHostConvex:deployment-1" },
    });
    expect(server.signsIn()).toEqual([
      { mount, name: "connect", args: { method, organization: ORGANIZATION, reach: [ORGANIZATION], requested, blob: JSON.stringify(inputs) } },
    ]);
  });

  test("offers a single direct sign-in without forwarding a legacy method or unsupported resource selection", async () => {
    const declaration = { inputs: zone.inputs, steps: [{ kind: "done" }] } as const;
    const identity = { ...CLOUDFLARE.identity, signIn: { _tag: "Offered", declaration } } as const;
    const server = start({ ...SERVER, installed: [{ ...CLOUDFLARE, identity }] });
    expect(await server.owner.groups()).toMatchObject({
      categories: [{ connectors: [{ connect: declaration, connectOptions: [{ id: "default", ...declaration }], connectHosts: ["app"] }] }],
    });
    await server.owner.startSignIn(CLOUDFLARE.mount, { inputs: { account: "example" } });
    expect(server.signsIn()).toEqual([
      { mount: CLOUDFLARE.mount, name: "connect", args: { organization: ORGANIZATION, reach: [ORGANIZATION], blob: JSON.stringify({ account: "example" }) } },
    ]);
    expect(await server.owner.pollSignIn(CLOUDFLARE.mount)).toEqual(UNAVAILABLE);
  });

  test("validates credentials and requested resources before dispatch, refuses device polling and returns the connector's refusal", async () => {
    const denied = refusal("The deployment rejected the key.");
    const server = start({ ...SERVER, installed, connect: denied });
    expect(await server.owner.startSignIn(mount, { method, inputs: {}, requested })).toEqual(INVALID_INPUTS);
    expect(await server.owner.startSignIn(mount, { method, inputs })).toEqual(refusal("Select at least one resource to enable."));
    expect(await server.owner.pollSignIn(mount, { method })).toEqual(UNAVAILABLE);
    expect(server.signsIn()).toEqual([]);
    expect(await server.owner.startSignIn(mount, { method, inputs, requested })).toEqual(denied);
    expect(server.signsIn()).toHaveLength(1);
  });
});

describe("an owner's sign-in", () => {
  const waiting = {
    status: "waiting",
    requestId: "req-1",
    step: { kind: "device-code", verificationUrl: "https://github.com/login/device", userCode: "ABCD-1234", expiresAt: 1_900_000_000_000, pollAfterMs: 5000 },
  };

  test("starts the connector's own device sign-in as the owner's account, for this organization, and shows its code", async () => {
    const server = start(SERVER);
    expect(await server.owner.startSignIn("gitHostGithub")).toEqual(waiting);
    expect(server.signsIn()).toEqual([{ mount: "gitHostGithub", name: "start", args: { owner: "account-7", organization: ORGANIZATION } }]);
  });

  test("passes the connector's inputs, only once they are all there and valid", async () => {
    const server = start(SERVER);
    for (const inputs of [{}, { account: "a", extra: "b" }, { zone: "acme" }, { account: "a".repeat(16_385) }]) {
      expect(await server.owner.startSignIn("domainHostCloudflare", { inputs })).toEqual(INVALID_INPUTS);
    }
    expect(server.signsIn()).toEqual([]);
    await server.owner.startSignIn("domainHostCloudflare", { inputs: { account: "acme" } });
    expect(server.signsIn()).toEqual([
      { mount: "domainHostCloudflare", name: "start", args: { owner: "account-7", organization: ORGANIZATION, inputs: { account: "acme" } } },
    ]);
  });

  test("takes only a choice the connector offers", async () => {
    const server = start({
      ...SERVER,
      installed: [{ ...DIGITALOCEAN, identity: { ...DIGITALOCEAN.identity, signIn: { _tag: "Offered", declaration: { ...region, steps: device.steps } } } }],
    });
    expect(await server.owner.startSignIn("computeDigitalOcean", { inputs: { region: "moon1" } })).toEqual(INVALID_INPUTS);
    expect(server.signsIn()).toEqual([]);
    expect(await server.owner.startSignIn("computeDigitalOcean", { inputs: { region: "ams3" } })).toEqual(waiting);
  });

  test("asks no resources of a connector that supports no selection", async () => {
    const server = start(SERVER);
    expect(await server.owner.startSignIn("gitHostGithub", { inputs: {}, requested: [repository] })).toEqual(
      refusal("This connector does not support resource selection."),
    );
    expect(server.signsIn()).toEqual([]);
  });

  test("polls it as the same account, serving this organization with its GitHub owner's login as the reach", async () => {
    const server = start(SERVER);
    expect(await server.owner.pollSignIn("gitHostGithub")).toEqual({ ...waiting, step: { ...waiting.step, pollAfterMs: 7000 } });
    expect(server.signsIn()).toEqual([
      {
        mount: "gitHostGithub",
        name: "poll",
        args: {
          owner: "account-7",
          requestId: "req-1",
          organization: ORGANIZATION,
          uses: [{ organization: ORGANIZATION, reach: ["jive-sh"] }],
        },
      },
      {
        mount: "gitHostGithub",
        name: "present",
        args: {
          owner: "account-7",
          requestId: "req-1",
          organization: ORGANIZATION,
        },
      },
    ]);
  });

  const usesPolledWith = async (connector: InstalledConnector) => {
    const server = start({ ...SERVER, installed: [connector] });
    await server.owner.pollSignIn(connector.mount);
    return server
      .signsIn()
      .filter(({ name }) => name === "poll")
      .map(({ args }) => args);
  };
  const signingInto = (system: string, reach: "account" | "repositoryOwner"): InstalledConnector => ({
    ...PLAIN,
    mount: `${system}Connector`,
    identity: { system, name: system, reach, passkeySites: [], signIn: { _tag: "Offered", declaration: device } },
  });

  test.each([
    {
      name: "jive-connector-github's own connector, with the GitHub owner's login",
      connector: { ...PLAIN, mount: "github", identity: githubIdentity },
      login: "Jive-sh",
      reach: ["jive-sh"],
    },
    { name: "Cloudflare, where a GitHub login names nothing, with everything", connector: CLOUDFLARE, login: "Jive-sh", reach: ["*"] },
    { name: "npm, with everything", connector: signingInto("npm", "account"), login: "Jive-sh", reach: ["*"] },
    {
      name: "another git host that declares the repositories' owner, with that login",
      connector: signingInto("anotherGitHost", "repositoryOwner"),
      login: "Jive-sh",
      reach: ["jive-sh"],
    },
    { name: "a git host, with everything while no owner's login is set", connector: GITHUB, login: "", reach: ["*"] },
  ])("polls $name", async ({ connector, login, reach }) => {
    process.env[GITHUB_OWNER_LOGIN_VARIABLE] = login;
    expect(await usesPolledWith(connector)).toMatchObject([{ uses: [{ organization: ORGANIZATION, reach }] }]);
  });

  test("polls a git host with everything on a server that knows no owner's login", async () => {
    delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
    expect(await usesPolledWith(GITHUB)).toMatchObject([{ uses: [{ organization: ORGANIZATION, reach: ["*"] }] }]);
  });

  test("polls each connector of one server with its own reach, whichever is installed first", async () => {
    const server = start(SERVER);
    await server.owner.pollSignIn("domainHostCloudflare");
    await server.owner.pollSignIn("gitHostGithub");
    expect(server.signsIn().filter(({ name }) => name === "poll")).toMatchObject([
      { mount: "domainHostCloudflare", args: { uses: [{ reach: ["*"] }] } },
      { mount: "gitHostGithub", args: { uses: [{ reach: ["jive-sh"] }] } },
    ]);
  });

  test.each([
    { declared: "no reach", reach: {} },
    { declared: "another reach", reach: { reach: "everything" } },
  ])("refuses a connector that declares $declared, before it is asked anything", async ({ reach }) => {
    const server = start({
      ...SERVER,
      installed: [older("old", { system: "older", name: "Older", passkeySites: [], signIn: { _tag: "Offered", declaration: device }, ...reach })],
    });
    const refused = refusal("Older doesn't say what a sign-in may act on. Update its connector.");
    expect(await server.owner.startSignIn("old")).toEqual(refused);
    expect(await server.owner.pollSignIn("old")).toEqual(refused);
    expect(await server.owner.call("connect", { connector: "older" })).toEqual(refused);
    expect(await server.owner.call("pollConnect", { connector: "older", requestId: "req-1" })).toEqual(refused);
    expect(server.signsIn()).toEqual([]);
  });

  test.each([
    {
      name: "connected, as the connection's id",
      poll: { status: "connected", account: "alex-gh", connectionId: "g2" },
      result: {
        status: "completed",
        step: { kind: "done", connectionId: "gitHostGithub:g2" },
      },
    },
    {
      name: "connected, with no connection named",
      poll: { status: "connected", account: "alex-gh" },
      result: UNAVAILABLE,
    },
    {
      name: "expired",
      poll: { status: "expired" },
      result: refusal("This connector sign-in expired. Start it again."),
    },
    {
      name: "denied, with why",
      poll: { status: "denied", reason: "The sign-in was declined on GitHub." },
      result: refusal("The sign-in was declined on GitHub."),
    },
    {
      name: "refused, with why",
      poll: { status: "refused", reason: "additional accounts are unavailable" },
      result: refusal("additional accounts are unavailable"),
    },
  ])("answers a sign-in that ended $name", async ({ poll, result }) => {
    expect(await start({ ...SERVER, poll }).owner.pollSignIn("gitHostGithub")).toEqual(result);
  });

  test("answers expired when the waiting code is another request's", async () => {
    expect(await start({ ...SERVER, present: { ...started, requestId: "req-other" } }).owner.pollSignIn("gitHostGithub")).toEqual(
      refusal("This connector sign-in expired. Start it again."),
    );
  });

  test("reconciles the connector before sign-in starts and after it connects, and not otherwise", async () => {
    const settled: Array<{ readonly mount: string; readonly activate: boolean }> = [];
    const unused = () => Promise.reject(new Error("nothing here asks for this"));
    const settings: Settings = {
      ...CONNECTOR_DEFAULTS,
      maybeRepositoryAccounts: Option.some({
        supportsMultipleAccounts: () => false,
        knownRepositories: () => Promise.resolve([]),
        list: () => Promise.resolve([]),
        findAccount: unused,
        observeJob: unused,
        movePins: unused,
        reconcileSignIn: (_ctx, mount, activate) => {
          settled.push({ mount, activate });
          return Promise.resolve(NULL);
        },
      }),
    };
    const pending = start({ ...SERVER, settings });
    await pending.owner.startSignIn("gitHostGithub");
    expect(settled).toEqual([{ mount: "gitHostGithub", activate: true }]);
    await pending.owner.pollSignIn("gitHostGithub");
    expect(settled).toHaveLength(1);
    await start({ ...SERVER, settings, poll: { status: "connected", account: "alex-gh", connectionId: "g2" } }).owner.pollSignIn("gitHostGithub");
    expect(settled.slice(1)).toEqual([{ mount: "gitHostGithub", activate: false }]);
  });

  test("refuses a connector that signs in by a redirect back, one with no sign-in, and one not installed, before any is asked", async () => {
    const server = start(SERVER);
    const redirect = refusal("This connector signs in through a redirect back to Jive, which organization servers don't take yet.");
    expect(await server.owner.startSignIn("computeDigitalOcean", { inputs: { region: "nyc2" } })).toEqual(redirect);
    expect(await server.owner.pollSignIn("computeDigitalOcean")).toEqual(redirect);
    expect(await server.owner.startSignIn("taskBoardJira")).toEqual(UNAVAILABLE);
    expect(await server.owner.startSignIn("gitLab")).toEqual(UNAVAILABLE);
    expect(server.signsIn()).toEqual([]);
  });

  test("dispatches startSignIn and pollSignIn across multi-option connectors and keeps legacy method: default compatible", async () => {
    const legacy = start(SERVER);
    expect(await legacy.owner.startSignIn("gitHostGithub", { method: "default", inputs: {} })).toEqual(waiting);
    expect(legacy.signsIn()).toEqual([{ mount: "gitHostGithub", name: "start", args: { owner: "account-7", organization: ORGANIZATION } }]);
    expect(await legacy.owner.startSignIn("gitHostGithub", { method: "wrong", inputs: {} })).toEqual(
      refusal('GitHub has no connection option "wrong"; valid options: default.'),
    );

    const multiGithub: InstalledConnector = {
      ...GITHUB,
      identity: {
        ...GITHUB.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "personal-account", label: "Personal account", description: "Personal OAuth", declaration: device },
            { id: "jive-app", label: "Jive GitHub App", description: "GitHub App install", declaration: zone },
            { id: "oauth-web", label: "Web OAuth", description: "Redirect OAuth", declaration: region },
          ],
        },
      },
    };
    const multi = start({ ...SERVER, installed: [multiGithub], poll: { status: "connected", account: "alex-gh", connectionId: "g2" } });
    expect(await multi.owner.startSignIn("gitHostGithub", { inputs: {} })).toEqual(
      refusal("GitHub requires a connection option (method); valid options: personal-account, jive-app, oauth-web."),
    );
    expect(await multi.owner.startSignIn("gitHostGithub", { method: "unknown", inputs: {} })).toEqual(
      refusal('GitHub has no connection option "unknown"; valid options: personal-account, jive-app, oauth-web.'),
    );
    expect(await multi.owner.startSignIn("gitHostGithub", { method: "jive-app", inputs: {} })).toEqual(INVALID_INPUTS);
    expect(await multi.owner.startSignIn("gitHostGithub", { method: "oauth-web", inputs: { region: "nyc2" } })).toEqual(
      refusal("This connector signs in through a redirect back to Jive, which organization servers don't take yet."),
    );
    expect(multi.signsIn()).toEqual([]);

    expect(await multi.owner.startSignIn("gitHostGithub", { method: "jive-app", inputs: { account: "acme" } })).toEqual(waiting);
    expect(multi.signsIn()).toEqual([
      { mount: "gitHostGithub", name: "start", args: { owner: "account-7", organization: ORGANIZATION, inputs: { account: "acme" }, method: "jive-app" } },
    ]);

    expect(await multi.owner.pollSignIn("gitHostGithub")).toEqual({
      status: "completed",
      step: { kind: "done", connectionId: "gitHostGithub:g2" },
    });
    expect(await multi.owner.pollSignIn("gitHostGithub", { method: "jive-app" })).toEqual({
      status: "completed",
      step: { kind: "done", connectionId: "gitHostGithub:g2" },
    });
    expect(await multi.owner.pollSignIn("gitHostGithub", { method: "oauth-web" })).toEqual(
      refusal("This connector signs in through a redirect back to Jive, which organization servers don't take yet."),
    );
    expect(await multi.owner.pollSignIn("gitHostGithub", { method: "unknown" })).toEqual(
      refusal('GitHub has no connection option "unknown"; valid options: personal-account, jive-app, oauth-web.'),
    );
  });

  test.each([
    { name: "a member", maybeIdentity: Option.some<object>(member) },
    { name: "an owner of another organization", maybeIdentity: Option.some<object>({ ...owner, organization: "other" }) },
    { name: "a job of the CI gate", maybeIdentity: Option.some<object>(job) },
    { name: "no token", maybeIdentity: Option.none<object>() },
  ])("is refused to $name, and no connector is asked", async ({ maybeIdentity }) => {
    const server = start({ ...SERVER, installed: [...WITH_GITHUB, GITHUB] });
    expect(await server.as(maybeIdentity).startSignIn("gitHostGithub")).toMatchObject({ status: "refused" });
    expect(await server.as(maybeIdentity).pollSignIn("gitHostGithub")).toMatchObject({ status: "refused" });
    expect(server.signsIn()).toEqual([]);
  });

  test("all three are public, for the app's token", () => {
    const { functions } = start(SERVER);
    for (const one of [functions.groups, functions.startSignIn, functions.pollSignIn]) expect(one).toHaveProperty("isPublic", true);
  });
});
