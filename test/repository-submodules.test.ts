import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resourceTables } from "@jive-sh/workflow-platform";
import type { ConvexHttpClient } from "convex/browser";
import { actionGeneric, componentsGeneric, defineSchema, getFunctionName, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Result, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import * as repositorySubmodulesClient from "../app/connectors/repository-submodules-client";
import * as appIndex from "../app/index";
import {
  ADMIN_TEAM,
  CONNECTORS_READ_REPOSITORY_SUBMODULES_ACTION,
  CONNECTORS_RESOLVE_REPOSITORY_READ_CONNECTION_QUERY,
  CONNECTOR_DEFAULTS,
  CONNECTOR_SPEC_DEFAULTS,
  DEFAULT_CONNECTORS_MODULE,
  ORGANIZATION_DEFAULTS,
  READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
  REPOSITORY_SUBMODULES_CLIENT_DEFAULTS,
  REQUIRE_2FA_DEFAULTS,
  RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  ReadRepositorySubmodulesArgsSchema,
  ReadRepositorySubmodulesResultSchema,
  ResolveRepositoryReadConnectionArgsSchema,
  ResolveRepositoryReadConnectionResultSchema,
  SESSION_SYNC_SECRET_VARIABLE,
  TEAM_DEFAULTS,
  TWO_FACTOR_FUNCTIONS_DEFAULTS,
  connector,
  connectorCliTables,
  connectorFunctions,
  connectorResourceGrant,
  connectorsReadRepositorySubmodules,
  connectorsReadRepositorySubmodulesReference,
  connectorsResolveRepositoryReadConnection,
  connectorsResolveRepositoryReadConnectionReference,
  createOrganization,
  createRepositorySubmodulesClient,
  decodeReadRepositorySubmodulesResult,
  defineTeam,
  encodeReadRepositorySubmodulesArgs,
  encodeResolveRepositoryReadConnectionArgs,
  hasValidSubmoduleEntries,
  isCanonicalGitHostRepositoryId,
  isSafeSubmodulePath,
  isValidRepositorySubmoduleCommit,
  mintCiSessionToken,
  orgPermissions,
  organizationAuthz,
  readRepositorySubmodules,
  readRepositorySubmodulesArgsFields,
  readRepositorySubmodulesArgsValidator,
  readRepositorySubmodulesResultValidator,
  repositoryAccountFunctions,
  repositoryAccountTables,
  repositorySubmoduleEntryValidator,
  require2FA,
  resolveRepositoryReadConnection,
  resolveRepositoryReadConnectionArgsFields,
  resolveRepositoryReadConnectionArgsValidator,
  resolveRepositoryReadConnectionResultValidator,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  teamAuth,
  teamFunctions,
  teamTables,
  twoFactorAuth,
  twoFactorFunctions,
  twoFactorTables,
  validateSubmoduleEntries,
  type OrganizationResource,
  type ReadRepositorySubmodulesArgs,
  type RepositorySubmodulesClient,
  type RepositorySubmodulesRunner,
  type ResolveRepositoryReadConnectionArgs,
} from "../app/index";
import * as rootIndex from "../src/index";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";
const PARENT_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CHILD_COMMIT = "1111111111111111111111111111111111111111";
const GRANDCHILD_COMMIT = "2222222222222222222222222222222222222222";
const OTHER_COMMIT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const encodeNullExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

const github = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity });
const githubMirror = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "githubMirror",
  identity: { ...githubIdentity, system: "github-mirror", name: "GitHub Mirror" },
});

const git = resourceProvider(gitHost);
const acmeOrg = git.resource("organization", { connector: github, id: "acme" }, { ...RESOURCE_METADATA_DEFAULTS, maybeImmutableId: Option.some("500") });
const parentRepo = git.resource(
  "repository",
  { connector: github, id: "acme/parent" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeImmutableId: Option.some("101") },
);
const childRepo = git.resource("repository", { connector: github, id: "acme/child" }, { ...RESOURCE_METADATA_DEFAULTS, maybeImmutableId: Option.some("202") });
const mirrorRepo = git.resource(
  "repository",
  { connector: githubMirror, id: "acme/mirror-only" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeImmutableId: Option.some("303") },
);

const gitSchema = (includeSubmodules: boolean) => [
  {
    provider: "git-host",
    resourceTypes: [
      {
        name: "organization",
        module: "organizations",
        label: "Organizations",
        description: "Git host organizations",
        permissions: ["read", "administer"],
        requires: { create: "administer", get: "read", list: "read", update: "administer", remove: "administer" },
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: [],
      },
      {
        name: "repository",
        module: "repositories",
        label: "Repositories",
        description: "Git repositories",
        permissions: ["read", "write-source"],
        requires: { create: "write-source", get: "read", list: "read", update: "write-source", remove: "write-source" },
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: includeSubmodules
          ? [
              {
                name: "submodules",
                requires: "read",
                idArguments: [],
                args: { commit: { fieldType: { type: "string" }, optional: true } },
                returns: {},
              },
            ]
          : [],
      },
    ],
  },
];

interface RecordedComponentCall {
  readonly mount: string;
  readonly fn: string;
  readonly args: Readonly<Record<string, unknown>>;
}

interface AccountConfig {
  readonly connection: string;
  readonly name: string;
  readonly maybeResources: Option.Option<ReadonlyArray<{ readonly provider: string; readonly resourceType: string }>>;
}

interface HarnessOptions {
  readonly githubAccounts: ReadonlyArray<AccountConfig>;
  readonly mirrorAccounts: ReadonlyArray<AccountConfig>;
  readonly githubHasSubmodules: boolean;
  readonly mirrorHasSubmodules: boolean;
  readonly includeMirror: boolean;
  readonly requireTwoFactorOnRead: boolean;
  readonly maybeResolveHandler: Option.Option<(mount: string, args: Readonly<Record<string, unknown>>) => unknown>;
  readonly submodulesHandler: (mount: string, args: Readonly<Record<string, unknown>>) => unknown;
  readonly extraDeclaredResources: ReadonlyArray<OrganizationResource>;
}

const HARNESS_DEFAULTS: HarnessOptions = {
  githubAccounts: [{ connection: "gh-1", name: "acme-primary", maybeResources: Option.none() }],
  mirrorAccounts: [],
  githubHasSubmodules: true,
  mirrorHasSubmodules: true,
  includeMirror: false,
  requireTwoFactorOnRead: false,
  maybeResolveHandler: Option.none(),
  submodulesHandler: () => ({ status: "complete", commit: PARENT_COMMIT, submodules: [] }),
  extraDeclaredResources: [],
};

const makeHarness = async (options: HarnessOptions = HARNESS_DEFAULTS) => {
  const calls: Array<RecordedComponentCall> = [];
  let githubAccounts = [...options.githubAccounts];
  let mirrorAccounts = [...options.mirrorAccounts];
  let currentSubmodulesHandler = options.submodulesHandler;
  let maybeCurrentResolveHandler = options.maybeResolveHandler;

  const installed = options.includeMirror ? [github, githubMirror] : [github];
  const declaredResources = [acmeOrg, parentRepo, childRepo, ...(options.includeMirror ? [mirrorRepo] : []), ...options.extraDeclaredResources];

  const adminTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: ADMIN_TEAM,
    permissions: [
      orgPermissions.all,
      connectorResourceGrant({
        connector: github,
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        instance: "*",
        maybeImmutableId: Option.none(),
        permissions: ["read", "write-source"],
      }),
      ...(options.includeMirror
        ? [
            connectorResourceGrant({
              connector: githubMirror,
              provider: "git-host",
              resourceType: "repository",
              module: "repositories",
              instance: "*",
              maybeImmutableId: Option.none(),
              permissions: ["read", "write-source"],
            }),
          ]
        : []),
    ],
  });

  const parentOnlyReaderTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "parent-readers",
    permissions: [orgPermissions.connectors.read, git.permissions.repository.read(parentRepo)],
  });

  const childReaderTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "child-readers",
    permissions: [orgPermissions.connectors.read, git.permissions.repository.read(childRepo)],
  });

  const grantMappedReaderTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "grant-mapped-readers",
    permissions: [
      orgPermissions.connectors.read,
      connectorResourceGrant({
        connector: github,
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        instance: "acme/grant-mapped",
        maybeImmutableId: Option.some("404"),
        permissions: ["read"],
      }),
    ],
  });

  const orgOwnerOnlyTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "org-owner-only",
    permissions: [orgPermissions.connectors.read, git.permissions.organization.read(acmeOrg)],
  });

  const noConnectorReadTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "no-connector-read",
    permissions: [git.permissions.repository.read(parentRepo)],
  });

  const twoFactorRules = options.requireTwoFactorOnRead
    ? require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository.read(parentRepo)],
        maybeDescription: Option.some("Approve submodule read"),
      })
    : [];

  const orgDef = createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: ORGANIZATION,
    connectors: installed,
    resources: declaredResources,
    teams: [adminTeam, parentOnlyReaderTeam, childReaderTeam, grantMappedReaderTeam, orgOwnerOnlyTeam, noConnectorReadTeam],
    twoFactor: twoFactorRules,
  });

  const repoAccounts = repositoryAccountFunctions(
    {
      organization: ORGANIZATION,
      installed,
      components: componentsGeneric(),
      module: "repositoryAccounts",
      additionalAccountMounts: ["github"],
    },
    teamAuth(orgDef.policy),
  );

  const baseConnectorInput = {
    ...CONNECTOR_DEFAULTS,
    ...organizationAuthz(orgDef.authzPolicy),
    ...(options.requireTwoFactorOnRead ? twoFactorAuth(orgDef.twoFactorPolicy) : {}),
    organization: ORGANIZATION,
    installed,
    declaredResources: orgDef.resources,
    maybeRepositoryAccounts: Option.some(repoAccounts),
    components: componentsGeneric(),
  };

  const connectorsApi = connectorFunctions(baseConnectorInput);
  const customConnectorsApi = connectorFunctions({ ...baseConnectorInput, module: "customConnectors" });
  const twoFactorApi = twoFactorFunctions({
    ...TWO_FACTOR_FUNCTIONS_DEFAULTS,
    organization: ORGANIZATION,
    policy: orgDef.twoFactorPolicy,
    teams: teamAuth(orgDef.policy),
    maybeVerifyProof: Option.some(() => true),
  });

  const schema = defineSchema({
    ...sessionSyncTables,
    ...teamTables,
    ...twoFactorTables,
    ...connectorCliTables,
    ...repositoryAccountTables,
    ...resourceTables,
  });

  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () => teamFunctions({ organization: orgDef }),
    "./convex/twoFactor.ts": async () => twoFactorApi,
    "./convex/repositoryAccounts.ts": async () => repoAccounts,
    "./convex/connectors.ts": async () => connectorsApi,
    "./convex/customConnectors.ts": async () => customConnectorsApi,
  });

  const formatAccounts = (accounts: ReadonlyArray<AccountConfig>) =>
    accounts.map(({ connection, name, maybeResources }) => ({
      connection,
      account: { id: `id-${connection}`, name },
      ...encodeNullExpiry({ expiresAt: Option.none() }),
      ...Option.match(maybeResources, {
        onNone: () => ({}),
        onSome: (resources) => ({ resources: [...resources] }),
      }),
    }));

  const registerGitMount = (mount: string, readAccounts: () => ReadonlyArray<AccountConfig>, hasSubmodules: boolean) => {
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: async () => ({}),
      [`./${mount}/connection.ts`]: async () => ({
        types: queryGeneric({
          args: {},
          handler: () => [
            { provider: "git-host", type: "organization", permissions: ["read", "administer"] },
            { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
          ],
        }),
        schema: queryGeneric({ args: {}, handler: () => gitSchema(hasSubmodules) }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, { organization }) => (organization === ORGANIZATION ? formatAccounts(readAccounts()) : []),
        }),
        issue: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "connection.issue", args });
          return { status: "issued", credential: "should-never-be-called" };
        }),
        allow: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "connection.allow", args });
          return { status: "allowed" };
        }),
      }),
      [`./${mount}/repositories.ts`]: async () => ({
        submodules: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "repositories.submodules", args });
          return currentSubmodulesHandler(mount, args);
        }),
        resolve: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "repositories.resolve", args });
          return Option.match(maybeCurrentResolveHandler, {
            onNone: () => ({ status: "resolved", immutableId: String(args["name"]) }),
            onSome: (handler) => handler(mount, args),
          });
        }),
        sourceToken: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "repositories.sourceToken", args });
          return { status: "issued", token: "should-never-be-called" };
        }),
        archiveLink: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, fn: "repositories.archiveLink", args });
          return { status: "issued", url: "https://should-never-be-called.example" };
        }),
      }),
    });
  };

  registerGitMount("github", () => githubAccounts, options.githubHasSubmodules);
  if (options.includeMirror) {
    registerGitMount("githubMirror", () => mirrorAccounts, options.mirrorHasSubmodules);
  }

  await app.run(async ({ db }) => {
    await db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION,
      connector: "github",
      mount: "github",
      alias: "default",
      connectionId: "github:gh-1",
      createdAt: 0,
    });
    await db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION,
      connector: "github",
      mount: "github",
      alias: "secondary",
      connectionId: "github:gh-2",
      createdAt: 0,
    });
    if (options.includeMirror) {
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "github-mirror",
        mount: "githubMirror",
        alias: "mirror",
        connectionId: "githubMirror:gm-1",
        createdAt: 0,
      });
    }
  });

  const seedMember = async (accountId: string, isAdmin: boolean, teams: ReadonlyArray<string>): Promise<string> =>
    await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId,
      isAdmin,
      teams,
      maybeDeviceId: Option.some(`dev-${accountId}`),
      maybeDeviceName: Option.some(`Device ${accountId}`),
    });

  const ownerToken = await seedMember("acct-owner", true, []);
  const parentReaderToken = await seedMember("acct-parent-reader", false, ["parent-readers"]);
  const childReaderToken = await seedMember("acct-child-reader", false, ["child-readers"]);
  const grantMappedToken = await seedMember("acct-grant-mapped", false, ["grant-mapped-readers"]);
  const orgOwnerOnlyToken = await seedMember("acct-org-owner-only", false, ["org-owner-only"]);
  const noConnectorReadToken = await seedMember("acct-no-read", false, ["no-connector-read"]);

  return {
    app,
    calls,
    connectorsApi,
    ownerToken,
    parentReaderToken,
    childReaderToken,
    grantMappedToken,
    orgOwnerOnlyToken,
    noConnectorReadToken,
    setGithubAccounts: (next: ReadonlyArray<AccountConfig>) => {
      githubAccounts = [...next];
    },
    setMirrorAccounts: (next: ReadonlyArray<AccountConfig>) => {
      mirrorAccounts = [...next];
    },
    setSubmodulesHandler: (next: (mount: string, args: Readonly<Record<string, unknown>>) => unknown) => {
      currentSubmodulesHandler = next;
    },
    setResolveHandler: (maybeNext: Option.Option<(mount: string, args: Readonly<Record<string, unknown>>) => unknown>) => {
      maybeCurrentResolveHandler = maybeNext;
    },
  };
};

beforeEach(() => {
  process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-ci-session-secret";
});

afterEach(() => {
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
});

describe("shared repository submodules contract, validators, schemas, and client helpers", () => {
  test("exports identical references, validators, schemas, and helpers from root, app/connectors/repository-submodules-client, and app/index", () => {
    expect(DEFAULT_CONNECTORS_MODULE).toBe("connectors");
    expect(CONNECTORS_RESOLVE_REPOSITORY_READ_CONNECTION_QUERY).toBe("connectors:resolveRepositoryReadConnection");
    expect(CONNECTORS_READ_REPOSITORY_SUBMODULES_ACTION).toBe("connectors:readRepositorySubmodules");
    expect(getFunctionName(connectorsResolveRepositoryReadConnection)).toBe(CONNECTORS_RESOLVE_REPOSITORY_READ_CONNECTION_QUERY);
    expect(getFunctionName(connectorsResolveRepositoryReadConnectionReference("customConnectors"))).toBe("customConnectors:resolveRepositoryReadConnection");
    expect(getFunctionName(connectorsReadRepositorySubmodules)).toBe(CONNECTORS_READ_REPOSITORY_SUBMODULES_ACTION);
    expect(getFunctionName(connectorsReadRepositorySubmodulesReference("customConnectors"))).toBe("customConnectors:readRepositorySubmodules");
    expect(REPOSITORY_SUBMODULES_CLIENT_DEFAULTS).toEqual({ module: "connectors" });

    expect(rootIndex.connectorsResolveRepositoryReadConnection).toBe(repositorySubmodulesClient.connectorsResolveRepositoryReadConnection);
    expect(appIndex.connectorsResolveRepositoryReadConnection).toBe(repositorySubmodulesClient.connectorsResolveRepositoryReadConnection);
    expect(rootIndex.connectorsReadRepositorySubmodules).toBe(repositorySubmodulesClient.connectorsReadRepositorySubmodules);
    expect(appIndex.connectorsReadRepositorySubmodules).toBe(repositorySubmodulesClient.connectorsReadRepositorySubmodules);
    expect(rootIndex.resolveRepositoryReadConnectionArgsValidator).toBe(resolveRepositoryReadConnectionArgsValidator);
    expect(rootIndex.resolveRepositoryReadConnectionResultValidator).toBe(resolveRepositoryReadConnectionResultValidator);
    expect(rootIndex.readRepositorySubmodulesArgsValidator).toBe(readRepositorySubmodulesArgsValidator);
    expect(rootIndex.readRepositorySubmodulesResultValidator).toBe(readRepositorySubmodulesResultValidator);
    expect(rootIndex.repositorySubmoduleEntryValidator).toBe(repositorySubmoduleEntryValidator);
    expect(rootIndex.createRepositorySubmodulesClient).toBe(repositorySubmodulesClient.createRepositorySubmodulesClient);
    expect(appIndex.createRepositorySubmodulesClient).toBe(repositorySubmodulesClient.createRepositorySubmodulesClient);

    expect(Object.keys(resolveRepositoryReadConnectionArgsFields).sort()).toEqual(Object.keys(ResolveRepositoryReadConnectionArgsSchema.fields).sort());
    expect(Object.keys(readRepositorySubmodulesArgsFields).sort()).toEqual(Object.keys(ReadRepositorySubmodulesArgsSchema.fields).sort());
  });

  test("encodes and decodes optional wire keys cleanly and accepts ConvexHttpClient and minimal proxy runners", async () => {
    const acceptConvexHttpClient = (httpClient: ConvexHttpClient): RepositorySubmodulesClient => createRepositorySubmodulesClient(httpClient);
    expect(typeof acceptConvexHttpClient).toBe("function");

    const minimalResolveWire = encodeResolveRepositoryReadConnectionArgs({
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: "jive_org_token",
    });
    expect(minimalResolveWire).toEqual({ repository: "acme/parent", sessionToken: "jive_org_token" });
    expect(Object.keys(minimalResolveWire).sort()).toEqual(["repository", "sessionToken"]);
    expect(Schema.decodeUnknownSync(ResolveRepositoryReadConnectionArgsSchema)(minimalResolveWire)).toEqual({
      repository: "acme/parent",
      repositoryImmutableId: Option.none(),
      sessionToken: "jive_org_token",
    });

    const fullReadWire = encodeReadRepositorySubmodulesArgs({
      repository: "acme/parent",
      connector: "github:gh-1",
      maybeCommit: Option.some(PARENT_COMMIT),
      maybeRepositoryImmutableId: Option.some("101"),
      maybeTwoFactorApprovalId: Option.some("tfa_1"),
      sessionToken: "jive_org_token",
    });
    expect(fullReadWire).toEqual({
      repository: "acme/parent",
      connector: "github:gh-1",
      commit: PARENT_COMMIT,
      repositoryImmutableId: "101",
      twoFactorApprovalId: "tfa_1",
      sessionToken: "jive_org_token",
    });
    expect(Schema.decodeUnknownSync(ReadRepositorySubmodulesArgsSchema)(fullReadWire)).toEqual({
      repository: "acme/parent",
      connector: "github:gh-1",
      commit: Option.some(PARENT_COMMIT),
      repositoryImmutableId: Option.some("101"),
      twoFactorApprovalId: Option.some("tfa_1"),
      sessionToken: "jive_org_token",
    });

    const recorded: Array<{ readonly kind: string; readonly name: string; readonly args: ResolveRepositoryReadConnectionArgs | ReadRepositorySubmodulesArgs }> =
      [];
    const proxy: RepositorySubmodulesRunner = {
      query: async (reference, args) => {
        recorded.push({ kind: "query", name: getFunctionName(reference), args });
        return { status: "active", source: "unique", connectionId: "github:gh-1", ref: "github.default", mount: "github" };
      },
      action: async (reference, args) => {
        recorded.push({ kind: "action", name: getFunctionName(reference), args });
        return {
          status: "complete",
          connection: { ref: "github.default", connector: "github", id: "default", mount: "github", connectionId: "github:gh-1", source: "explicit" },
          commit: PARENT_COMMIT,
          submodules: [{ path: "deps/child", repository: "acme/child", commit: CHILD_COMMIT }],
        };
      },
    };
    const client = createRepositorySubmodulesClient(proxy);
    const resolved = await client.resolveConnection({
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: "jive_org_proxy",
    });
    expect(resolved).toEqual({ status: "active", source: "unique", connectionId: "github:gh-1", ref: "github.default", mount: "github" });
    const read = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      maybeCommit: Option.some(PARENT_COMMIT),
      sessionToken: "jive_org_proxy",
    });
    expect(read.status).toBe("complete");
    expect(recorded.map(({ kind, name }) => `${kind}:${name}`)).toEqual([
      "query:connectors:resolveRepositoryReadConnection",
      "action:connectors:readRepositorySubmodules",
    ]);
  });

  test("validates safe paths, canonical repository IDs, commit SHAs, and strictly rejects excess fields and mismatched commits", () => {
    expect(isValidRepositorySubmoduleCommit(PARENT_COMMIT)).toBe(true);
    expect(isValidRepositorySubmoduleCommit("0".repeat(40))).toBe(false);
    expect(isValidRepositorySubmoduleCommit(PARENT_COMMIT.toUpperCase())).toBe(false);
    expect(isValidRepositorySubmoduleCommit("aaaaaaa")).toBe(false);

    expect(isSafeSubmodulePath("packages/sub")).toBe(true);
    expect(isSafeSubmodulePath("vendor/shared-lib")).toBe(true);
    for (const unsafePath of [
      "",
      ".",
      "..",
      "../escape",
      "/abs",
      "a/./b",
      "a/../b",
      "a\\b",
      "a//b",
      "packages/sub/",
      `a${String.fromCharCode(0)}b`,
      "a\nb",
      `a${String.fromCharCode(0x7f)}b`,
      "C:drive",
      ".git",
      "deps/.git/hooks",
      "deps/.GIT",
      "deps/git~1",
      "deps/con",
      "deps/sub.",
      "deps/sub ",
    ]) {
      expect(isSafeSubmodulePath(unsafePath)).toBe(false);
    }

    expect(isCanonicalGitHostRepositoryId("acme/child")).toBe(true);
    expect(isCanonicalGitHostRepositoryId("Other-Org/My.Lib_1")).toBe(true);
    for (const invalidRepo of [
      "https://github.com/acme/child.git",
      "git@github.com:acme/child.git",
      "acme/child.git",
      "acme",
      "acme/.",
      "acme/..",
      "-acme/child",
      "acme-/child",
      "ac--me/child",
      "acme/a/b",
      "acme/con",
    ]) {
      expect(isCanonicalGitHostRepositoryId(invalidRepo)).toBe(false);
    }

    expect(
      hasValidSubmoduleEntries([
        { path: "packages/sub", repository: "acme/child", commit: CHILD_COMMIT },
        { path: "packages/Sub", repository: "acme/other", commit: GRANDCHILD_COMMIT },
      ]),
    ).toBe(false);
    expect(Result.isFailure(validateSubmoduleEntries([{ path: "../escape", repository: "acme/child", commit: CHILD_COMMIT }]))).toBe(true);

    const connection = {
      ref: "github.default",
      connector: "github",
      id: "default",
      mount: "github",
      connectionId: "github:gh-1",
      source: "explicit" as const,
    };
    expect(() =>
      decodeReadRepositorySubmodulesResult({ status: "complete", connection, commit: PARENT_COMMIT, submodules: [], token: "ghs_secret" }, Option.none()),
    ).toThrow();
    expect(() =>
      decodeReadRepositorySubmodulesResult(
        {
          status: "complete",
          connection,
          commit: PARENT_COMMIT,
          submodules: [{ path: "deps/child", repository: "acme/child", commit: CHILD_COMMIT, archiveUrl: "https://codeload.example" }],
        },
        Option.none(),
      ),
    ).toThrow();
    expect(() =>
      decodeReadRepositorySubmodulesResult({ status: "complete", connection, commit: OTHER_COMMIT, submodules: [] }, Option.some(PARENT_COMMIT)),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(ResolveRepositoryReadConnectionResultSchema, { onExcessProperty: "error" })({
        status: "active",
        source: "unique",
        connectionId: "github:gh-1",
        ref: "github.default",
        mount: "github",
        token: "ghs_secret",
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(ReadRepositorySubmodulesResultSchema, { onExcessProperty: "error" })({ status: "missing", connection, token: "x" }),
    ).toThrow();
  });
});

describe("connectors:resolveRepositoryReadConnection authoritative per-repository selection", () => {
  test("_repositoryReadState is internal-only and unauthorized, CI, and worker callers are refused", async () => {
    const { app, connectorsApi, noConnectorReadToken } = await makeHarness(HARNESS_DEFAULTS);
    expect(connectorsApi._repositoryReadState).toHaveProperty("isInternal", true);
    expect(connectorsApi._repositoryReadState).not.toHaveProperty("isPublic", true);

    const now = Date.now();
    const mintedCi = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: {
        repository: { id: "101", owner: "acme", name: "parent" },
        repositoryOwnerId: "500",
        workflowRef: "acme/parent/.github/workflows/pipeline.yml@refs/heads/main",
        jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
        ref: "refs/heads/main",
        eventName: "push",
        environment: "Production",
      },
      oidcExpSeconds: Math.floor(now / 1000) + 300,
      oidcIatSeconds: Math.floor(now / 1000) - 5,
      now,
      maybeSecret: Option.none(),
    });
    if (mintedCi.status !== "authenticated") throw new Error("Expected CI session token");

    for (const badToken of ["jive_org_invalid", mintedCi.sessionToken, "jive_compute_worker_secret", noConnectorReadToken]) {
      const answer = await resolveRepositoryReadConnection(app, {
        ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
        repository: "acme/parent",
        sessionToken: badToken,
      });
      expect(answer.status).toBe("refused");
    }

    const { ownerToken } = await makeHarness(HARNESS_DEFAULTS);
    const badRepo = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "https://github.com/acme/parent.git",
      sessionToken: ownerToken,
    });
    expect(badRepo.status).toBe("refused");
  });

  test("returns unavailable for a disconnected explicit repository binding even when another live git-host.repository account exists", async () => {
    const { app, ownerToken } = await makeHarness({
      ...HARNESS_DEFAULTS,
      githubAccounts: [{ connection: "gh-2", name: "acme-live-backup", maybeResources: Option.none() }],
    });
    await app.run(async ({ db }) => {
      await db.insert("connectorProviderDefaults", {
        organization: ORGANIZATION,
        provider: "git-host",
        connectionId: "github:gh-2",
        updatedAt: 0,
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "acme/parent",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-1",
        updatedAt: 0,
      });
    });

    const result = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: ownerToken,
    });
    expect(result.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("gh-2");
  });

  test("resolves numeric-only explicit bindings via declaredResources, caller grants, and knownRepositories", async () => {
    const { app, ownerToken, grantMappedToken, setGithubAccounts } = await makeHarness({
      ...HARNESS_DEFAULTS,
      githubAccounts: [
        { connection: "gh-1", name: "acme-primary", maybeResources: Option.none() },
        { connection: "gh-2", name: "acme-secondary", maybeResources: Option.none() },
      ],
    });
    await app.run(async ({ db }) => {
      await db.insert("automationRepositories", { id: "707", name: "acme/known-repo" });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "101",
        provider: "git-host",
        connectionId: "github:gh-2",
        updatedAt: 0,
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "404",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-1",
        updatedAt: 0,
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "707",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-2",
        updatedAt: 0,
      });
    });

    // Resolved via declaredResources ("101")
    expect(
      await resolveRepositoryReadConnection(app, {
        ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
        repository: "acme/parent",
        sessionToken: ownerToken,
      }),
    ).toEqual({
      status: "active",
      source: "binding",
      connectionId: "github:gh-2",
      ref: "github.secondary",
      mount: "github",
    });

    // Resolved via matching caller resourceGrant ("404")
    expect(
      await resolveRepositoryReadConnection(app, {
        ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
        repository: "acme/grant-mapped",
        sessionToken: grantMappedToken,
      }),
    ).toEqual({
      status: "active",
      source: "binding",
      connectionId: "github:gh-1",
      ref: "github.default",
      mount: "github",
    });

    // Resolved via knownRepositories ("707")
    expect(
      await resolveRepositoryReadConnection(app, {
        ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
        repository: "acme/known-repo",
        sessionToken: ownerToken,
      }),
    ).toEqual({
      status: "active",
      source: "binding",
      connectionId: "github:gh-2",
      ref: "github.secondary",
      mount: "github",
    });

    // Disconnect gh-2 while gh-1 stays live: numeric-only binding must return unavailable, never gh-1
    setGithubAccounts([{ connection: "gh-1", name: "acme-primary", maybeResources: Option.none() }]);
    const disconnectedKnown = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/known-repo",
      sessionToken: ownerToken,
    });
    expect(disconnectedKnown.status).toBe("unavailable");
    expect(JSON.stringify(disconnectedKnown)).not.toContain("gh-1");
  });

  test("prevents caller-forged repositoryImmutableId oracle and fails closed on org-known ID conflict", async () => {
    const { app, ownerToken } = await makeHarness({
      ...HARNESS_DEFAULTS,
      githubAccounts: [{ connection: "gh-1", name: "acme-primary", maybeResources: Option.none() }],
    });
    await app.run(async ({ db }) => {
      // Unrelated secret repo bound strictly by numeric ID "999" to a disconnected connection "github:secret-conn"
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "999",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:secret-conn",
        updatedAt: 0,
      });
    });

    const probeExisting = await resolveRepositoryReadConnection(app, {
      repository: "acme/unmapped-repo",
      maybeRepositoryImmutableId: Option.some("999"),
      sessionToken: ownerToken,
    });
    const probeNonexistent = await resolveRepositoryReadConnection(app, {
      repository: "acme/unmapped-repo",
      maybeRepositoryImmutableId: Option.some("888"),
      sessionToken: ownerToken,
    });
    const probeNone = await resolveRepositoryReadConnection(app, {
      repository: "acme/unmapped-repo",
      maybeRepositoryImmutableId: Option.none(),
      sessionToken: ownerToken,
    });

    // All three probes for an unmapped repo must return the exact same ambiguous result with zero disclosure of "999" or "secret-conn".
    expect(probeExisting.status).toBe("ambiguous");
    expect(probeExisting).toEqual(probeNonexistent);
    expect(probeExisting).toEqual(probeNone);
    expect(JSON.stringify(probeExisting)).not.toContain("999");
    expect(JSON.stringify(probeExisting)).not.toContain("secret-conn");

    // Known repo ("acme/parent" has org-known immutableId "101"): matching ID resolves uniquely without being blocked by "999".
    expect(
      await resolveRepositoryReadConnection(app, {
        repository: "acme/parent",
        maybeRepositoryImmutableId: Option.some("101"),
        sessionToken: ownerToken,
      }),
    ).toEqual({
      status: "active",
      source: "unique",
      connectionId: "github:gh-1",
      ref: "github.default",
      mount: "github",
    });

    // Known repo with disagreeing caller-supplied repositoryImmutableId must fail closed as conflict.
    const conflictingCallerId = await resolveRepositoryReadConnection(app, {
      repository: "acme/parent",
      maybeRepositoryImmutableId: Option.some("999"),
      sessionToken: ownerToken,
    });
    expect(conflictingCallerId.status).toBe("conflict");
    expect(JSON.stringify(conflictingCallerId)).not.toContain("secret-conn");
  });

  test("honors exact resource:repository precedence over provider-wide binding and returns conflict on conflicting bindings", async () => {
    const { app, ownerToken } = await makeHarness({
      ...HARNESS_DEFAULTS,
      githubAccounts: [
        { connection: "gh-1", name: "acme-primary", maybeResources: Option.none() },
        { connection: "gh-2", name: "acme-secondary", maybeResources: Option.none() },
      ],
    });
    await app.run(async ({ db }) => {
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "acme/parent",
        provider: "git-host",
        connectionId: "github:gh-1",
        updatedAt: 0,
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "acme/parent",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-2",
        updatedAt: 0,
      });
    });

    // Exact resource:repository overrides provider-wide binding on the same repository.
    expect(
      await resolveRepositoryReadConnection(app, {
        ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
        repository: "acme/parent",
        sessionToken: ownerToken,
      }),
    ).toEqual({
      status: "active",
      source: "binding",
      connectionId: "github:gh-2",
      ref: "github.secondary",
      mount: "github",
    });

    // Adding a conflicting numeric provider-wide binding ("101" -> gh-1) vs named exact ("acme/parent" -> gh-2) produces conflict.
    await app.run(async ({ db }) => {
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "101",
        provider: "git-host",
        connectionId: "github:gh-1",
        updatedAt: 0,
      });
    });
    const crossAxisConflict = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: ownerToken,
    });
    expect(crossAxisConflict.status).toBe("conflict");

    // Duplicate same-tier named bindings with different casing pointing to different connections -> conflict.
    await app.run(async ({ db }) => {
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "Acme/Child",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-1",
        updatedAt: 0,
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "acme/child",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-2",
        updatedAt: 0,
      });
    });
    const duplicateConflict = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/child",
      sessionToken: ownerToken,
    });
    expect(duplicateConflict.status).toBe("conflict");
  });

  test("never falls back to defaults or declared owner, narrows only by declared repository mount, and handles unbound/unavailable", async () => {
    const { app, ownerToken, setGithubAccounts, setMirrorAccounts } = await makeHarness({
      ...HARNESS_DEFAULTS,
      includeMirror: true,
      githubAccounts: [{ connection: "gh-1", name: "acme-primary", maybeResources: Option.none() }],
      mirrorAccounts: [{ connection: "gm-1", name: "acme-mirror", maybeResources: Option.none() }],
    });
    await app.run(async ({ db }) => {
      await db.insert("connectorProviderDefaults", {
        organization: ORGANIZATION,
        provider: "git-host",
        connectionId: "github:gh-1",
        updatedAt: 0,
      });
    });

    // Undeclared repo under declared git-host.organization "acme" must NOT be narrowed by the organization declaration or defaults["git-host"].
    const undeclared = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/undeclared",
      sessionToken: ownerToken,
    });
    expect(undeclared.status).toBe("ambiguous");

    // Declared git-host.repository "acme/mirror-only" narrows to githubMirror -> unique.
    expect(
      await resolveRepositoryReadConnection(app, {
        ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
        repository: "acme/mirror-only",
        sessionToken: ownerToken,
      }),
    ).toEqual({
      status: "active",
      source: "unique",
      connectionId: "githubMirror:gm-1",
      ref: "github-mirror.mirror",
      mount: "githubMirror",
    });

    // Disabling git-host.repository on the only connection leaves zero eligible connections -> unbound.
    setMirrorAccounts([]);
    setGithubAccounts([
      {
        connection: "gh-1",
        name: "acme-primary",
        maybeResources: Option.some([{ provider: "git-host", resourceType: "organization" }]),
      },
    ]);
    const disabledOnly = await resolveRepositoryReadConnection(app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: ownerToken,
    });
    expect(disabledOnly.status).toBe("unbound");

    // Connector whose schema does not advertise repositories.submodules -> unavailable.
    const noSubmodulesHarness = await makeHarness({ ...HARNESS_DEFAULTS, githubHasSubmodules: false });
    const legacyConnector = await resolveRepositoryReadConnection(noSubmodulesHarness.app, {
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: noSubmodulesHarness.ownerToken,
    });
    expect(legacyConnector.status).toBe("unavailable");
  });
});

describe("connectors:readRepositorySubmodules member-authorized read-only metadata reads", () => {
  test("reads unpinned/pinned direct submodules, handles module name differing from path, and enforces per-repo authorization", async () => {
    const { app, calls, parentReaderToken, childReaderToken, setSubmodulesHandler } = await makeHarness(HARNESS_DEFAULTS);
    setSubmodulesHandler((_mount, args) => {
      if (args["id"] === "101") {
        // Parent tree has a submodule whose `.gitmodules` module name ("legacy-module-name") differs from its path ("deps/nested-lib").
        return {
          status: "complete",
          commit: PARENT_COMMIT,
          submodules: [{ path: "deps/nested-lib", repository: "acme/child", commit: CHILD_COMMIT }],
        };
      }
      if (args["id"] === "202") {
        return {
          status: "complete",
          commit: CHILD_COMMIT,
          submodules: [{ path: "third_party/leaf", repository: "Other-Org/Leaf.Lib_1", commit: GRANDCHILD_COMMIT }],
        };
      }
      return { status: "missing" };
    });

    const client = createRepositorySubmodulesClient(app);

    // 1. Parent reader reads parent repo unpinned: resolves default branch once, rewrites id to declared immutableId "101", zero caller/tokens.
    const parentResult = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      sessionToken: parentReaderToken,
    });
    expect(parentResult).toEqual({
      status: "complete",
      connection: { ref: "github.default", connector: "github", id: "default", mount: "github", connectionId: "github:gh-1", source: "explicit" },
      commit: PARENT_COMMIT,
      submodules: [{ path: "deps/nested-lib", repository: "acme/child", commit: CHILD_COMMIT }],
    });
    expect(calls).toEqual([
      {
        mount: "github",
        fn: "repositories.submodules",
        args: { id: "101", connection: "gh-1", organization: ORGANIZATION },
      },
    ]);

    // 2. Parent reader MUST be refused on nested child "acme/child" (same owner, same connection) AND cross-owner "Other-Org/Leaf.Lib_1".
    const deniedChild = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/child",
      connector: "github:gh-1",
      maybeCommit: Option.some(CHILD_COMMIT),
      sessionToken: parentReaderToken,
    });
    expect(deniedChild.status).toBe("refused");

    const deniedCrossOwner = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "Other-Org/Leaf.Lib_1",
      connector: "github:gh-1",
      maybeCommit: Option.some(GRANDCHILD_COMMIT),
      sessionToken: parentReaderToken,
    });
    expect(deniedCrossOwner.status).toBe("refused");
    expect(calls).toHaveLength(1);

    // 3. Separate authorized child reader reads "acme/child" at exact pinned commit.
    const childResult = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/child",
      connector: "github:gh-1",
      maybeCommit: Option.some(CHILD_COMMIT),
      sessionToken: childReaderToken,
    });
    expect(childResult).toEqual({
      status: "complete",
      connection: { ref: "github.default", connector: "github", id: "default", mount: "github", connectionId: "github:gh-1", source: "explicit" },
      commit: CHILD_COMMIT,
      submodules: [{ path: "third_party/leaf", repository: "Other-Org/Leaf.Lib_1", commit: GRANDCHILD_COMMIT }],
    });
    expect(calls).toEqual([
      {
        mount: "github",
        fn: "repositories.submodules",
        args: { id: "101", connection: "gh-1", organization: ORGANIZATION },
      },
      {
        mount: "github",
        fn: "repositories.submodules",
        args: { id: "202", commit: CHILD_COMMIT, connection: "gh-1", organization: ORGANIZATION },
      },
    ]);

    // 4. Verify zero token/archive/issue/allow calls occurred.
    expect(calls.every((call) => call.fn === "repositories.submodules")).toBe(true);
  });

  test("grants zero repository access from a declared git-host.organization owner or git-host.organization read grant", async () => {
    const { app, calls, orgOwnerOnlyToken } = await makeHarness(HARNESS_DEFAULTS);
    const result = await readRepositorySubmodules(app, {
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      sessionToken: orgOwnerOnlyToken,
    });
    expect(result.status).toBe("refused");
    expect(calls).toEqual([]);
  });

  test("rechecks binding, connection set, resource enablement, and team membership at read time (TOCTOU prevention)", async () => {
    const { app, calls, parentReaderToken, setGithubAccounts } = await makeHarness(HARNESS_DEFAULTS);
    const client = createRepositorySubmodulesClient(app);

    // Step 1: Resolve returns active github:gh-1.
    const initial = await client.resolveConnection({
      ...RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS,
      repository: "acme/parent",
      sessionToken: parentReaderToken,
    });
    expect(initial).toEqual({ status: "active", source: "unique", connectionId: "github:gh-1", ref: "github.default", mount: "github" });

    // Case A: A second live GitHub account is connected between resolution and read -> unique becomes ambiguous -> refused!
    setGithubAccounts([
      { connection: "gh-1", name: "acme-primary", maybeResources: Option.none() },
      { connection: "gh-2", name: "acme-secondary", maybeResources: Option.none() },
    ]);
    const afterSecondAccount = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      sessionToken: parentReaderToken,
    });
    expect(afterSecondAccount.status).toBe("refused");
    expect(calls).toEqual([]);

    // Case B: An explicit binding is added pointing to github:gh-2 -> reading through previously chosen github:gh-1 is refused!
    await app.run(async ({ db }) => {
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "acme/parent",
        provider: "git-host",
        resource: "repository",
        connectionId: "github:gh-2",
        updatedAt: 0,
      });
    });
    const afterBindingMoved = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      sessionToken: parentReaderToken,
    });
    expect(afterBindingMoved.status).toBe("refused");
    expect(calls).toEqual([]);

    // Case C: Explicit binding's gh-2 now disables git-host.repository -> reading through github:gh-2 is refused!
    setGithubAccounts([
      { connection: "gh-1", name: "acme-primary", maybeResources: Option.none() },
      {
        connection: "gh-2",
        name: "acme-secondary",
        maybeResources: Option.some([{ provider: "git-host", resourceType: "organization" }]),
      },
    ]);
    const afterResourceDisabled = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-2",
      sessionToken: parentReaderToken,
    });
    expect(afterResourceDisabled.status).toBe("refused");
    expect(calls).toEqual([]);

    // Case D: Re-enable gh-2, then remove member from parent-readers team -> refused!
    setGithubAccounts([
      { connection: "gh-1", name: "acme-primary", maybeResources: Option.none() },
      { connection: "gh-2", name: "acme-secondary", maybeResources: Option.none() },
    ]);
    await app.run(async ({ db }) => {
      const memberships = await db
        .query("organizationTeamMemberships")
        .withIndex("by_organization_account", (q) => q.eq("organization", ORGANIZATION).eq("account", "acct-parent-reader"))
        .take(20);
      for (const row of memberships) await db.delete(row._id);
    });
    const afterTeamRevoked = await client.readSubmodules({
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-2",
      sessionToken: parentReaderToken,
    });
    expect(afterTeamRevoked.status).toBe("refused");
    expect(calls).toEqual([]);
  });

  test("distinguishes empty tree, missing, incomplete, and refusal, and rejects unsafe paths, mismatched commits, and secrets", async () => {
    const { app, parentReaderToken, setSubmodulesHandler } = await makeHarness(HARNESS_DEFAULTS);
    const callParent = (maybeCommit: Option.Option<string> = Option.none()) =>
      readRepositorySubmodules(app, {
        ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
        repository: "acme/parent",
        connector: "github:gh-1",
        maybeCommit,
        sessionToken: parentReaderToken,
      });

    // Empty tree -> complete with []
    setSubmodulesHandler(() => ({ status: "complete", commit: PARENT_COMMIT, submodules: [] }));
    expect(await callParent()).toMatchObject({ status: "complete", commit: PARENT_COMMIT, submodules: [] });

    // Missing repository / commit / unborn branch -> missing
    setSubmodulesHandler(() => ({ status: "missing" }));
    expect(await callParent()).toMatchObject({ status: "missing" });

    // Truncated tree / inconsistent .gitmodules reported by connector -> incomplete with reason
    setSubmodulesHandler(() => ({ status: "incomplete", reason: "git tree listing was truncated by host" }));
    expect(await callParent()).toMatchObject({ status: "incomplete", reason: "git tree listing was truncated by host" });

    // Connector refusal (inaccessible / out of reach) -> refused
    setSubmodulesHandler(() => ({ status: "refused", reason: "repository is outside connector reach" }));
    expect(await callParent()).toMatchObject({ status: "refused", reason: "repository is outside connector reach" });

    // Connector refusal carrying unexpected secret field -> refused with sanitized message, zero secret leakage
    setSubmodulesHandler(() => ({ status: "refused", reason: "denied", token: "ghs_secret_refusal" }));
    const sanitizedRefusal = await callParent();
    expect(sanitizedRefusal.status).toBe("refused");
    expect(JSON.stringify(sanitizedRefusal)).not.toContain("ghs_secret_refusal");

    // Mismatched returned commit (requested PARENT_COMMIT, connector returned OTHER_COMMIT) -> incomplete
    setSubmodulesHandler(() => ({ status: "complete", commit: OTHER_COMMIT, submodules: [] }));
    const mismatched = await callParent(Option.some(PARENT_COMMIT));
    expect(mismatched.status).toBe("incomplete");

    // Unsafe paths, duplicate paths, invalid repository IDs, invalid commit SHAs, and credential-leaking excess fields -> all rejected cleanly
    const malformedPayloads: ReadonlyArray<unknown> = [
      { status: "complete", commit: PARENT_COMMIT, submodules: [{ path: "../escape", repository: "acme/child", commit: CHILD_COMMIT }] },
      { status: "complete", commit: PARENT_COMMIT, submodules: [{ path: "/abs/path", repository: "acme/child", commit: CHILD_COMMIT }] },
      { status: "complete", commit: PARENT_COMMIT, submodules: [{ path: "deps/.git/hooks", repository: "acme/child", commit: CHILD_COMMIT }] },
      { status: "complete", commit: PARENT_COMMIT, submodules: [{ path: "deps\\child", repository: "acme/child", commit: CHILD_COMMIT }] },
      { status: "complete", commit: PARENT_COMMIT, submodules: [{ path: "deps/a\nb", repository: "acme/child", commit: CHILD_COMMIT }] },
      {
        status: "complete",
        commit: PARENT_COMMIT,
        submodules: [
          { path: "deps/Sub", repository: "acme/child", commit: CHILD_COMMIT },
          { path: "deps/sub", repository: "acme/other", commit: GRANDCHILD_COMMIT },
        ],
      },
      {
        status: "complete",
        commit: PARENT_COMMIT,
        submodules: [{ path: "deps/child", repository: "https://github.com/acme/child.git", commit: CHILD_COMMIT }],
      },
      { status: "complete", commit: PARENT_COMMIT, submodules: [{ path: "deps/child", repository: "acme/child", commit: "0".repeat(40) }] },
      { status: "complete", commit: PARENT_COMMIT, submodules: [], token: "ghs_secret_top" },
      {
        status: "complete",
        commit: PARENT_COMMIT,
        submodules: [{ path: "deps/child", repository: "acme/child", commit: CHILD_COMMIT, archiveUrl: "https://codeload.example/secret" }],
      },
      { status: "incomplete", reason: "   " },
      { status: "incomplete", reason: "truncated", signingKey: "ssh-secret" },
      { status: "missing", token: "ghs_secret_missing" },
    ];
    for (const payload of malformedPayloads) {
      setSubmodulesHandler(() => payload);
      const outcome = await callParent();
      expect(outcome.status).toBe("incomplete");
      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain("ghs_secret");
      expect(serialized).not.toContain("codeload.example");
      expect(serialized).not.toContain("ssh-secret");
    }
  });

  test("fails closed when connector repositories:resolve reports not_found or refused, and enforces 2FA when configured", async () => {
    // 1. Dynamic resolve failure on an unpinned repository fails closed before calling repositories:submodules.
    const resolveHarness = await makeHarness({
      ...HARNESS_DEFAULTS,
      maybeResolveHandler: Option.some(() => ({ status: "not_found" })),
    });
    const unpinnedNotFound = await readRepositorySubmodules(resolveHarness.app, {
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/unpinned-repo",
      connector: "github:gh-1",
      sessionToken: resolveHarness.ownerToken,
    });
    expect(unpinnedNotFound.status).toBe("refused");
    expect(resolveHarness.calls.map((c) => c.fn)).toEqual(["repositories.resolve"]);

    // 2. 2FA rule gates readRepositorySubmodules and succeeds after approval.
    const twoFactorHarness = await makeHarness({
      ...HARNESS_DEFAULTS,
      requireTwoFactorOnRead: true,
    });
    const gated = await readRepositorySubmodules(twoFactorHarness.app, {
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      sessionToken: twoFactorHarness.parentReaderToken,
    });
    expect(gated.status).toBe("two_factor_required");
    if (gated.status !== "two_factor_required") throw new Error("Expected two_factor_required outcome");
    expect(twoFactorHarness.calls).toEqual([]);

    await twoFactorHarness.app.action(makeFunctionReference<"action">("twoFactor:approve"), {
      challengeId: gated.challengeId,
      verification: { method: "passkey", proof: "verified-test-proof" },
      sessionToken: twoFactorHarness.parentReaderToken,
    });

    const approved = await readRepositorySubmodules(twoFactorHarness.app, {
      ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
      repository: "acme/parent",
      connector: "github:gh-1",
      maybeTwoFactorApprovalId: Option.some(gated.challengeId),
      sessionToken: twoFactorHarness.parentReaderToken,
    });
    expect(approved).toMatchObject({ status: "complete", commit: PARENT_COMMIT, submodules: [] });
  });

  test("refuses unauthorized, CI, worker, and invalid-argument callers on readRepositorySubmodules", async () => {
    const { app, calls, ownerToken, noConnectorReadToken } = await makeHarness(HARNESS_DEFAULTS);
    const now = Date.now();
    const mintedCi = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: {
        repository: { id: "101", owner: "acme", name: "parent" },
        repositoryOwnerId: "500",
        workflowRef: "acme/parent/.github/workflows/pipeline.yml@refs/heads/main",
        jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
        ref: "refs/heads/main",
        eventName: "push",
        environment: "Production",
      },
      oidcExpSeconds: Math.floor(now / 1000) + 300,
      oidcIatSeconds: Math.floor(now / 1000) - 5,
      now,
      maybeSecret: Option.none(),
    });
    if (mintedCi.status !== "authenticated") throw new Error("Expected CI session token");

    for (const badToken of ["jive_org_invalid", mintedCi.sessionToken, "jive_compute_worker_secret", noConnectorReadToken]) {
      const answer = await readRepositorySubmodules(app, {
        ...READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS,
        repository: "acme/parent",
        connector: "github:gh-1",
        sessionToken: badToken,
      });
      expect(answer.status).toBe("refused");
    }

    // Invalid repository name or connector specifier refused server-side.
    const rawInvalidRepo = await app.action(connectorsReadRepositorySubmodules, {
      repository: "../escape",
      connector: "github:gh-1",
      sessionToken: ownerToken,
    });
    expect(rawInvalidRepo.status).toBe("refused");

    const rawInvalidCommit = await app.action(connectorsReadRepositorySubmodules, {
      repository: "acme/parent",
      connector: "github:gh-1",
      commit: "main",
      sessionToken: ownerToken,
    });
    expect(rawInvalidCommit.status).toBe("refused");

    const rawInvalidConnector = await app.action(connectorsReadRepositorySubmodules, {
      repository: "acme/parent",
      connector: "not a valid connector",
      sessionToken: ownerToken,
    });
    expect(rawInvalidConnector.status).toBe("refused");

    expect(calls).toEqual([]);
  });
});
