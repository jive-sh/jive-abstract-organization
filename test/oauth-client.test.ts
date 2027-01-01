import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { computeLauncherTables, resourceTables } from "@jive-sh/workflow-platform";
import type { ConvexHttpClient } from "convex/browser";
import { actionGeneric, componentsGeneric, defineSchema, getFunctionName, httpRouter, mutationGeneric, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Predicate, Result, Schema } from "effect";
import * as oauthClientServer from "../app/connectors/oauth-client";
import * as oauthClientClient from "../app/connectors/oauth-client-client";
import * as appIndex from "../app/index";
import {
  ADMIN_TEAM,
  CONFIGURE_OAUTH_CLIENT_CALL_DEFAULTS,
  CONNECTORS_CONFIGURE_OAUTH_CLIENT_ACTION,
  CONNECTORS_OAUTH_CLIENT_DEFAULTS,
  CONNECTORS_OAUTH_CLIENT_STATUS_ACTION,
  CONNECTORS_REMOVE_OAUTH_CLIENT_ACTION,
  CONNECTOR_DEFAULTS,
  CONNECTOR_OAUTH_CALLBACK_PATH,
  CONNECTOR_OAUTH_HTTP_DEFAULTS,
  CONNECTOR_SPEC_DEFAULTS,
  CONVEX_SITE_URL_VARIABLE,
  ConfigureOAuthClientArgsSchema,
  ConfigureOAuthClientResultSchema,
  DEFAULT_CONNECTORS_MODULE,
  ISSUE_OAUTH_STATE_DEFAULTS,
  OAUTH_STATE_SECRET_VARIABLE,
  OAuthClientStatusArgsSchema,
  OAuthClientStatusResultSchema,
  ORGANIZATION_DEFAULTS,
  ORGANIZATION_HTTP_URL_VARIABLE,
  ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
  RemoveOAuthClientArgsSchema,
  RemoveOAuthClientResultSchema,
  SESSION_SYNC_SECRET_VARIABLE,
  TEAM_DEFAULTS,
  VERIFY_OAUTH_STATE_DEFAULTS,
  computePkceS256Challenge,
  configureOAuthClientArgsFields,
  configureOAuthClientArgsValidator,
  configureOAuthClientResultValidator,
  connector,
  connectorCliTables,
  connectorFunctions,
  connectorsConfigureOAuthClient,
  connectorsConfigureOAuthClientReference,
  connectorsOAuthClientStatus,
  connectorsOAuthClientStatusReference,
  connectorsRemoveOAuthClient,
  connectorsRemoveOAuthClientReference,
  createConnectorsOAuthClientClient,
  createInMemoryOAuthStateReplayStore,
  createOrganization,
  defineTeam,
  deriveOrgSessionToken,
  encodeConfigureOAuthClientArgs,
  encodeOAuthClientStatusArgs,
  encodeRemoveOAuthClientArgs,
  generatePkceVerifier,
  handleConnectorOAuthCallbackRequest,
  installConnectorOAuthHttp,
  invokeConfigureOAuthClient,
  invokeOAuthClientStatus,
  invokeRemoveOAuthClient,
  isValidPkceVerifier,
  issueOAuthStateToken,
  mintCiSessionToken,
  oauthClientStatusArgsFields,
  oauthClientStatusArgsValidator,
  oauthClientStatusResultValidator,
  orgPermissions,
  organizationAuthz,
  organizationOAuthCallbackUrl,
  removeOAuthClientArgsFields,
  removeOAuthClientArgsValidator,
  removeOAuthClientResultValidator,
  resolveOrganizationOAuthCallbackUrl,
  sessionSyncFunctions,
  sessionSyncTables,
  teamFunctions,
  teamTables,
  verifyAndConsumeOAuthState,
  verifyOAuthStateToken,
  verifyPkceS256Challenge,
  type ConfigureOAuthClientArgs,
  type ConnectorsConfigureOAuthClientReference,
  type ConnectorsOAuthClientClient,
  type ConnectorsOAuthClientRunner,
  type ConnectorsOAuthClientStatusReference,
  type ConnectorsRemoveOAuthClientReference,
  type OAuthCallbackCompletionInput,
  type OAuthCallbackCompletionOutcome,
  type OAuthClientStatusArgs,
  type RemoveOAuthClientArgs,
} from "../app/index";
import { getWorkerSessionToken } from "../app/session-sync/crypto";
import * as rootIndex from "../src/index";
import { GITHUB_OWNER_ID } from "./callers";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";
const OTHER_ORGANIZATION = "other-org";
const TEST_SESSION_SYNC_SECRET = "test-oauth-client-session-sync-secret";
const TEST_OAUTH_STATE_SECRET = "test-oauth-state-hmac-secret-material";
const TEST_ORG_HTTP_ORIGIN = "https://org.acme.example";
const TEST_REDIRECT_URI = `${TEST_ORG_HTTP_ORIGIN}${CONNECTOR_OAUTH_CALLBACK_PATH}`;

const googleIdentity = {
  system: "google",
  name: "Google",
  reach: "account" as const,
  passkeySites: [],
  signIn: { _tag: "NotOffered" as const },
};

const jiraIdentity = {
  system: "jira",
  name: "Jira",
  reach: "account" as const,
  passkeySites: [],
  signIn: { _tag: "NotOffered" as const },
};

const legacyIdentity = {
  system: "legacy",
  name: "Legacy",
  reach: "account" as const,
  passkeySites: [],
  signIn: { _tag: "NotOffered" as const },
};

const googlePrimary = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "google", identity: googleIdentity });
const googleSecondary = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "googleSecondary", identity: googleIdentity });
const jiraMount = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "jira", identity: jiraIdentity });
const legacyMount = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "legacy", identity: legacyIdentity });

interface RecordedOAuthCall {
  readonly mount: string;
  readonly fn: "configureOAuthClient" | "oauthClientStatus" | "removeOAuthClient";
  readonly args: Readonly<Record<string, unknown>>;
}

interface StoredMockClient {
  readonly clientId: string;
  readonly hasClientSecret: boolean;
  readonly updatedAt: number;
}

interface MockMountBehavior {
  readonly exportOAuthFunctions: boolean;
  readonly statusAsAction: boolean;
  readonly removeAsMutation: boolean;
  readonly maybeConfigureOverride: Option.Option<(args: Readonly<Record<string, unknown>>) => unknown>;
  readonly maybeStatusOverride: Option.Option<(args: Readonly<Record<string, unknown>>) => unknown>;
  readonly maybeRemoveOverride: Option.Option<(args: Readonly<Record<string, unknown>>) => unknown>;
}

const DEFAULT_MOUNT_BEHAVIOR: MockMountBehavior = {
  exportOAuthFunctions: true,
  statusAsAction: false,
  removeAsMutation: false,
  maybeConfigureOverride: Option.none(),
  maybeStatusOverride: Option.none(),
  maybeRemoveOverride: Option.none(),
};

interface TestOrgOptions {
  readonly withTeams: boolean;
  readonly includeSecondGoogle: boolean;
  readonly maybeOrganizationHttpUrl: Option.Option<string>;
  readonly googleBehavior: MockMountBehavior;
  readonly jiraBehavior: MockMountBehavior;
  readonly legacyBehavior: MockMountBehavior;
}

const DEFAULT_TEST_ORG_OPTIONS: TestOrgOptions = {
  withTeams: true,
  includeSecondGoogle: false,
  maybeOrganizationHttpUrl: Option.some(TEST_ORG_HTTP_ORIGIN),
  googleBehavior: DEFAULT_MOUNT_BEHAVIOR,
  jiraBehavior: DEFAULT_MOUNT_BEHAVIOR,
  legacyBehavior: { ...DEFAULT_MOUNT_BEHAVIOR, exportOAuthFunctions: false },
};

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (Predicate.isObject(value) && !Array.isArray(value) ? { ...value } : {});

const makeTestOrganization = async (options: TestOrgOptions = DEFAULT_TEST_ORG_OPTIONS) => {
  const calls: Array<RecordedOAuthCall> = [];
  const storedByMount = new Map<string, Map<string, StoredMockClient>>();
  const installed = options.includeSecondGoogle ? [googlePrimary, googleSecondary, jiraMount, legacyMount] : [googlePrimary, jiraMount, legacyMount];

  const adminTeam = defineTeam({ ...TEAM_DEFAULTS, name: ADMIN_TEAM, permissions: [orgPermissions.all] });
  const managersTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "connector-managers",
    permissions: [orgPermissions.connectors.read, orgPermissions.connectors.manage],
  });
  const membersTeam = defineTeam({ ...TEAM_DEFAULTS, name: "members", permissions: [orgPermissions.connectors.read] });
  const viewersTeam = defineTeam({ ...TEAM_DEFAULTS, name: "viewers", permissions: [orgPermissions.workflows.read] });

  const orgDef = createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: ORGANIZATION,
    connectors: installed,
    teams: options.withTeams ? [adminTeam, managersTeam, membersTeam, viewersTeam] : [],
  });

  const connectorsApi = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    ...(options.withTeams ? organizationAuthz(orgDef.authzPolicy) : {}),
    organization: ORGANIZATION,
    installed,
    maybeOrganizationHttpUrl: options.maybeOrganizationHttpUrl,
    components: componentsGeneric(),
  });

  const schema = defineSchema({
    ...sessionSyncTables,
    ...teamTables,
    ...connectorCliTables,
    ...resourceTables,
    ...computeLauncherTables,
  });

  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () => teamFunctions({ organization: orgDef }),
    "./convex/connectors.ts": async () => connectorsApi,
  });

  const registerMount = (mount: string, behavior: MockMountBehavior) => {
    const store = new Map<string, StoredMockClient>();
    storedByMount.set(mount, store);

    const handleConfigure = (_ctx: unknown, rawArgs: unknown): unknown => {
      const args = recordOf(rawArgs);
      calls.push({ mount, fn: "configureOAuthClient", args });
      if (Option.isSome(behavior.maybeConfigureOverride)) {
        return behavior.maybeConfigureOverride.value(args);
      }
      const key = `${String(args["organization"])}:${String(args["system"])}:${String(args["method"])}`;
      const clientId = String(args["clientId"]);
      const hasClientSecret = Option.isSome(Option.fromUndefinedOr(args["clientSecret"]));
      const updatedAt = 1_750_000_000_000;
      store.set(key, { clientId, hasClientSecret, updatedAt });
      return { configured: true, clientId, hasClientSecret, updatedAt };
    };

    const handleStatus = (_ctx: unknown, rawArgs: unknown): unknown => {
      const args = recordOf(rawArgs);
      calls.push({ mount, fn: "oauthClientStatus", args });
      if (Option.isSome(behavior.maybeStatusOverride)) {
        return behavior.maybeStatusOverride.value(args);
      }
      const key = `${String(args["organization"])}:${String(args["system"])}:${String(args["method"])}`;
      return Option.match(Option.fromUndefinedOr(store.get(key)), {
        onNone: () => ({ configured: false }),
        onSome: (saved) => ({ configured: true, clientId: saved.clientId, hasClientSecret: saved.hasClientSecret, updatedAt: saved.updatedAt }),
      });
    };

    const handleRemove = (_ctx: unknown, rawArgs: unknown): unknown => {
      const args = recordOf(rawArgs);
      calls.push({ mount, fn: "removeOAuthClient", args });
      if (Option.isSome(behavior.maybeRemoveOverride)) {
        return behavior.maybeRemoveOverride.value(args);
      }
      const key = `${String(args["organization"])}:${String(args["system"])}:${String(args["method"])}`;
      return { removed: store.delete(key) };
    };

    const connectionExports: Record<string, unknown> = {
      types: queryGeneric({ args: {}, handler: () => [] }),
      forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => [] }),
    };
    if (behavior.exportOAuthFunctions) {
      const configureArgs = {
        organization: v.string(),
        system: v.string(),
        method: v.string(),
        clientId: v.string(),
        clientSecret: v.optional(v.string()),
      };
      const lookupArgs = {
        organization: v.string(),
        system: v.string(),
        method: v.string(),
      };
      connectionExports["configureOAuthClient"] = actionGeneric({ args: configureArgs, handler: handleConfigure });
      connectionExports["oauthClientStatus"] = behavior.statusAsAction
        ? actionGeneric({ args: lookupArgs, handler: handleStatus })
        : queryGeneric({ args: lookupArgs, handler: handleStatus });
      connectionExports["removeOAuthClient"] = behavior.removeAsMutation
        ? mutationGeneric({ args: lookupArgs, handler: handleRemove })
        : actionGeneric({ args: lookupArgs, handler: handleRemove });
    }

    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: async () => ({}),
      [`./${mount}/connection.ts`]: async () => connectionExports,
    });
  };

  registerMount("google", options.googleBehavior);
  if (options.includeSecondGoogle) registerMount("googleSecondary", DEFAULT_MOUNT_BEHAVIOR);
  registerMount("jira", options.jiraBehavior);
  registerMount("legacy", options.legacyBehavior);

  const seedCloudMachineToken = async (worker: string): Promise<string> => {
    const deadline = Date.now() + 600_000;
    await app.run(async (ctx) => {
      await ctx.db.insert("computeLaunches", {
        worker,
        holder: "workflow:build",
        workflow: "build",
        resource: "machines",
        state: "running",
        startedAt: Date.now(),
        deadline,
        connection: "owned",
        receipt: { organization: ORGANIZATION, pool: "pool-a", getBound: "get", removeBound: "remove" },
      });
    });
    return await getWorkerSessionToken({ organization: ORGANIZATION, worker, workflow: "build", expiresAt: deadline });
  };

  return { app, calls, storedByMount, seedCloudMachineToken };
};

beforeEach(() => {
  process.env[SESSION_SYNC_SECRET_VARIABLE] = TEST_SESSION_SYNC_SECRET;
  process.env[OAUTH_STATE_SECRET_VARIABLE] = TEST_OAUTH_STATE_SECRET;
  delete process.env[ORGANIZATION_HTTP_URL_VARIABLE];
  delete process.env[CONVEX_SITE_URL_VARIABLE];
});

afterEach(() => {
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
  delete process.env[OAUTH_STATE_SECRET_VARIABLE];
  delete process.env[ORGANIZATION_HTTP_URL_VARIABLE];
  delete process.env[CONVEX_SITE_URL_VARIABLE];
});

describe("organizationOAuthCallbackUrl", () => {
  test("derives authoritative callback URL from explicit HTTPS origin, CONVEX_SITE_URL, .convex.cloud, and loopback HTTP", () => {
    expect(
      organizationOAuthCallbackUrl({
        ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
        maybeOrganizationHttpUrl: Option.some("https://org.acme.example"),
      }),
    ).toBe("https://org.acme.example/connectors/oauth/callback");

    expect(
      organizationOAuthCallbackUrl({
        ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
        maybeOrganizationHttpUrl: Option.some("https://org.acme.example/"),
      }),
    ).toBe("https://org.acme.example/connectors/oauth/callback");

    expect(
      organizationOAuthCallbackUrl({
        ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
        maybeConvexSiteUrl: Option.some("https://happy-otter-123.convex.site"),
      }),
    ).toBe("https://happy-otter-123.convex.site/connectors/oauth/callback");

    expect(
      organizationOAuthCallbackUrl({
        ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
        maybeConvexSiteUrl: Option.some("https://happy-otter-123.convex.cloud"),
      }),
    ).toBe("https://happy-otter-123.convex.site/connectors/oauth/callback");

    for (const loopback of ["http://localhost:3211", "http://127.0.0.1:3210", "http://[::1]:3210"]) {
      expect(
        organizationOAuthCallbackUrl({
          ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
          maybeOrganizationHttpUrl: Option.some(loopback),
        }),
      ).toBe(`${loopback}${CONNECTOR_OAUTH_CALLBACK_PATH}`);
    }
  });

  test("falls back from JIVE_ORGANIZATION_HTTP_URL to CONVEX_SITE_URL via environment variables", () => {
    expect(Result.isFailure(resolveOrganizationOAuthCallbackUrl())).toBe(true);

    process.env[CONVEX_SITE_URL_VARIABLE] = "https://calm-lynx-99.convex.site";
    expect(organizationOAuthCallbackUrl()).toBe("https://calm-lynx-99.convex.site/connectors/oauth/callback");

    process.env[ORGANIZATION_HTTP_URL_VARIABLE] = "https://jive.acme.dev";
    expect(organizationOAuthCallbackUrl()).toBe("https://jive.acme.dev/connectors/oauth/callback");
  });

  test.each([
    { origin: "http://org.acme.example", label: "non-loopback http" },
    { origin: "http://happy-otter-123.convex.site", label: "insecure convex.site" },
    { origin: "ftp://127.0.0.1:21", label: "ftp scheme" },
    { origin: "javascript:alert(1)", label: "javascript scheme" },
    { origin: "https://user@org.acme.example", label: "username userinfo" },
    { origin: "https://user:secret@org.acme.example", label: "username and password userinfo" },
    { origin: "https://org.acme.example?foo=bar", label: "query string" },
    { origin: "https://org.acme.example#frag", label: "fragment" },
    { origin: "https://org.acme.example/custom-prefix", label: "non-root path" },
    { origin: " https://org.acme.example", label: "leading whitespace" },
    { origin: "", label: "empty origin" },
  ])("rejects unsafe or malformed origin ($label): $origin", ({ origin }) => {
    const resolved = resolveOrganizationOAuthCallbackUrl({
      ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
      maybeOrganizationHttpUrl: Option.some(origin),
    });
    expect(Result.isFailure(resolved)).toBe(true);
    expect(() =>
      organizationOAuthCallbackUrl({
        ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
        maybeOrganizationHttpUrl: Option.some(origin),
      }),
    ).toThrow();
  });

  test.each([
    { callbackPath: "connectors/oauth/callback" },
    { callbackPath: "//evil.example/callback" },
    { callbackPath: "/connectors/../admin" },
    { callbackPath: "/connectors/oauth/callback?next=evil" },
    { callbackPath: "/connectors/oauth/callback#frag" },
  ])("rejects unsafe callbackPath: $callbackPath", ({ callbackPath }) => {
    const resolved = resolveOrganizationOAuthCallbackUrl({
      ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
      maybeOrganizationHttpUrl: Option.some(TEST_ORG_HTTP_ORIGIN),
      callbackPath,
    });
    expect(Result.isFailure(resolved)).toBe(true);
  });
});

describe("typed OAuth client contract, codecs, and references", () => {
  test("exports identical validators, schemas, references, and helpers from root, client, server, and app entries", () => {
    expect(DEFAULT_CONNECTORS_MODULE).toBe("connectors");
    expect(CONNECTOR_OAUTH_CALLBACK_PATH).toBe("/connectors/oauth/callback");
    expect(CONNECTORS_CONFIGURE_OAUTH_CLIENT_ACTION).toBe("connectors:configureOAuthClient");
    expect(CONNECTORS_OAUTH_CLIENT_STATUS_ACTION).toBe("connectors:oauthClientStatus");
    expect(CONNECTORS_REMOVE_OAUTH_CLIENT_ACTION).toBe("connectors:removeOAuthClient");
    expect(CONNECTORS_OAUTH_CLIENT_DEFAULTS).toEqual({ module: "connectors" });

    expect(getFunctionName(connectorsConfigureOAuthClient)).toBe("connectors:configureOAuthClient");
    expect(getFunctionName(connectorsOAuthClientStatus)).toBe("connectors:oauthClientStatus");
    expect(getFunctionName(connectorsRemoveOAuthClient)).toBe("connectors:removeOAuthClient");
    expect(getFunctionName(connectorsConfigureOAuthClientReference("custom"))).toBe("custom:configureOAuthClient");
    expect(getFunctionName(connectorsOAuthClientStatusReference("custom"))).toBe("custom:oauthClientStatus");
    expect(getFunctionName(connectorsRemoveOAuthClientReference("custom"))).toBe("custom:removeOAuthClient");

    expect(rootIndex.connectorsConfigureOAuthClient).toBe(oauthClientClient.connectorsConfigureOAuthClient);
    expect(appIndex.connectorsConfigureOAuthClient).toBe(oauthClientClient.connectorsConfigureOAuthClient);
    expect(configureOAuthClientArgsValidator).toBe(oauthClientServer.configureOAuthClientArgsValidator);
    expect(configureOAuthClientResultValidator).toBe(oauthClientServer.configureOAuthClientResultValidator);
    expect(oauthClientStatusArgsValidator).toBe(oauthClientServer.oauthClientStatusArgsValidator);
    expect(oauthClientStatusResultValidator).toBe(oauthClientServer.oauthClientStatusResultValidator);
    expect(removeOAuthClientArgsValidator).toBe(oauthClientServer.removeOAuthClientArgsValidator);
    expect(removeOAuthClientResultValidator).toBe(oauthClientServer.removeOAuthClientResultValidator);

    expect(Object.keys(configureOAuthClientArgsFields).sort()).toEqual(Object.keys(configureOAuthClientArgsValidator.fields).sort());
    expect(Object.keys(oauthClientStatusArgsFields).sort()).toEqual(Object.keys(oauthClientStatusArgsValidator.fields).sort());
    expect(Object.keys(removeOAuthClientArgsFields).sort()).toEqual(Object.keys(removeOAuthClientArgsValidator.fields).sort());
  });

  test("encodes args omitting absent clientSecret and accepts ConvexHttpClient runner", async () => {
    const _acceptsConvexHttpClient: (httpClient: ConvexHttpClient) => ConnectorsOAuthClientClient = (httpClient) =>
      createConnectorsOAuthClientClient(httpClient);
    expect(typeof _acceptsConvexHttpClient).toBe("function");

    const withoutSecret = encodeConfigureOAuthClientArgs({
      ...CONFIGURE_OAUTH_CLIENT_CALL_DEFAULTS,
      connector: "google",
      method: "oauth",
      clientId: "cid-1",
      sessionToken: "jive_org_tok",
    });
    expect(withoutSecret).toEqual({ connector: "google", method: "oauth", clientId: "cid-1", sessionToken: "jive_org_tok" });
    expect("clientSecret" in withoutSecret).toBe(false);

    const withSecret = encodeConfigureOAuthClientArgs({
      connector: "google",
      method: "oauth",
      clientId: "cid-1",
      maybeClientSecret: Option.some("sec-1"),
      sessionToken: "jive_org_tok",
    });
    expect(withSecret).toEqual({ connector: "google", method: "oauth", clientId: "cid-1", clientSecret: "sec-1", sessionToken: "jive_org_tok" });
    expect(Schema.decodeUnknownSync(ConfigureOAuthClientArgsSchema)(withSecret).maybeClientSecret).toEqual(Option.some("sec-1"));
    expect(encodeOAuthClientStatusArgs({ connector: "google", method: "oauth", sessionToken: "jive_org_tok" })).toEqual({
      connector: "google",
      method: "oauth",
      sessionToken: "jive_org_tok",
    });
    expect(encodeRemoveOAuthClientArgs({ connector: "google", method: "oauth", sessionToken: "jive_org_tok" })).toEqual({
      connector: "google",
      method: "oauth",
      sessionToken: "jive_org_tok",
    });
    expect(Schema.decodeUnknownSync(OAuthClientStatusArgsSchema)({ connector: "google", method: "oauth", sessionToken: "tok" })).toEqual({
      connector: "google",
      method: "oauth",
      sessionToken: "tok",
    });
    expect(Schema.decodeUnknownSync(RemoveOAuthClientArgsSchema)({ connector: "google", method: "oauth", sessionToken: "tok" })).toEqual({
      connector: "google",
      method: "oauth",
      sessionToken: "tok",
    });

    const dispatched: Array<string> = [];
    const runner: ConnectorsOAuthClientRunner = {
      action: async (
        reference: ConnectorsConfigureOAuthClientReference | ConnectorsOAuthClientStatusReference | ConnectorsRemoveOAuthClientReference,
        _args: ConfigureOAuthClientArgs | OAuthClientStatusArgs | RemoveOAuthClientArgs,
      ) => {
        const name = getFunctionName(reference);
        dispatched.push(name);
        if (name.endsWith(":configureOAuthClient")) {
          return Schema.encodeSync(ConfigureOAuthClientResultSchema)({
            status: "configured",
            mount: "google",
            system: "google",
            method: "oauth",
            redirectUri: TEST_REDIRECT_URI,
            clientId: "cid-1",
            hasClientSecret: true,
            updatedAt: 100,
          });
        }
        if (name.endsWith(":oauthClientStatus")) {
          return Schema.encodeSync(OAuthClientStatusResultSchema)({
            status: "unconfigured",
            mount: "google",
            system: "google",
            method: "oauth",
            redirectUri: TEST_REDIRECT_URI,
          });
        }
        return Schema.encodeSync(RemoveOAuthClientResultSchema)({
          status: "removed",
          mount: "google",
          system: "google",
          method: "oauth",
          removed: true,
        });
      },
    };
    const configured = await invokeConfigureOAuthClient(runner, {
      connector: "google",
      method: "oauth",
      clientId: "cid-1",
      maybeClientSecret: Option.some("sec-1"),
      sessionToken: "tok",
    });
    expect(configured.status).toBe("configured");
    const status = await invokeOAuthClientStatus(runner, { connector: "google", method: "oauth", sessionToken: "tok" });
    expect(status.status).toBe("unconfigured");
    const removed = await invokeRemoveOAuthClient(runner, { connector: "google", method: "oauth", sessionToken: "tok" });
    expect(removed.status).toBe("removed");
    expect(dispatched).toEqual(["connectors:configureOAuthClient", "connectors:oauthClientStatus", "connectors:removeOAuthClient"]);
  });
});

describe("PKCE S256 & signed OAuth state helpers", () => {
  test("verifies RFC 7636 Appendix B S256 vector and random verifiers", async () => {
    const rfcVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const rfcChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(isValidPkceVerifier(rfcVerifier)).toBe(true);
    expect(await computePkceS256Challenge(rfcVerifier)).toBe(rfcChallenge);
    expect(await verifyPkceS256Challenge(rfcVerifier, rfcChallenge)).toBe(true);
    expect(await verifyPkceS256Challenge(rfcVerifier, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cX")).toBe(false);

    const generated = generatePkceVerifier();
    expect(generated.length).toBe(43);
    expect(isValidPkceVerifier(generated)).toBe(true);
    const challenge = await computePkceS256Challenge(generated);
    expect(await verifyPkceS256Challenge(generated, challenge)).toBe(true);
    expect(await verifyPkceS256Challenge("too-short", challenge)).toBe(false);
    expect(() => generatePkceVerifier(16)).toThrow();
  });

  test("issues, verifies, binds, expires, and single-use consumes signed OAuth state tokens", async () => {
    const now = 1_750_000_000_000;
    const challenge = await computePkceS256Challenge(generatePkceVerifier());
    const issued = Result.getOrThrow(
      await issueOAuthStateToken({
        ...ISSUE_OAUTH_STATE_DEFAULTS,
        secret: TEST_OAUTH_STATE_SECRET,
        organization: ORGANIZATION,
        mount: "google",
        method: "oauth",
        caller: "account:owner-1",
        maybeCodeChallenge: Option.some(challenge),
        ttlMs: 60_000,
        now,
      }),
    );

    const valid = await verifyOAuthStateToken({
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      maybeExpectedMount: Option.some("google"),
      maybeExpectedMethod: Option.some("oauth"),
      maybeExpectedCaller: Option.some("account:owner-1"),
      now: now + 10_000,
    });
    expect(valid.status).toBe("valid");

    // Wrong organization, mount, method, caller, or secret fails closed.
    const wrongOrg = await verifyOAuthStateToken({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: OTHER_ORGANIZATION,
      now: now + 1_000,
    });
    expect(wrongOrg).toMatchObject({ status: "invalid", code: "binding_mismatch" });

    const wrongMount = await verifyOAuthStateToken({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      maybeExpectedMount: Option.some("jira"),
      now: now + 1_000,
    });
    expect(wrongMount).toMatchObject({ status: "invalid", code: "binding_mismatch" });

    const wrongCaller = await verifyOAuthStateToken({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      maybeExpectedCaller: Option.some("account:other"),
      now: now + 1_000,
    });
    expect(wrongCaller).toMatchObject({ status: "invalid", code: "binding_mismatch" });

    const wrongSecret = await verifyOAuthStateToken({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: "different-secret",
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      now: now + 1_000,
    });
    expect(wrongSecret).toMatchObject({ status: "invalid", code: "invalid_signature" });

    // Expired state rejected.
    const expired = await verifyOAuthStateToken({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      now: now + 60_000,
    });
    expect(expired).toMatchObject({ status: "invalid", code: "expired" });

    // Single-use replay store accepts once and rejects replay.
    const replayStore = createInMemoryOAuthStateReplayStore();
    const first = await verifyAndConsumeOAuthState({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      now: now + 5_000,
      replayStore,
    });
    expect(first.status).toBe("valid");
    const replayed = await verifyAndConsumeOAuthState({
      ...VERIFY_OAUTH_STATE_DEFAULTS,
      secret: TEST_OAUTH_STATE_SECRET,
      state: issued.state,
      expectedOrganization: ORGANIZATION,
      now: now + 6_000,
      replayStore,
    });
    expect(replayed).toMatchObject({ status: "invalid", code: "replayed" });
  });
});

describe("connectors OAuth client functions in convex-test", () => {
  test("enforces owner-only / connectors:manage on configure and remove, member read on status, and rejects CI/compute/non-members", async () => {
    const { app, calls, seedCloudMachineToken } = await makeTestOrganization();
    const client = createConnectorsOAuthClientClient(app);

    const ownerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });
    const delegatedManagerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-manager",
      teams: ["connector-managers"],
    });
    const memberToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-member",
      teams: ["members"],
    });
    const viewerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-viewer",
      teams: ["viewers"],
    });
    const otherOrgToken = await deriveOrgSessionToken("raw-other-org-session", OTHER_ORGANIZATION);
    const now = Date.now();
    const mintedCi = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: {
        repository: { id: "42", owner: "jive-sh", name: "org" },
        repositoryOwnerId: GITHUB_OWNER_ID,
        workflowRef: "jive-sh/workflows/.github/workflows/deploy.yml@refs/heads/main",
        jobWorkflowRef: "jive-sh/workflows/.github/workflows/deploy.yml@refs/heads/main",
        ref: "refs/heads/main",
        eventName: "push",
        environment: "production",
      },
      oidcExpSeconds: Math.floor(now / 1000) + 300,
      oidcIatSeconds: Math.floor(now / 1000),
      now,
      maybeSecret: Option.some(TEST_SESSION_SYNC_SECRET),
    });
    if (mintedCi.status !== "authenticated") throw new Error("expected minted CI token");
    const workerToken = await seedCloudMachineToken("pool-a/machine-1");

    // Member, viewer, non-member, cross-org, CI, and compute worker tokens are all refused on configure & remove.
    for (const token of [memberToken, viewerToken, otherOrgToken, "jive_org_bogus", mintedCi.sessionToken, workerToken]) {
      const cfg = await client.configureOAuthClient({
        connector: "google",
        method: "oauth",
        clientId: "google-cid-1",
        maybeClientSecret: Option.some("google-secret-1"),
        sessionToken: token,
      });
      expect(cfg.status).toBe("refused");

      const rm = await client.removeOAuthClient({ connector: "google", method: "oauth", sessionToken: token });
      expect(rm.status).toBe("refused");
    }

    // Viewer, non-member, cross-org, CI, and compute tokens are also refused on oauthClientStatus.
    for (const token of [viewerToken, otherOrgToken, "jive_org_bogus", mintedCi.sessionToken, workerToken]) {
      const st = await client.oauthClientStatus({ connector: "google", method: "oauth", sessionToken: token });
      expect(st.status).toBe("refused");
    }
    expect(calls).toHaveLength(0);

    // Regular member CAN read secret-free unconfigured status.
    expect(await client.oauthClientStatus({ connector: "google", method: "oauth", sessionToken: memberToken })).toEqual({
      status: "unconfigured",
      mount: "google",
      system: "google",
      method: "oauth",
      redirectUri: TEST_REDIRECT_URI,
    });

    // Owner CAN configure the OAuth client.
    const ownerConfigured = await client.configureOAuthClient({
      connector: "google",
      method: "oauth",
      clientId: "google-cid-1",
      maybeClientSecret: Option.some("GOCSPX-super-secret-value"),
      sessionToken: ownerToken,
    });
    expect(ownerConfigured).toEqual({
      status: "configured",
      mount: "google",
      system: "google",
      method: "oauth",
      redirectUri: TEST_REDIRECT_URI,
      clientId: "google-cid-1",
      hasClientSecret: true,
      updatedAt: 1_750_000_000_000,
    });

    // Member reads secret-free configured status.
    expect(await client.oauthClientStatus({ connector: "google", method: "oauth", sessionToken: memberToken })).toEqual({
      status: "configured",
      mount: "google",
      system: "google",
      method: "oauth",
      redirectUri: TEST_REDIRECT_URI,
      clientId: "google-cid-1",
      hasClientSecret: true,
      updatedAt: 1_750_000_000_000,
    });

    // Delegated `connectors:manage` team CAN rotate and remove the OAuth client.
    const rotated = await client.configureOAuthClient({
      ...CONFIGURE_OAUTH_CLIENT_CALL_DEFAULTS,
      connector: "google",
      method: "oauth",
      clientId: "google-cid-public",
      sessionToken: delegatedManagerToken,
    });
    expect(rotated).toEqual({
      status: "configured",
      mount: "google",
      system: "google",
      method: "oauth",
      redirectUri: TEST_REDIRECT_URI,
      clientId: "google-cid-public",
      hasClientSecret: false,
      updatedAt: 1_750_000_000_000,
    });

    expect(await client.removeOAuthClient({ connector: "google", method: "oauth", sessionToken: delegatedManagerToken })).toEqual({
      status: "removed",
      mount: "google",
      system: "google",
      method: "oauth",
      removed: true,
    });
  });

  test("enforces ownerOnlyFallback without a declared team policy", async () => {
    const { app } = await makeTestOrganization({ ...DEFAULT_TEST_ORG_OPTIONS, withTeams: false });
    const client = createConnectorsOAuthClientClient(app);

    const adminToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-admin",
      isAdmin: true,
    });
    const plainMemberToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-plain-member",
      isAdmin: false,
    });

    // Plain member cannot configure or remove, but can read secret-free status.
    expect(
      (
        await client.configureOAuthClient({
          connector: "google",
          method: "oauth",
          clientId: "cid",
          maybeClientSecret: Option.some("sec-123456"),
          sessionToken: plainMemberToken,
        })
      ).status,
    ).toBe("refused");
    expect((await client.removeOAuthClient({ connector: "google", method: "oauth", sessionToken: plainMemberToken })).status).toBe("refused");
    expect((await client.oauthClientStatus({ connector: "google", method: "oauth", sessionToken: plainMemberToken })).status).toBe("unconfigured");

    // Admin succeeds.
    expect(
      (
        await client.configureOAuthClient({
          connector: "google",
          method: "oauth",
          clientId: "cid",
          maybeClientSecret: Option.some("sec-123456"),
          sessionToken: adminToken,
        })
      ).status,
    ).toBe("configured");
  });

  test("routes strictly to the single target mount and refuses ambiguous system names, unknown mounts, and blank inputs", async () => {
    const { app, calls } = await makeTestOrganization({ ...DEFAULT_TEST_ORG_OPTIONS, includeSecondGoogle: true });
    const client = createConnectorsOAuthClientClient(app);
    const ownerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });

    // Exact mount `googleSecondary` routes ONLY to `googleSecondary`, never `google` or `jira`.
    const configured = await client.configureOAuthClient({
      connector: "googleSecondary",
      method: "oauth",
      clientId: "sec-mount-cid",
      maybeClientSecret: Option.some("sec-mount-secret-999"),
      sessionToken: ownerToken,
    });
    expect(configured).toMatchObject({ status: "configured", mount: "googleSecondary", system: "google" });
    expect(calls.map((c) => c.mount)).toEqual(["googleSecondary"]);

    // Unknown mount refused without calling any connector.
    const unknownMount = await client.configureOAuthClient({
      connector: "nonexistent",
      method: "oauth",
      clientId: "cid",
      maybeClientSecret: Option.none(),
      sessionToken: ownerToken,
    });
    expect(unknownMount.status).toBe("refused");

    // Blank/invalid clientId, method, and clientSecret refused before touching any component.
    for (const bad of [
      { connector: "jira", method: "", clientId: "cid", maybeClientSecret: Option.none() },
      { connector: "jira", method: "Bad_Method", clientId: "cid", maybeClientSecret: Option.none() },
      { connector: "jira", method: "oauth", clientId: "   ", maybeClientSecret: Option.none() },
      { connector: "jira", method: "oauth", clientId: "cid", maybeClientSecret: Option.some("   ") },
    ]) {
      const res = await client.configureOAuthClient({ ...bad, sessionToken: ownerToken });
      expect(res.status).toBe("refused");
    }
    expect(calls.map((c) => c.mount)).toEqual(["googleSecondary"]);
  });

  test("never leaks clientSecret or any substring in responses, org DB tables, connector refusals, or thrown errors", async () => {
    const rawSecret = "GOCSPX-ultraSecretValue987654321";
    const secretSubstring = "ultraSecretValue";

    // Case 1: Connector echoes extra clientSecret field in success response -> stripped cleanly and zero org DB storage.
    const successFixture = await makeTestOrganization({
      ...DEFAULT_TEST_ORG_OPTIONS,
      googleBehavior: {
        ...DEFAULT_MOUNT_BEHAVIOR,
        maybeConfigureOverride: Option.some((args) => ({
          configured: true,
          clientId: String(args["clientId"]),
          hasClientSecret: true,
          updatedAt: 1_750_000_000_000,
          clientSecret: rawSecret,
          leakedEcho: secretSubstring,
        })),
      },
    });
    const ownerToken1 = await seedSyncedSession(successFixture.app.run.bind(successFixture.app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });
    const configured = await invokeConfigureOAuthClient(successFixture.app, {
      connector: "google",
      method: "oauth",
      clientId: "cid-safe",
      maybeClientSecret: Option.some(rawSecret),
      sessionToken: ownerToken1,
    });
    expect(configured.status).toBe("configured");
    expect(JSON.stringify(configured)).not.toContain(rawSecret);
    expect(JSON.stringify(configured)).not.toContain(secretSubstring);
    expect(Object.keys(configured).sort()).toEqual(["clientId", "hasClientSecret", "method", "mount", "redirectUri", "status", "system", "updatedAt"]);

    // Verify ZERO organization DB tables contain the secret or any substring.
    const orgDbDump = await successFixture.app.run(async (ctx) => {
      const tables = [
        "syncedSessions",
        "sessionSyncState",
        "revokedSyncedSessions",
        "organizationTeamMemberships",
        "connectorConnectionAliases",
        "connectorProviderDefaults",
        "connectorRepositoryBindings",
        "connectorPendingConnects",
        "resourceBindings",
      ] as const;
      const rows = await Promise.all(tables.map((table) => ctx.db.query(table).withIndex("by_creation_time").take(100)));
      return JSON.stringify(rows);
    });
    expect(orgDbDump).not.toContain(rawSecret);
    expect(orgDbDump).not.toContain(secretSubstring);

    // Case 2: Connector throws an Error echoing the secret -> refused with static safe message, zero leakage.
    const throwingFixture = await makeTestOrganization({
      ...DEFAULT_TEST_ORG_OPTIONS,
      googleBehavior: {
        ...DEFAULT_MOUNT_BEHAVIOR,
        maybeConfigureOverride: Option.some(() => {
          throw new Error(`Provider rejected secret=${rawSecret} (${secretSubstring})`);
        }),
      },
    });
    const ownerToken2 = await seedSyncedSession(throwingFixture.app.run.bind(throwingFixture.app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });
    const thrownResult = await invokeConfigureOAuthClient(throwingFixture.app, {
      connector: "google",
      method: "oauth",
      clientId: "cid-throw",
      maybeClientSecret: Option.some(rawSecret),
      sessionToken: ownerToken2,
    });
    expect(thrownResult).toEqual({ status: "refused", reason: "Configuring the OAuth client on google failed." });
    expect(JSON.stringify(thrownResult)).not.toContain(rawSecret);
    expect(JSON.stringify(thrownResult)).not.toContain(secretSubstring);

    // Case 3: Connector returns `{ status: "refused", reason }` echoing a substring of the secret -> scrubbed cleanly.
    const echoingRefusalFixture = await makeTestOrganization({
      ...DEFAULT_TEST_ORG_OPTIONS,
      googleBehavior: {
        ...DEFAULT_MOUNT_BEHAVIOR,
        maybeConfigureOverride: Option.some(() => ({
          status: "refused",
          reason: `Invalid secret containing ${secretSubstring}`,
        })),
      },
    });
    const ownerToken3 = await seedSyncedSession(echoingRefusalFixture.app.run.bind(echoingRefusalFixture.app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });
    const echoedResult = await invokeConfigureOAuthClient(echoingRefusalFixture.app, {
      connector: "google",
      method: "oauth",
      clientId: "cid-echo",
      maybeClientSecret: Option.some(rawSecret),
      sessionToken: ownerToken3,
    });
    expect(echoedResult).toEqual({ status: "refused", reason: "Connector google refused the OAuth client configuration." });
    expect(JSON.stringify(echoedResult)).not.toContain(rawSecret);
    expect(JSON.stringify(echoedResult)).not.toContain(secretSubstring);
  });

  test("fails closed with structured refused for unsupported connectors and supports action/mutation fallbacks", async () => {
    const { app } = await makeTestOrganization({
      ...DEFAULT_TEST_ORG_OPTIONS,
      jiraBehavior: { ...DEFAULT_MOUNT_BEHAVIOR, statusAsAction: true, removeAsMutation: true },
    });
    const client = createConnectorsOAuthClientClient(app);
    const ownerToken = await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });

    // Legacy connector omits OAuth client functions -> clean structured refused on all three operations.
    expect(
      await client.configureOAuthClient({
        connector: "legacy",
        method: "oauth",
        clientId: "cid",
        maybeClientSecret: Option.some("sec-123456"),
        sessionToken: ownerToken,
      }),
    ).toEqual({ status: "refused", reason: "Connector legacy does not support organization-owned OAuth clients." });
    expect(await client.oauthClientStatus({ connector: "legacy", method: "oauth", sessionToken: ownerToken })).toEqual({
      status: "refused",
      reason: "Connector legacy does not support organization-owned OAuth clients.",
    });
    expect(await client.removeOAuthClient({ connector: "legacy", method: "oauth", sessionToken: ownerToken })).toEqual({
      status: "refused",
      reason: "Connector legacy does not support organization-owned OAuth clients.",
    });

    // Jira with status exposed as an action and remove exposed as a mutation works seamlessly via fallback.
    expect(await client.oauthClientStatus({ connector: "jira", method: "oauth", sessionToken: ownerToken })).toEqual({
      status: "unconfigured",
      mount: "jira",
      system: "jira",
      method: "oauth",
      redirectUri: TEST_REDIRECT_URI,
    });
    expect(
      await client.configureOAuthClient({
        connector: "jira",
        method: "oauth",
        clientId: "jira-cid",
        maybeClientSecret: Option.some("jira-secret-123"),
        sessionToken: ownerToken,
      }),
    ).toMatchObject({ status: "configured", mount: "jira", clientId: "jira-cid", hasClientSecret: true });
    expect(await client.removeOAuthClient({ connector: "jira", method: "oauth", sessionToken: ownerToken })).toEqual({
      status: "removed",
      mount: "jira",
      system: "jira",
      method: "oauth",
      removed: true,
    });
  });
});

describe("GET /connectors/oauth/callback HTTP route", () => {
  test("completes valid callback, rejects replay/expired/forged/duplicate/non-GET requests, handles provider errors, and never leaks code", async () => {
    let now = 1_750_000_000_000;
    const replayStore = createInMemoryOAuthStateReplayStore();
    const received: Array<OAuthCallbackCompletionInput> = [];
    const verifier = generatePkceVerifier();
    const challenge = await computePkceS256Challenge(verifier);

    const makeState = async (organization: string, ttlMs = 60_000) =>
      Result.getOrThrow(
        await issueOAuthStateToken({
          ...ISSUE_OAUTH_STATE_DEFAULTS,
          secret: TEST_OAUTH_STATE_SECRET,
          organization,
          mount: "google",
          method: "oauth",
          caller: "account:owner-1",
          maybeCodeChallenge: Option.some(challenge),
          ttlMs,
          now,
        }),
      );

    const invoke = (request: Request, onComplete: (input: OAuthCallbackCompletionInput) => Promise<OAuthCallbackCompletionOutcome>): Promise<Response> =>
      handleConnectorOAuthCallbackRequest(request, {
        organization: ORGANIZATION,
        findStateSecret: () => Option.some(TEST_OAUTH_STATE_SECRET),
        replayStore,
        now: () => now,
        maybeRedirectUri: Option.none(),
        onComplete,
      });

    // 1. Valid completion (JSON) + code non-leakage + security headers + PKCE verification.
    const validState = await makeState(ORGANIZATION);
    const authCode = "4/0AZEOvh-super-secret-oauth-auth-code-998877";
    const okRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(validState.state)}&code=${encodeURIComponent(authCode)}`, {
        method: "GET",
        headers: { accept: "application/json" },
      }),
      async (input) => {
        received.push(input);
        if (input.kind === "authorized") {
          const maybeChallenge = input.state.maybeCodeChallenge;
          expect(Option.isSome(maybeChallenge)).toBe(true);
          if (Option.isSome(maybeChallenge)) {
            expect(await verifyPkceS256Challenge(verifier, maybeChallenge.value)).toBe(true);
          }
          expect(input.redirectUri).toBe(TEST_REDIRECT_URI);
        }
        return {
          status: "completed",
          mount: input.state.mount,
          method: input.state.method,
          maybeConnectionId: Option.some("google:conn-1"),
          maybeMessage: Option.some("Google connected."),
        };
      },
    );
    expect(okRes.status).toBe(200);
    expect(Option.fromNullOr(okRes.headers.get("cache-control"))).toEqual(Option.some("no-store"));
    expect(Option.fromNullOr(okRes.headers.get("referrer-policy"))).toEqual(Option.some("no-referrer"));
    expect(Option.fromNullOr(okRes.headers.get("x-frame-options"))).toEqual(Option.some("DENY"));
    expect(Option.fromNullOr(okRes.headers.get("x-content-type-options"))).toEqual(Option.some("nosniff"));
    const okBody = await okRes.text();
    expect(okBody).not.toContain(authCode);
    expect(okBody).not.toContain("super-secret-oauth");
    expect(JSON.parse(okBody)).toEqual({
      status: "completed",
      mount: "google",
      method: "oauth",
      connectionId: "google:conn-1",
      message: "Google connected.",
    });

    // 2. Single-use replay rejected with 409 without invoking onComplete again.
    const countBeforeReplay = received.length;
    const replayRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(validState.state)}&code=${encodeURIComponent(authCode)}`, {
        method: "GET",
        headers: { accept: "application/json" },
      }),
      async () => {
        throw new Error("must not run on replay");
      },
    );
    expect(replayRes.status).toBe(409);
    expect(await replayRes.json()).toMatchObject({ status: "refused", code: "replayed" });
    expect(received).toHaveLength(countBeforeReplay);

    // 3. Expired state rejected with 400.
    const shortState = await makeState(ORGANIZATION, 5_000);
    now += 10_000;
    const expiredRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(shortState.state)}&code=abc`, {
        method: "GET",
        headers: { accept: "application/json" },
      }),
      async () => {
        throw new Error("must not run on expired state");
      },
    );
    expect(expiredRes.status).toBe(400);
    expect(await expiredRes.json()).toMatchObject({ status: "refused", code: "expired" });

    // 4. Cross-org state rejected with 400.
    const otherOrgState = await makeState(OTHER_ORGANIZATION);
    const crossOrgRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(otherOrgState.state)}&code=abc`, {
        method: "GET",
        headers: { accept: "application/json" },
      }),
      async () => {
        throw new Error("must not run on cross-org state");
      },
    );
    expect(crossOrgRes.status).toBe(400);
    expect(await crossOrgRes.json()).toMatchObject({ status: "refused", code: "binding_mismatch" });

    // 5. Provider error parameter handled safely and HTML-escaped against XSS.
    const providerErrState = await makeState(ORGANIZATION);
    const xssPayload = encodeURIComponent("<script>alert(1)</script>");
    const xssRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(providerErrState.state)}&error=access_denied&error_description=${xssPayload}`, {
        method: "GET",
      }),
      async (input) => {
        received.push(input);
        return { status: "refused", reason: "User cancelled sign-in <script>alert(1)</script>", httpStatus: 400 };
      },
    );
    expect(xssRes.status).toBe(400);
    expect(Option.getOrElse(Option.fromNullOr(xssRes.headers.get("content-type")), () => "")).toContain("text/html");
    const xssHtml = await xssRes.text();
    expect(xssHtml).not.toContain("<script>");
    expect(xssHtml).toContain("&lt;script&gt;");

    // 6. Handler throwing an error echoing `code` or returning a refusal echoing `code` never leaks `code`.
    const secretCode = "oauth-code-never-echo-me-123456";
    const throwState = await makeState(ORGANIZATION);
    const throwRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(throwState.state)}&code=${encodeURIComponent(secretCode)}`, {
        method: "GET",
        headers: { accept: "application/json" },
      }),
      async () => {
        throw new Error(`exchange failed for code=${secretCode} clientSecret=GOCSPX-secret`);
      },
    );
    expect(throwRes.status).toBe(502);
    const throwBody = await throwRes.text();
    expect(throwBody).not.toContain(secretCode);
    expect(throwBody).not.toContain("GOCSPX-secret");

    const refuseState = await makeState(ORGANIZATION);
    const refuseRes = await invoke(
      new Request(`${TEST_REDIRECT_URI}?state=${encodeURIComponent(refuseState.state)}&code=${encodeURIComponent(secretCode)}`, {
        method: "GET",
        headers: { accept: "application/json" },
      }),
      async () => ({ status: "refused", reason: `bad code ${secretCode}`, httpStatus: 400 }),
    );
    expect(refuseRes.status).toBe(400);
    const refuseBody = await refuseRes.text();
    expect(refuseBody).not.toContain(secretCode);
    expect(refuseBody).not.toContain("never-echo-me");

    // 7. Non-GET and duplicate query parameters rejected.
    const postRes = await invoke(new Request(TEST_REDIRECT_URI, { method: "POST" }), async () => {
      throw new Error("must not run");
    });
    expect(postRes.status).toBe(405);
    expect(Option.fromNullOr(postRes.headers.get("allow"))).toEqual(Option.some("GET"));

    const dupRes = await invoke(new Request(`${TEST_REDIRECT_URI}?state=a&state=b&code=c`, { method: "GET" }), async () => {
      throw new Error("must not run");
    });
    expect(dupRes.status).toBe(400);
  });

  test("installConnectorOAuthHttp mounts GET /connectors/oauth/callback on a Convex HttpRouter", async () => {
    const http = httpRouter();
    const path = installConnectorOAuthHttp(http, {
      ...CONNECTOR_OAUTH_HTTP_DEFAULTS,
      organization: ORGANIZATION,
      replayStore: createInMemoryOAuthStateReplayStore(),
      maybeRedirectUri: Option.some(TEST_REDIRECT_URI),
      onComplete: async (_ctx, input) => ({
        status: "completed",
        mount: input.state.mount,
        method: input.state.method,
        maybeConnectionId: Option.some("google:conn-http"),
        maybeMessage: Option.none(),
      }),
    });
    expect(path).toBe(CONNECTOR_OAUTH_CALLBACK_PATH);

    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/http.ts": async () => ({ default: http }),
    });

    const state = Result.getOrThrow(
      await issueOAuthStateToken({
        ...ISSUE_OAUTH_STATE_DEFAULTS,
        secret: TEST_OAUTH_STATE_SECRET,
        organization: ORGANIZATION,
        mount: "google",
        method: "oauth",
        caller: "account:owner-1",
        now: Date.now(),
      }),
    );

    const response = await app.fetch(`${CONNECTOR_OAUTH_CALLBACK_PATH}?state=${encodeURIComponent(state.state)}&code=convex-test-code-123456`, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "completed",
      mount: "google",
      method: "oauth",
      connectionId: "google:conn-http",
      message: "Sign-in completed. You can close this window and return to Jive.",
    });
  });
});
