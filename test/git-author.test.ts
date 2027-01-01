import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resourceTables } from "@jive-sh/workflow-platform";
import type { ConvexHttpClient } from "convex/browser";
import { actionGeneric, componentsGeneric, defineSchema, getFunctionName, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import * as gitAuthorServer from "../app/connectors/git-author";
import * as gitAuthorClient from "../app/connectors/git-author-client";
import * as appIndex from "../app/index";
import {
  ADMIN_TEAM,
  CONNECTORS_RESOLVE_GIT_AUTHOR_ACTION,
  CONNECTORS_RESOLVE_GIT_AUTHOR_CLIENT_DEFAULTS,
  CONNECTOR_DEFAULTS,
  CONNECTOR_SPEC_DEFAULTS,
  DEFAULT_CONNECTORS_MODULE,
  GIT_AUTHOR_MISSING_BY_CODE,
  ORGANIZATION_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  ResolveGitAuthorArgsSchema,
  ResolveGitAuthorResultSchema,
  SESSION_SYNC_SECRET_VARIABLE,
  TEAM_DEFAULTS,
  connector,
  connectorCliTables,
  connectorFunctions,
  connectorsResolveGitAuthor,
  connectorsResolveGitAuthorReference,
  createConnectorsResolveGitAuthorClient,
  createOrganization,
  defineTeam,
  deriveOrgSessionToken,
  encodeResolveGitAuthorArgs,
  invokeResolveGitAuthor,
  keyFunctions,
  keyTables,
  mintCiSessionToken,
  orgPermissions,
  organizationAuthz,
  resolveGitAuthorArgsFields,
  resolveGitAuthorArgsValidator,
  resolveGitAuthorResultValidator,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  teamAuth,
  teamFunctions,
  teamTables,
  type ConnectorsResolveGitAuthorClient,
  type ConnectorsResolveGitAuthorReference,
  type ConnectorsResolveGitAuthorRunner,
  type GitAuthorField,
  type GitAuthorUnavailableCode,
  type OrganizationResource,
  type ResolveGitAuthorArgs,
} from "../app/index";
import { getWorkerSessionToken } from "../app/session-sync/crypto";
import * as rootIndex from "../src/index";
import { GITHUB_OWNER_ID } from "./callers";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";
const OTHER_ORGANIZATION = "other-org";
const TEST_SESSION_SYNC_SECRET = "test-git-author-session-sync-secret";

const encodeNullExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
const makeConnectionKey = (version = 1): string => `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

const githubPrimary = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity });
const githubSecondary = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "githubSecondary", identity: githubIdentity });
const git = resourceProvider(gitHost);

const authorIdentityOperation = {
  name: "authorIdentity",
  requires: "read",
  idArguments: [],
  args: {},
  returns: {},
};

const organizationSchema = (includeAuthorIdentity: boolean) => [
  {
    provider: "git-host",
    resourceTypes: [
      {
        name: "organization",
        module: "organizations",
        label: "Organizations",
        description: "Git host organizations",
        permissions: ["read", "administer", "write-source"],
        requires: { create: "administer", get: "read", list: "read", update: "administer", remove: "administer" },
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: includeAuthorIdentity ? [authorIdentityOperation] : [],
      },
    ],
  },
];

interface RecordedConnectorCall {
  readonly mount: string;
  readonly fn: string;
  readonly args: Readonly<Record<string, unknown>>;
}

interface MockAccountIdentity {
  readonly id: string;
  readonly name: string;
}

interface MockEnabledResource {
  readonly provider: string;
  readonly resourceType: string;
}

interface MockGitHostAccount {
  readonly connection: string;
  readonly account: MockAccountIdentity;
  readonly maybeResources: Option.Option<ReadonlyArray<MockEnabledResource>>;
  readonly maybeReach: Option.Option<ReadonlyArray<string>>;
}

interface MockMountConfig {
  readonly accounts: ReadonlyArray<MockGitHostAccount>;
  readonly maybeSchema: Option.Option<ReadonlyArray<unknown>>;
  readonly providesOrganization: boolean;
  readonly exportAuthorIdentity: boolean;
  readonly onAuthorIdentity: (args: Readonly<Record<string, unknown>>) => unknown;
}

interface MockAlias {
  readonly mount: string;
  readonly alias: string;
  readonly connection: string;
}

interface TestOrgOptions {
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly withTeams: boolean;
  readonly githubMount: MockMountConfig;
  readonly maybeSecondaryMount: Option.Option<MockMountConfig>;
  readonly aliases: ReadonlyArray<MockAlias>;
}

interface ReceivedActionCall {
  readonly name: string;
  readonly args: ResolveGitAuthorArgs;
}

interface UnavailableTestCase {
  readonly label: string;
  readonly connectorAnswer: unknown;
  readonly expectedCode: GitAuthorUnavailableCode;
  readonly expectedMissing: ReadonlyArray<GitAuthorField>;
}

interface UnauthorizedTokenCase {
  readonly label: string;
  readonly token: string;
}

type SessionTokenArg = { readonly sessionToken: string };

const DEFAULT_MOCK_MOUNT: MockMountConfig = {
  accounts: [],
  maybeSchema: Option.some(organizationSchema(true)),
  providesOrganization: true,
  exportAuthorIdentity: true,
  onAuthorIdentity: () => ({ status: "found", name: "Alice Dev", email: "alice@example.com" }),
};

const wireAccount = (account: MockGitHostAccount) => ({
  connection: account.connection,
  account: account.account,
  ...encodeNullExpiry({ expiresAt: Option.none() }),
  ...Record.getSomes({ resources: account.maybeResources }),
  ...Record.getSomes({ reach: account.maybeReach }),
});

const makeTestOrganization = async (options: TestOrgOptions) => {
  const calls: Array<RecordedConnectorCall> = [];
  const installed = Option.isSome(options.maybeSecondaryMount) ? [githubPrimary, githubSecondary] : [githubPrimary];

  const adminTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: ADMIN_TEAM,
    permissions: [orgPermissions.all],
  });
  const developersTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "developers",
    permissions: [orgPermissions.connectors.read],
  });
  const viewersTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "viewers",
    permissions: [orgPermissions.workflows.read],
  });

  const orgDef = createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: ORGANIZATION,
    connectors: installed,
    resources: options.declaredResources,
    teams: options.withTeams ? [adminTeam, developersTeam, viewersTeam] : [],
  });

  const baseConnectorInput = {
    ...CONNECTOR_DEFAULTS,
    ...(options.withTeams ? organizationAuthz(orgDef.authzPolicy) : {}),
    organization: ORGANIZATION,
    installed,
    declaredResources: options.declaredResources,
    components: componentsGeneric(),
  };

  const connectorsApi = connectorFunctions(baseConnectorInput);
  const customConnectorsApi = connectorFunctions({ ...baseConnectorInput, module: "customConnectors" });
  const keysApi = options.withTeams ? keyFunctions({ organization: ORGANIZATION }, teamAuth(orgDef.policy)) : keyFunctions({ organization: ORGANIZATION });

  const schema = defineSchema({
    ...sessionSyncTables,
    ...teamTables,
    ...connectorCliTables,
    ...resourceTables,
    ...keyTables,
  });

  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () => teamFunctions({ organization: orgDef }),
    "./convex/keys.ts": async () => keysApi,
    "./convex/connectors.ts": async () => connectorsApi,
    "./convex/customConnectors.ts": async () => customConnectorsApi,
  });

  const mountStates = new Map<string, MockMountConfig>();
  const registerMockGitHost = (mount: string, initial: MockMountConfig) => {
    mountStates.set(mount, initial);
    const current = (): MockMountConfig => Option.getOrElse(Option.fromUndefinedOr(mountStates.get(mount)), () => initial);
    const componentModules: Record<string, () => Promise<unknown>> = {
      [`./${mount}/_generated/api.ts`]: async () => ({}),
      [`./${mount}/connection.ts`]: async () => ({
        types: queryGeneric({
          args: {},
          handler: () =>
            current().providesOrganization
              ? [{ provider: "git-host", type: "organization", permissions: ["read", "administer", "write-source"] }]
              : [{ provider: "git-host", type: "repository", permissions: ["read", "write-source"] }],
        }),
        ...Option.match(initial.maybeSchema, {
          onNone: () => ({}),
          onSome: () => ({
            schema: queryGeneric({
              args: {},
              handler: () => Option.getOrElse(current().maybeSchema, () => []),
            }),
          }),
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, { organization }) => (organization === ORGANIZATION ? current().accounts.map(wireAccount) : []),
        }),
        issue: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "connection.issue", args });
          return { status: "refused", reason: "must never be called" };
        }),
      }),
      [`./${mount}/organizations.ts`]: async () => ({
        ...(initial.exportAuthorIdentity
          ? {
              authorIdentity: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
                calls.push({ mount, fn: "organizations.authorIdentity", args });
                return current().onAuthorIdentity(args);
              }),
            }
          : {}),
        sourceToken: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "organizations.sourceToken", args });
          return { status: "issued", token: "ghs_forbidden" };
        }),
        revokeToken: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "organizations.revokeToken", args });
          return { status: "revoked" };
        }),
      }),
    };
    app.registerComponent(mount, defineSchema({}), componentModules);
  };

  registerMockGitHost("github", options.githubMount);
  if (Option.isSome(options.maybeSecondaryMount)) {
    registerMockGitHost("githubSecondary", options.maybeSecondaryMount.value);
  }

  if (options.aliases.length > 0) {
    await app.run(async ({ db }) => {
      for (const entry of options.aliases) {
        await db.insert("connectorConnectionAliases", {
          organization: ORGANIZATION,
          connector: "github",
          mount: entry.mount,
          alias: entry.alias,
          connectionId: `${entry.mount}:${entry.connection}`,
          createdAt: 0,
        });
      }
    });
  }

  const setMountAccounts = (mount: string, accounts: ReadonlyArray<MockGitHostAccount>) => {
    const existing = Option.getOrThrow(Option.fromUndefinedOr(mountStates.get(mount)));
    mountStates.set(mount, { ...existing, accounts });
  };

  const setAuthorIdentityHandler = (mount: string, onAuthorIdentity: (args: Readonly<Record<string, unknown>>) => unknown) => {
    const existing = Option.getOrThrow(Option.fromUndefinedOr(mountStates.get(mount)));
    mountStates.set(mount, { ...existing, onAuthorIdentity });
  };

  return { app, calls, setMountAccounts, setAuthorIdentityHandler };
};

beforeEach(() => {
  process.env[SESSION_SYNC_SECRET_VARIABLE] = TEST_SESSION_SYNC_SECRET;
  process.env["CONNECTION_KEY"] = makeConnectionKey();
});

afterEach(() => {
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
  delete process.env["CONNECTION_KEY"];
});

describe("typed connectors:resolveGitAuthor client contract and codecs", () => {
  test("exports identical validators, schemas, references, and helpers from root, client, server, and app entries", () => {
    expect(DEFAULT_CONNECTORS_MODULE).toBe("connectors");
    expect(CONNECTORS_RESOLVE_GIT_AUTHOR_ACTION).toBe("connectors:resolveGitAuthor");
    expect(getFunctionName(connectorsResolveGitAuthor)).toBe(CONNECTORS_RESOLVE_GIT_AUTHOR_ACTION);
    expect(getFunctionName(connectorsResolveGitAuthorReference())).toBe("connectors:resolveGitAuthor");
    expect(getFunctionName(connectorsResolveGitAuthorReference("customConnectors"))).toBe("customConnectors:resolveGitAuthor");
    expect(CONNECTORS_RESOLVE_GIT_AUTHOR_CLIENT_DEFAULTS).toEqual({ module: "connectors" });

    expect(rootIndex.connectorsResolveGitAuthor).toBe(gitAuthorClient.connectorsResolveGitAuthor);
    expect(appIndex.connectorsResolveGitAuthor).toBe(gitAuthorClient.connectorsResolveGitAuthor);
    expect(rootIndex.connectorsResolveGitAuthorReference).toBe(gitAuthorClient.connectorsResolveGitAuthorReference);
    expect(appIndex.connectorsResolveGitAuthorReference).toBe(gitAuthorClient.connectorsResolveGitAuthorReference);
    expect(resolveGitAuthorArgsValidator).toBe(gitAuthorServer.resolveGitAuthorArgsValidator);
    expect(resolveGitAuthorResultValidator).toBe(gitAuthorServer.resolveGitAuthorResultValidator);
    expect(rootIndex.resolveGitAuthorArgsValidator).toBe(gitAuthorServer.resolveGitAuthorArgsValidator);
    expect(rootIndex.resolveGitAuthorResultValidator).toBe(gitAuthorServer.resolveGitAuthorResultValidator);
    expect(rootIndex.ResolveGitAuthorArgsSchema).toBe(gitAuthorClient.ResolveGitAuthorArgsSchema);
    expect(appIndex.ResolveGitAuthorArgsSchema).toBe(gitAuthorClient.ResolveGitAuthorArgsSchema);
    expect(rootIndex.ResolveGitAuthorResultSchema).toBe(gitAuthorClient.ResolveGitAuthorResultSchema);
    expect(appIndex.ResolveGitAuthorResultSchema).toBe(gitAuthorClient.ResolveGitAuthorResultSchema);
    expect(rootIndex.createConnectorsResolveGitAuthorClient).toBe(gitAuthorClient.createConnectorsResolveGitAuthorClient);
    expect(rootIndex.invokeResolveGitAuthor).toBe(gitAuthorClient.invokeResolveGitAuthor);

    expect(Object.keys(resolveGitAuthorArgsValidator.fields).sort()).toEqual(Object.keys(ResolveGitAuthorArgsSchema.fields).sort());
    expect(Object.keys(resolveGitAuthorArgsFields).sort()).toEqual(Object.keys(resolveGitAuthorArgsValidator.fields).sort());
  });

  test("decodes every ResolveGitAuthorResultSchema variant and rejects invalid unavailable codes", () => {
    const encodedArgs = encodeResolveGitAuthorArgs({ owner: "jive-sh", connection: "github:gh-1", sessionToken: "jive_org_tok" });
    expect(encodedArgs).toEqual({ owner: "jive-sh", connection: "github:gh-1", sessionToken: "jive_org_tok" });

    const resolved = Schema.decodeUnknownSync(ResolveGitAuthorResultSchema)({
      status: "resolved",
      author: { name: "Alice Dev", email: "alice@example.com" },
      connectionId: "github:gh-1",
      mount: "github",
    });
    expect(resolved).toEqual({
      status: "resolved",
      author: { name: "Alice Dev", email: "alice@example.com" },
      connectionId: "github:gh-1",
      mount: "github",
    });

    const codes: ReadonlyArray<GitAuthorUnavailableCode> = [
      "missing_name",
      "missing_email",
      "missing_author",
      "unverified_email",
      "unsupported_connector",
      "provider_unavailable",
    ];
    for (const code of codes) {
      const missing = [...GIT_AUTHOR_MISSING_BY_CODE[code]];
      const decoded = Schema.decodeUnknownSync(ResolveGitAuthorResultSchema)({
        status: "unavailable",
        code,
        missing,
        reason: `Reason for ${code}`,
      });
      expect(decoded).toEqual({ status: "unavailable", code, missing, reason: `Reason for ${code}` });
    }

    expect(Schema.decodeUnknownSync(ResolveGitAuthorResultSchema)({ status: "refused", reason: "Not allowed." })).toEqual({
      status: "refused",
      reason: "Not allowed.",
    });

    const maybeInvalidCode = Schema.decodeUnknownOption(ResolveGitAuthorResultSchema)({
      status: "unavailable",
      code: "not_a_real_code",
      missing: [],
      reason: "bad",
    });
    expect(Option.isNone(maybeInvalidCode)).toBe(true);
  });

  test("runner helper accepts ConvexHttpClient and dispatches default and custom module references", async () => {
    const _acceptsConvexHttpClient: (httpClient: ConvexHttpClient) => ConnectorsResolveGitAuthorClient = (httpClient) =>
      createConnectorsResolveGitAuthorClient(httpClient);
    expect(typeof _acceptsConvexHttpClient).toBe("function");

    const received: Array<ReceivedActionCall> = [];
    const runner: ConnectorsResolveGitAuthorRunner = {
      action: async (reference: ConnectorsResolveGitAuthorReference, args: ResolveGitAuthorArgs) => {
        received.push({ name: getFunctionName(reference), args });
        return {
          status: "resolved",
          author: { name: "Alice Dev", email: "alice@example.com" },
          connectionId: "github:gh-1",
          mount: "github",
        };
      },
    };

    const viaDefault = await invokeResolveGitAuthor(runner, { owner: "jive-sh", connection: "github:gh-1", sessionToken: "jive_org_tok" });
    expect(viaDefault.status).toBe("resolved");

    const customClient = createConnectorsResolveGitAuthorClient(runner, { module: "customConnectors" });
    expect(getFunctionName(customClient.reference)).toBe("customConnectors:resolveGitAuthor");
    const viaCustom = await customClient.resolveGitAuthor({ owner: "jive-sh", connection: "github.work", sessionToken: "jive_org_tok" });
    expect(viaCustom.status).toBe("resolved");

    expect(received).toEqual([
      { name: "connectors:resolveGitAuthor", args: { owner: "jive-sh", connection: "github:gh-1", sessionToken: "jive_org_tok" } },
      { name: "customConnectors:resolveGitAuthor", args: { owner: "jive-sh", connection: "github.work", sessionToken: "jive_org_tok" } },
    ]);
  });
});

describe("connectors:resolveGitAuthor in convex-test", () => {
  test("resolves verified author with owner-only org declaration, strips excess fields, and never calls credential endpoints", async () => {
    const jiveShOrg = git.resource("organization", { connector: githubPrimary, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const { app, calls } = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: true,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-unrestricted",
            account: { id: "u-1", name: "alice-gh" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
          {
            connection: "gh-explicit-org",
            account: { id: "u-2", name: "bob-gh" },
            maybeResources: Option.some([{ provider: "git-host", resourceType: "organization" }]),
            maybeReach: Option.some(["*"]),
          },
        ],
        onAuthorIdentity: (args) =>
          args["connection"] === "gh-unrestricted"
            ? {
                status: "found",
                name: "Alice Dev",
                email: "alice@example.com",
                token: "ghs_must_be_stripped",
                secret: "must_never_leak",
              }
            : {
                status: "found",
                name: "Bob Ops",
                email: "bob@example.com",
              },
      },
      maybeSecondaryMount: Option.none(),
      aliases: [{ mount: "github", alias: "work", connection: "gh-explicit-org" }],
    });

    const devToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-dev",
      teams: ["developers"],
    });

    const client = createConnectorsResolveGitAuthorClient(app);

    // Case-insensitive owner lookup by canonical connectionId on unrestricted account; strips unexpected secret fields.
    const rawUnrestricted = await app.action(connectorsResolveGitAuthor, {
      owner: "JIVE-SH",
      connection: "github:gh-unrestricted",
      sessionToken: devToken,
    });
    expect(rawUnrestricted).toEqual({
      status: "resolved",
      author: { name: "Alice Dev", email: "alice@example.com" },
      connectionId: "github:gh-unrestricted",
      mount: "github",
    });
    expect(Object.keys(rawUnrestricted).sort()).toEqual(["author", "connectionId", "mount", "status"]);
    if (rawUnrestricted.status === "resolved") {
      expect(Object.keys(rawUnrestricted.author).sort()).toEqual(["email", "name"]);
    }

    // Lookup by alias (<connector>.<alias>) on connection with git-host.organization explicitly enabled.
    const viaAlias = await client.resolveGitAuthor({
      owner: "jive-sh",
      connection: "github.work",
      sessionToken: devToken,
    });
    expect(viaAlias).toEqual({
      status: "resolved",
      author: { name: "Bob Ops", email: "bob@example.com" },
      connectionId: "github:gh-explicit-org",
      mount: "github",
    });

    // Only organizations.authorIdentity was called — never sourceToken, revokeToken, or connection.issue.
    expect(calls).toEqual([
      { mount: "github", fn: "organizations.authorIdentity", args: { connection: "gh-unrestricted", organization: ORGANIZATION, id: "jive-sh" } },
      { mount: "github", fn: "organizations.authorIdentity", args: { connection: "gh-explicit-org", organization: ORGANIZATION, id: "jive-sh" } },
    ]);
  });

  test("resolves pinned immutableId when declared on git-host.organization", async () => {
    const pinnedOrg = git.resource(
      "organization",
      { connector: githubPrimary, id: "jive-sh" },
      { ...RESOURCE_METADATA_DEFAULTS, maybeImmutableId: Option.some("org-immutable-42") },
    );
    const { app, calls } = await makeTestOrganization({
      declaredResources: [pinnedOrg],
      withTeams: false,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-1",
            account: { id: "u-1", name: "alice" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
        ],
      },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });

    const memberToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
    });

    const answer = await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-1", sessionToken: memberToken });
    expect(answer).toEqual({
      status: "resolved",
      author: { name: "Alice Dev", email: "alice@example.com" },
      connectionId: "github:gh-1",
      mount: "github",
    });
    expect(calls).toEqual([
      { mount: "github", fn: "organizations.authorIdentity", args: { connection: "gh-1", organization: ORGANIZATION, id: "org-immutable-42" } },
    ]);
  });

  test("resolves multiple independent author identities sharing one signing organization without touching SSH signing", async () => {
    const jiveShOrg = git.resource("organization", { connector: githubPrimary, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const { app, calls } = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: true,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-alice",
            account: { id: "u-alice", name: "alice" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
          {
            connection: "gh-bob",
            account: { id: "u-bob", name: "bob" },
            maybeResources: Option.some([{ provider: "git-host", resourceType: "organization" }]),
            maybeReach: Option.some(["jive-sh"]),
          },
        ],
        onAuthorIdentity: (args) =>
          args["connection"] === "gh-alice"
            ? { status: "found", name: "Alice Maintainer", email: "alice@jive.sh" }
            : { status: "found", name: "Bob Contributor", email: "bob@jive.sh" },
      },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });

    const initializeKeys = makeFunctionReference<"action", Record<string, never>, unknown>("keys:initialize");
    const sshPublicKey = makeFunctionReference<"query", SessionTokenArg, unknown>("keys:sshPublicKey");
    await app.action(initializeKeys, {});

    const ownerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });
    const devToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-dev",
      teams: ["developers"],
    });

    const orgSshBefore = await app.query(sshPublicKey, { sessionToken: ownerToken });
    expect(orgSshBefore).toMatchObject({ publicKey: expect.stringMatching(/^ssh-ed25519 /) });

    const aliceAuthor = await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-alice", sessionToken: devToken });
    const bobAuthor = await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-bob", sessionToken: devToken });

    expect(aliceAuthor).toEqual({
      status: "resolved",
      author: { name: "Alice Maintainer", email: "alice@jive.sh" },
      connectionId: "github:gh-alice",
      mount: "github",
    });
    expect(bobAuthor).toEqual({
      status: "resolved",
      author: { name: "Bob Contributor", email: "bob@jive.sh" },
      connectionId: "github:gh-bob",
      mount: "github",
    });

    // The single organization signing key path remains unchanged and independent of author selection.
    const orgSshAfter = await app.query(sshPublicKey, { sessionToken: ownerToken });
    expect(orgSshAfter).toEqual(orgSshBefore);
    expect(calls.every((entry) => entry.fn === "organizations.authorIdentity")).toBe(true);
  });

  test("maps missing, unverified, legacy, blank, control-char, invalid-email, and token-bearing answers to typed codes", async () => {
    const jiveShOrg = git.resource("organization", { connector: githubPrimary, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const { app, setAuthorIdentityHandler } = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: false,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-1",
            account: { id: "u-1", name: "alice" },
            maybeResources: Option.none(),
            maybeReach: Option.none(),
          },
        ],
      },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });

    const token = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
    });

    const cases: ReadonlyArray<UnavailableTestCase> = [
      {
        label: "connector unavailable missing_name",
        connectorAnswer: { status: "unavailable", code: "missing_name", missing: ["name"], reason: "No display name set." },
        expectedCode: "missing_name",
        expectedMissing: ["name"],
      },
      {
        label: "connector unavailable missing_email",
        connectorAnswer: { status: "unavailable", code: "missing_email", missing: ["email"], reason: "No email configured." },
        expectedCode: "missing_email",
        expectedMissing: ["email"],
      },
      {
        label: "connector unavailable missing_author",
        connectorAnswer: { status: "unavailable", code: "missing_author", missing: ["name", "email"], reason: "Missing name and email." },
        expectedCode: "missing_author",
        expectedMissing: ["name", "email"],
      },
      {
        label: "connector unavailable unverified_email",
        connectorAnswer: { status: "unavailable", code: "unverified_email", missing: ["email"], reason: "Primary email is not verified." },
        expectedCode: "unverified_email",
        expectedMissing: ["email"],
      },
      {
        label: "connector unavailable missing code normalizes to provider_unavailable",
        connectorAnswer: { status: "unavailable", reason: "Legacy connector without code." },
        expectedCode: "provider_unavailable",
        expectedMissing: [],
      },
      {
        label: "connector unavailable with mismatched missing normalizes to canonical missing for code",
        connectorAnswer: { status: "unavailable", code: "unverified_email", missing: [], reason: "Unverified." },
        expectedCode: "unverified_email",
        expectedMissing: ["email"],
      },
      {
        label: "found with blank name maps to missing_name",
        connectorAnswer: { status: "found", name: "   ", email: "alice@example.com" },
        expectedCode: "missing_name",
        expectedMissing: ["name"],
      },
      {
        label: "found with blank email maps to missing_email",
        connectorAnswer: { status: "found", name: "Alice Dev", email: "  " },
        expectedCode: "missing_email",
        expectedMissing: ["email"],
      },
      {
        label: "found with blank name and email maps to missing_author",
        connectorAnswer: { status: "found", name: "", email: " " },
        expectedCode: "missing_author",
        expectedMissing: ["name", "email"],
      },
      {
        label: "found with control character in name fails closed",
        connectorAnswer: { status: "found", name: "Alice\nInjected", email: "alice@example.com" },
        expectedCode: "provider_unavailable",
        expectedMissing: [],
      },
      {
        label: "found with invalid email fails closed",
        connectorAnswer: { status: "found", name: "Alice Dev", email: "not-an-email" },
        expectedCode: "provider_unavailable",
        expectedMissing: [],
      },
      {
        label: "found with angle brackets in name fails closed",
        connectorAnswer: { status: "found", name: "Alice <bad>", email: "alice@example.com" },
        expectedCode: "provider_unavailable",
        expectedMissing: [],
      },
      {
        label: "unexpected sourceToken payload fails closed without leaking token",
        connectorAnswer: { status: "issued", token: "ghs_secret_token", expiresAt: 1_900_000_000_000 },
        expectedCode: "provider_unavailable",
        expectedMissing: [],
      },
    ];

    for (const item of cases) {
      setAuthorIdentityHandler("github", () => item.connectorAnswer);
      const result = await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-1", sessionToken: token });
      expect({ label: item.label, result }).toEqual({
        label: item.label,
        result: {
          status: "unavailable",
          code: item.expectedCode,
          missing: [...item.expectedMissing],
          reason: expect.any(String),
        },
      });
      expect(JSON.stringify(result)).not.toContain("ghs_secret_token");
    }
  });

  test("returns unsupported_connector when schema omits authorIdentity, component omits export, or action throws missing-function", async () => {
    const jiveShOrg = git.resource("organization", { connector: githubPrimary, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const singleAccount: ReadonlyArray<MockGitHostAccount> = [
      { connection: "gh-1", account: { id: "u-1", name: "alice" }, maybeResources: Option.none(), maybeReach: Option.none() },
    ];

    // 1. Schema omits authorIdentity operation.
    const schemaOmitted = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: false,
      githubMount: { ...DEFAULT_MOCK_MOUNT, accounts: singleAccount, maybeSchema: Option.some(organizationSchema(false)) },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });
    const token1 = await seedSyncedSession(schemaOmitted.app.run.bind(schemaOmitted.app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
    });
    expect(await invokeResolveGitAuthor(schemaOmitted.app, { owner: "jive-sh", connection: "github:gh-1", sessionToken: token1 })).toEqual({
      status: "unavailable",
      code: "unsupported_connector",
      missing: [],
      reason: expect.stringMatching(/does not support/i),
    });
    expect(schemaOmitted.calls).toEqual([]);

    // 2. Older connector without connection:schema and without organizations:authorIdentity export.
    const exportOmitted = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: false,
      githubMount: { ...DEFAULT_MOCK_MOUNT, accounts: singleAccount, maybeSchema: Option.none(), exportAuthorIdentity: false },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });
    const token2 = await seedSyncedSession(exportOmitted.app.run.bind(exportOmitted.app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
    });
    expect(await invokeResolveGitAuthor(exportOmitted.app, { owner: "jive-sh", connection: "github:gh-1", sessionToken: token2 })).toEqual({
      status: "unavailable",
      code: "unsupported_connector",
      missing: [],
      reason: expect.stringMatching(/does not support/i),
    });

    // 3. Runtime component throws missing-function error (as Convex proxy does for absent export).
    const runtimeMissing = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: false,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: singleAccount,
        maybeSchema: Option.none(),
        onAuthorIdentity: () => {
          throw new Error("Could not find public function for 'organizations:authorIdentity'");
        },
      },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });
    const token3 = await seedSyncedSession(runtimeMissing.app.run.bind(runtimeMissing.app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
    });
    expect(await invokeResolveGitAuthor(runtimeMissing.app, { owner: "jive-sh", connection: "github:gh-1", sessionToken: token3 })).toEqual({
      status: "unavailable",
      code: "unsupported_connector",
      missing: [],
      reason: expect.stringMatching(/does not support/i),
    });
  });

  test("refuses disconnected, changed, wrong-mount, disabled, out-of-reach, and undeclared connections with zero fallback", async () => {
    const jiveShOrg = git.resource("organization", { connector: githubPrimary, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const repoOnly = git.resource("repository", { connector: githubPrimary, id: "other-org/app" }, RESOURCE_METADATA_DEFAULTS);
    const wildcardOrg = git.resource("organization", { connector: githubPrimary, id: "*" }, RESOURCE_METADATA_DEFAULTS);

    const { app, calls, setMountAccounts, setAuthorIdentityHandler } = await makeTestOrganization({
      declaredResources: [jiveShOrg, repoOnly, wildcardOrg],
      withTeams: false,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-active",
            account: { id: "u-1", name: "alice" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
          {
            connection: "gh-backup",
            account: { id: "u-2", name: "bob" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
          {
            connection: "gh-empty-enabled",
            account: { id: "u-3", name: "empty" },
            maybeResources: Option.some([]),
            maybeReach: Option.some(["jive-sh"]),
          },
          {
            connection: "gh-repo-only",
            account: { id: "u-4", name: "repo-only" },
            maybeResources: Option.some([{ provider: "git-host", resourceType: "repository" }]),
            maybeReach: Option.some(["jive-sh"]),
          },
          {
            connection: "gh-wrong-reach",
            account: { id: "u-5", name: "wrong-reach" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["unrelated-org"]),
          },
        ],
      },
      maybeSecondaryMount: Option.some({
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-secondary",
            account: { id: "u-sec", name: "secondary" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
        ],
      }),
      aliases: [],
    });

    const token = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
    });

    // Explicitly empty enabled resources (enabledRestricted: true, enabled: []) -> refused without calling connector.
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-empty-enabled", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/does not enable git-host\.organization/i),
    });

    // Enabled only for git-host.repository -> refused without calling connector.
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-repo-only", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/does not enable git-host\.organization/i),
    });

    // Out-of-reach connection -> refused without calling connector.
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-wrong-reach", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/does not reach/i),
    });

    // Wrong mount (jive-sh is declared on github, not githubSecondary) -> refused without calling connector.
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "githubSecondary:gh-secondary", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/does not match declared Git host organization/i),
    });

    // Undeclared owner (even when a repository under other-org or a wildcard org exists) -> refused without calling connector.
    expect(await invokeResolveGitAuthor(app, { owner: "other-org", connection: "github:gh-active", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/not declared/i),
    });
    expect(await invokeResolveGitAuthor(app, { owner: "*", connection: "github:gh-active", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/valid Git host organization owner/i),
    });
    expect(calls).toEqual([]);

    // Disconnecting gh-active refuses immediately with zero fallback to gh-backup!
    setMountAccounts("github", [
      {
        connection: "gh-backup",
        account: { id: "u-2", name: "bob" },
        maybeResources: Option.none(),
        maybeReach: Option.some(["jive-sh"]),
      },
    ]);
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-active", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/not an active connection/i),
    });
    expect(calls).toEqual([]);

    // Account changed on host (lost org access -> connector answers missing, or revoked -> connector answers refused).
    setAuthorIdentityHandler("github", () => ({ status: "missing" }));
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-backup", sessionToken: token })).toEqual({
      status: "refused",
      reason: expect.stringMatching(/not found/i),
    });

    setAuthorIdentityHandler("github", () => ({ status: "refused", reason: "Credentials were revoked on GitHub." }));
    expect(await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-backup", sessionToken: token })).toEqual({
      status: "refused",
      reason: "Credentials were revoked on GitHub.",
    });
  });

  test("refuses unauthorized members, revoked or expired sessions, other-org tokens, CI tokens, and compute worker tokens", async () => {
    const jiveShOrg = git.resource("organization", { connector: githubPrimary, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS);
    const { app, calls } = await makeTestOrganization({
      declaredResources: [jiveShOrg],
      withTeams: true,
      githubMount: {
        ...DEFAULT_MOCK_MOUNT,
        accounts: [
          {
            connection: "gh-1",
            account: { id: "u-1", name: "alice" },
            maybeResources: Option.none(),
            maybeReach: Option.some(["jive-sh"]),
          },
        ],
      },
      maybeSecondaryMount: Option.none(),
      aliases: [],
    });

    const now = Date.now();
    const viewerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-viewer",
      teams: ["viewers"],
    });
    const teamlessToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-teamless",
      teams: [],
    });
    const expiredToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-expired",
      maybeSessionId: Option.some("sess-expired"),
      teams: ["developers"],
      maybeExpiresAt: Option.some(now - 60_000),
    });
    const revokedToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-revoked",
      maybeSessionId: Option.some("sess-revoked"),
      teams: ["developers"],
    });
    await app.run(async ({ db }) => {
      await db.insert("revokedSyncedSessions", {
        organization: ORGANIZATION,
        sessionId: "sess-revoked",
        revokedAt: now,
      });
    });

    const otherOrgToken = await deriveOrgSessionToken("raw-other-org-session", OTHER_ORGANIZATION);
    const mintedCi = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: {
        repository: { id: "101", owner: "jive-sh", name: "organization" },
        repositoryOwnerId: GITHUB_OWNER_ID,
        workflowRef: "jive-sh/organization/.github/workflows/pipeline.yml@refs/heads/main",
        jobWorkflowRef: "jive-sh/organization/.github/workflows/pipeline.yml@refs/heads/main",
        ref: "refs/heads/main",
        eventName: "push",
        environment: "production",
      },
      oidcIatSeconds: Math.floor(now / 1000),
      oidcExpSeconds: Math.floor(now / 1000) + 300,
      now,
      maybeSecret: Option.some(TEST_SESSION_SYNC_SECRET),
    });
    if (mintedCi.status !== "authenticated") throw new Error(`Expected minted CI session, got ${mintedCi.reason}`);
    const workerToken = await getWorkerSessionToken({
      organization: ORGANIZATION,
      worker: "worker-1",
      workflow: "skillRefinement",
      expiresAt: now + 300_000,
    });

    const unauthorizedTokens: ReadonlyArray<UnauthorizedTokenCase> = [
      { label: "empty token", token: "" },
      { label: "bogus token", token: "not-a-valid-token" },
      { label: "member without connectors:read (viewers team)", token: viewerToken },
      { label: "member with no team", token: teamlessToken },
      { label: "expired member session", token: expiredToken },
      { label: "revoked member session", token: revokedToken },
      { label: "session token derived for another organization", token: otherOrgToken },
      { label: "CI job session token", token: mintedCi.sessionToken },
      { label: "compute worker session token", token: workerToken },
    ];

    for (const item of unauthorizedTokens) {
      const answer = await invokeResolveGitAuthor(app, { owner: "jive-sh", connection: "github:gh-1", sessionToken: item.token });
      expect({ label: item.label, answer }).toEqual({
        label: item.label,
        answer: { status: "refused", reason: expect.any(String) },
      });
    }
    expect(calls).toEqual([]);
  });
});
