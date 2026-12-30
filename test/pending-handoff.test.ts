import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Effect, Logger, Option, pipe, Redacted, Schema } from "effect";
import { openCredential, sealCredential } from "jive-abstract-connector";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import { BunServices } from "@effect/platform-bun";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { DeploymentAccess } from "../src/deploy/connection-moves";
import { CONNECTION_KEY_VARIABLE, connectConvexSelf, ConvexCliDeployer, DEPLOY_SETUP_DEFAULTS, newConnectionKey } from "../src/deploy/convex-deployer";
import type { IGitHubActionsIdTokens } from "../src/deploy/github-actions-id-token";
import {
  CLAIM_CONVEX_SELF_CONNECTION_ACTION,
  CLAIM_GIT_HOST_HANDOFF_ACTION,
  CLAIM_SESSION_SYNC_SETUP_ACTION,
  importPendingGitHostHandoff,
  JiveServerPendingConnectorHandoff,
  MARK_DEPLOYED_ACTION,
  NO_PENDING_HANDOFF,
  type ClaimedConnectorHandoff,
  type IPendingConnectorHandoff,
} from "../src/deploy/pending-handoff";
import { SESSION_SYNC_SECRET_VARIABLE } from "../src/shared/session-sync";
import { GITHUB_OWNER_ID, NULL, ORGANIZATION } from "./callers";
import { GITHUB, MAPLE } from "./connector-server";

/**
 * First-deploy pending `git-host` connector handoff:
 * - `connectors:pendingGitHostHandoffTarget` and `connectors:importPendingHandoff` (app-side internal functions)
 * - `importPendingGitHostHandoff` and `JiveServerPendingConnectorHandoff` (deploy-side claim + fail-soft behavior)
 */

const SECRET_BLOB = '{"accessToken":"gho_superSecretHandoffToken123456","refreshToken":null}';
const TEST_KEY = Redacted.value(newConnectionKey());

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "Acme-Org";
  process.env[CONNECTION_KEY_VARIABLE] = TEST_KEY;
});

afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
  delete process.env[CONNECTION_KEY_VARIABLE];
});

interface FakeGitHostMode {
  readonly attached: ReadonlyArray<{ readonly connection: string }>;
  readonly exportMode: "import" | "importSealed" | "connect";
  readonly maybeAnswer: Option.Option<object>;
}

const startHandoffApp = (mode: FakeGitHostMode, installed = [GITHUB, MAPLE]) => {
  const calls: Array<{
    readonly mount: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }> = [];
  const reconciled: Array<{
    readonly mount: string;
    readonly starting: boolean;
  }> = [];
  const unused = () => Promise.reject(new Error("unused"));
  const functions = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    organization: ORGANIZATION,
    installed,
    components: componentsGeneric(),
    maybeRepositoryAccounts: Option.some({
      list: () => Promise.resolve([]),
      findAccount: unused,
      observeJob: unused,
      movePins: unused,
      reconcileSignIn: (_ctx, mount, starting) => {
        reconciled.push({ mount, starting });
        return Promise.resolve(NULL);
      },
    }),
  });
  const app = convexTest(defineSchema(connectorCliTables), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/connectors.ts": () => Promise.resolve(functions),
  });
  const record = (mount: string, name: string) => (_ctx: unknown, args: Record<string, unknown>) => {
    calls.push({ mount, name, args });
    return Option.getOrElse(mode.maybeAnswer, () => ({
      status: "connected",
      connection: "gh-imported",
      account: { id: "acc-1", name: "acme-owner" },
    }));
  };
  for (const connector of installed) {
    const { mount } = connector;
    const isGitHost = mount === "github";
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () =>
        Promise.resolve({
          types: queryGeneric({
            args: {},
            handler: () => (isGitHost ? [{ provider: "git-host", type: "repository" }] : [{ provider: "observability", type: "metric" }]),
          }),
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
            isGitHost && organization === ORGANIZATION ? [...mode.attached] : [],
          ),
          ...(isGitHost && mode.exportMode === "import" ? { import: actionGeneric(record(mount, "import")) } : {}),
          ...(isGitHost && mode.exportMode === "importSealed" ? { importSealed: actionGeneric(record(mount, "importSealed")) } : {}),
          ...(isGitHost && mode.exportMode === "connect" ? { connect: actionGeneric(record(mount, "connect")) } : {}),
        }),
    });
  }
  return {
    functions,
    app,
    calls,
    reconciled,
    target: () => app.query(makeFunctionReference<"query">("connectors:pendingGitHostHandoffTarget"), {}),
    importHandoff: (args: Record<string, unknown>) => app.action(makeFunctionReference<"action">("connectors:importPendingHandoff"), args),
  };
};

describe("organization server pending git-host handoff functions", () => {
  test("reports ready when a git-host connector has no connection, alreadyConnected when one exists, and noGitHostConnector when none is installed", async () => {
    expect(
      await startHandoffApp({
        attached: [],
        exportMode: "import",
        maybeAnswer: Option.none(),
      }).target(),
    ).toEqual({
      status: "ready",
      connectors: [{ mount: "github", system: "github" }],
    });
    expect(
      await startHandoffApp({
        attached: [{ connection: "existing" }],
        exportMode: "import",
        maybeAnswer: Option.none(),
      }).target(),
    ).toEqual({
      status: "alreadyConnected",
    });
    expect(await startHandoffApp({ attached: [], exportMode: "import", maybeAnswer: Option.none() }, [MAPLE]).target()).toEqual({
      status: "noGitHostConnector",
    });
  });

  test("both handoff functions are internal only", () => {
    const { functions } = startHandoffApp({
      attached: [],
      exportMode: "import",
      maybeAnswer: Option.none(),
    });
    expect(functions.pendingGitHostHandoffTarget).toHaveProperty("isInternal", true);
    expect(functions.pendingGitHostHandoffTarget).not.toHaveProperty("isPublic", true);
    expect(functions.importPendingHandoff).toHaveProperty("isInternal", true);
    expect(functions.importPendingHandoff).not.toHaveProperty("isPublic", true);
  });

  test("imports through connection:import when exposed, enforces repositoryOwner reach, records default alias, and reconciles repository accounts", async () => {
    const server = startHandoffApp({
      attached: [],
      exportMode: "import",
      maybeAnswer: Option.none(),
    });
    const answer = await server.importHandoff({
      mount: "github",
      system: "github",
      account: { id: "acc-1", name: "acme-owner" },
      blob: SECRET_BLOB,
      expiresAt: NULL,
      refreshable: false,
      reach: ["*"],
    });
    expect(answer).toEqual({
      status: "imported",
      connectionId: "github:gh-imported",
    });
    expect(server.calls).toEqual([
      {
        mount: "github",
        name: "import",
        args: {
          organization: ORGANIZATION,
          account: { id: "acc-1", name: "acme-owner" },
          reach: ["acme-org"],
          expiresAt: NULL,
          refreshable: false,
          resources: [{ provider: "git-host", resourceType: "repository" }],
          blob: SECRET_BLOB,
        },
      },
    ]);
    expect(server.reconciled).toEqual([{ mount: "github", starting: false }]);
    const aliases = await server.app.run(({ db }) => db.query("connectorConnectionAliases").withIndex("by_creation_time").take(32));
    expect(aliases).toMatchObject([
      {
        organization: ORGANIZATION,
        connector: "github",
        mount: "github",
        alias: "default",
        connectionId: "github:gh-imported",
      },
    ]);
  });

  test("seals plaintext blob in-process under CONNECTION_KEY and calls connection:importSealed when connection:import is absent", async () => {
    const server = startHandoffApp({
      attached: [],
      exportMode: "importSealed",
      maybeAnswer: Option.none(),
    });
    const answer = await server.importHandoff({
      mount: "github",
      system: "github",
      account: { id: "acc-1", name: "acme-owner" },
      blob: SECRET_BLOB,
      expiresAt: 1_900_000_000_000,
      refreshable: true,
    });
    expect(answer).toEqual({
      status: "imported",
      connectionId: "github:gh-imported",
    });
    expect(server.calls).toHaveLength(1);
    const call = Option.getOrThrow(Array.head(server.calls));
    expect(call.name).toBe("importSealed");
    expect(call.args).toMatchObject({
      organization: ORGANIZATION,
      fromSystem: "github",
      keyVersion: 1,
      expiresAt: 1_900_000_000_000,
      refreshable: true,
      account: { id: "acc-1", name: "acme-owner" },
      reach: ["acme-org"],
      resources: [{ provider: "git-host", resourceType: "repository" }],
    });
    const sealed = String(call.args["sealed"]);
    expect(sealed).not.toContain("gho_superSecretHandoffToken123456");
    const opened = await openCredential(Option.some(TEST_KEY), { sealed, keyVersion: 1 }, JSON.stringify([ORGANIZATION, "github"]));
    expect(opened).toEqual({ plaintext: SECRET_BLOB });
  });

  test("passes pre-sealed credentials straight through to connection:importSealed", async () => {
    const sealed = await sealCredential(Option.some(TEST_KEY), SECRET_BLOB, JSON.stringify([ORGANIZATION, "github"]));
    if (typeof sealed === "string") throw new Error(sealed);
    const server = startHandoffApp({
      attached: [],
      exportMode: "importSealed",
      maybeAnswer: Option.none(),
    });
    const answer = await server.importHandoff({
      mount: "github",
      system: "github",
      account: { id: "acc-1", name: "acme-owner" },
      sealed: sealed.sealed,
      keyVersion: sealed.keyVersion,
      fromSystem: "github",
      expiresAt: NULL,
      refreshable: false,
    });
    expect(answer).toEqual({
      status: "imported",
      connectionId: "github:gh-imported",
    });
    expect(Option.getOrThrow(Array.head(server.calls)).args["sealed"]).toBe(sealed.sealed);
  });

  test("is idempotent and returns alreadyConnected without calling the connector when a connection already exists", async () => {
    const server = startHandoffApp({
      attached: [{ connection: "existing" }],
      exportMode: "import",
      maybeAnswer: Option.none(),
    });
    expect(
      await server.importHandoff({
        mount: "github",
        system: "github",
        account: { id: "acc-1", name: "acme-owner" },
        blob: SECRET_BLOB,
        expiresAt: NULL,
        refreshable: false,
      }),
    ).toEqual({ status: "alreadyConnected" });
    expect(server.calls).toEqual([]);
  });

  test("never leaks the credential when the connector refuses", async () => {
    const server = startHandoffApp({
      attached: [],
      exportMode: "import",
      maybeAnswer: Option.some({
        status: "refused",
        reason: `bad token ${SECRET_BLOB}`,
      }),
    });
    const answer = await server.importHandoff({
      mount: "github",
      system: "github",
      account: { id: "acc-1", name: "acme-owner" },
      blob: SECRET_BLOB,
      expiresAt: NULL,
      refreshable: false,
    });
    expect(answer).toEqual({
      status: "refused",
      reason: "Connector github refused importing the pending handoff connection.",
    });
    expect(JSON.stringify(answer)).not.toContain("gho_superSecretHandoffToken123456");
  });
});

const selfConnection = {
  status: "claimed",
  mount: "backendHostConvex",
  method: "deployment-key",
  reach: ["acme"],
  requested: [{ provider: "backend-host", resourceType: "server" }],
  blob: JSON.stringify({ "server-url": "https://configured.convex.cloud", "deploy-key": "prod:configured|test-only" }),
} as const;
const redactedSelfConnection = { ...selfConnection, blob: Redacted.make(selfConnection.blob) };

describe("deploy-time Convex self-connection", () => {
  const organization = "acme";
  const maybeComponent = Option.some("backendHostConvex");
  const deployment = (state: "absent" | "legacy" | "connected" | "account" | "empty" | "error" | "malformed" | "refused" | "echo") => {
    const calls: Array<Parameters<DeploymentAccess["call"]>[0]> = [];
    const claims: Array<string> = [];
    const logs: Array<{ logLevel: string; message: unknown }> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      logs.push({ logLevel, message });
    });
    const access: Pick<DeploymentAccess, "call"> = {
      *call(call) {
        calls.push(call);
        if (state === "absent") return yield* Effect.fail(new Error("Component not found"));
        if (call.name === "connection:forOrganization") {
          if (state === "connected") return [{ connection: "existing", method: "deployment-key" }];
          if (state === "account") return [{ connection: "personal", method: "convex-account" }];
          return [];
        }
        if (call.name === "connection:options") return state === "legacy" ? [] : [{ id: "deployment-key" }];
        if (call.name === "connection:connect") {
          if (state === "error") return yield* Effect.fail(new Error(`Rejected arguments: ${selfConnection.blob}`));
          if (state === "malformed") return { status: "unexpected", value: selfConnection.blob };
          if (state === "refused") return { status: "refused", reason: "connecting took too long", detail: selfConnection.blob };
          if (state === "echo") return { status: "refused", reason: "bad credential test-only" };
          state = "connected";
          return { status: "connected", connection: "new" };
        }
        return yield* Effect.fail(new Error("Unexpected admin call"));
      },
    };
    const handoff: IPendingConnectorHandoff = {
      ...NO_PENDING_HANDOFF,
      *claimConvexSelfConnection(input) {
        claims.push(input.organization);
        return Option.some(redactedSelfConnection);
      },
    };
    const deploy = () =>
      Effect.runPromise(
        pipe(
          Effect.gen(() => connectConvexSelf({ organization, access, handoff })),
          Effect.provide(Logger.layer([logger])),
        ),
      );
    return { calls, claims, deploy, logs };
  };

  test.each([
    { state: "error", why: "admin call failed: call_failed" },
    { state: "malformed", why: "unexpected response shape" },
    { state: "refused", why: "refused: connecting took too long" },
    { state: "echo", why: "refused: reason withheld" },
  ] as const)("continues with one credential-free warning when connection:connect returns $state", async ({ state, why }) => {
    const { deploy, logs } = deployment(state);
    await deploy();
    expect(JSON.stringify(logs)).not.toContain("test-only");
    expect(logs).toEqual([{ logLevel: "Warn", message: [`Could not connect the organization to its own Convex deployment (${why}). Continuing deploy.`] }]);
  });

  test.each([{ state: "absent" }, { state: "legacy" }, { state: "connected" }] as const)(
    "does not claim a key when the connector is $state",
    async ({ state }) => {
      const { calls, claims, deploy } = deployment(state);
      await deploy();
      expect(claims).toEqual([]);
      expect(calls.map(({ name }) => name)).toEqual(state === "legacy" ? ["connection:forOrganization", "connection:options"] : ["connection:forOrganization"]);
    },
  );

  test.each([{ state: "empty" }, { state: "account" }] as const)("connects once across two deploys starting with $state", async ({ state }) => {
    const { calls, claims, deploy, logs } = deployment(state);
    await deploy();
    await deploy();
    expect(logs).toEqual([]);
    expect(claims).toEqual([organization]);
    const inventory = { maybeComponent, name: "connection:forOrganization", args: { organization } };
    expect(calls).toEqual([
      inventory,
      { maybeComponent, name: "connection:options", args: {} },
      {
        maybeComponent,
        name: "connection:connect",
        args: { organization, method: "deployment-key", reach: [organization], requested: selfConnection.requested, blob: selfConnection.blob },
      },
      inventory,
    ]);
  });
});

describe("deploy-time pending git-host handoff orchestration", () => {
  const claimed: ClaimedConnectorHandoff = {
    maybeMount: Option.some("github"),
    system: "github",
    account: { id: "acc-1", name: "acme-owner" },
    maybeBlob: Option.some(Redacted.make(SECRET_BLOB)),
    maybeSealed: Option.none(),
    maybeExpiresAt: Option.none(),
    refreshable: false,
    reach: ["acme-org"],
    maybeOwner: Option.none(),
    resources: [{ provider: "git-host", resourceType: "repository" }],
  };

  test("claims and imports when git-host connector has no connection yet, matching mount first then system", async () => {
    const serverCalls: Array<{
      readonly name: string;
      readonly args: Readonly<Record<string, unknown>>;
    }> = [];
    const claimRequests: Array<unknown> = [];
    const handoff: IPendingConnectorHandoff = {
      ...NO_PENDING_HANDOFF,
      *claimGitHostHandoff(input) {
        claimRequests.push(input);
        return Option.some({ ...claimed, maybeMount: Option.some("githubSecondary") });
      },
    };
    const maybeResult = await Effect.runPromise(
      Effect.gen(() =>
        importPendingGitHostHandoff({
          organization: "acme",
          access: {
            *call(call) {
              serverCalls.push(call);
              if (call.name === "connectors:pendingGitHostHandoffTarget") {
                return {
                  status: "ready",
                  connectors: [
                    { mount: "githubPrimary", system: "github" },
                    { mount: "githubSecondary", system: "github" },
                  ],
                };
              }
              if (call.name === "connectors:importPendingHandoff") {
                return { status: "imported", connectionId: "githubSecondary:gh-1" };
              }
              return yield* Effect.fail(new Error(`unexpected ${call.name}`));
            },
          },
          handoff,
        }),
      ),
    );
    expect(maybeResult).toEqual(Option.some("githubSecondary:gh-1"));
    expect(claimRequests).toEqual([{ organization: "acme" }]);
    expect(serverCalls.map(({ name }) => name)).toEqual(["connectors:pendingGitHostHandoffTarget", "connectors:importPendingHandoff"]);
    expect(Option.getOrThrow(Array.get(serverCalls, 1)).args).toMatchObject({ mount: "githubSecondary", system: "github", blob: SECRET_BLOB });
  });

  test("falls back to matching by system when claimed mount is absent from ready connectors", async () => {
    const serverCalls: Array<{
      readonly name: string;
      readonly args: Readonly<Record<string, unknown>>;
    }> = [];
    const handoff: IPendingConnectorHandoff = {
      ...NO_PENDING_HANDOFF,
      *claimGitHostHandoff() {
        return Option.some({ ...claimed, maybeMount: Option.some("otherMount") });
      },
    };
    const maybeResult = await Effect.runPromise(
      Effect.gen(() =>
        importPendingGitHostHandoff({
          organization: "acme",
          access: {
            *call(call) {
              serverCalls.push(call);
              if (call.name === "connectors:pendingGitHostHandoffTarget") {
                return {
                  status: "ready",
                  connectors: [{ mount: "github", system: "github" }],
                };
              }
              if (call.name === "connectors:importPendingHandoff") {
                return { status: "imported", connectionId: "github:gh-fallback" };
              }
              return yield* Effect.fail(new Error(`unexpected ${call.name}`));
            },
          },
          handoff,
        }),
      ),
    );
    expect(maybeResult).toEqual(Option.some("github:gh-fallback"));
    expect(Option.getOrThrow(Array.get(serverCalls, 1)).args).toMatchObject({ mount: "github", system: "github" });
  });

  test("never contacts @jive-sh/server when git-host connector is already connected", async () => {
    let claimedCount = 0;
    const handoff: IPendingConnectorHandoff = {
      ...NO_PENDING_HANDOFF,
      *claimGitHostHandoff() {
        claimedCount += 1;
        return Option.some(claimed);
      },
    };
    const maybeResult = await Effect.runPromise(
      Effect.gen(() =>
        importPendingGitHostHandoff({
          organization: "acme",
          access: {
            *call() {
              return { status: "alreadyConnected" };
            },
          },
          handoff,
        }),
      ),
    );
    expect(maybeResult).toEqual(Option.none());
    expect(claimedCount).toBe(0);
  });

  test("JiveServerPendingConnectorHandoff signs in with pipeline OIDC, claims connection, marks deployed, and fails soft when endpoints are absent or refuse", async () => {
    let idTokenCalls = 0;
    const idTokens: IGitHubActionsIdTokens = {
      *idToken(audience) {
        idTokenCalls += 1;
        return Redacted.make(`oidc-for-${audience}`);
      },
    };

    const requests: Array<{
      readonly path: string;
      readonly auth: Option.Option<string>;
      readonly args: unknown;
    }> = [];
    let claimResponse: object = {
      status: "error",
      errorMessage: `Could not find public function for '${CLAIM_GIT_HOST_HANDOFF_ACTION}'.`,
    };
    let sessionSyncResponse: object = {
      status: "error",
      errorMessage: `Could not find public function for '${CLAIM_SESSION_SYNC_SETUP_ACTION}'.`,
    };
    let convexResponse: object = { status: "error", errorMessage: "Could not find public function for 'organizationHandoff:claimConvexSelfConnection'." };
    let markDeployedResponse: object = {
      status: "error",
      errorMessage: `Could not find public function for '${MARK_DEPLOYED_ACTION}'.`,
    };

    const RequestBody = Schema.Struct({
      path: Schema.String,
      args: Schema.Array(Schema.Unknown),
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const body = Schema.decodeUnknownSync(RequestBody)(await request.json());
        requests.push({
          path: body.path,
          auth: Option.fromNullOr(request.headers.get("authorization")),
          args: body.args,
        });
        if (body.path === "pipelineSessions:signIn") {
          return Response.json({
            status: "success",
            value: {
              status: "signedIn",
              sessionToken: "sess_pipeline_123",
              expiresAt: Date.now() + 60_000,
            },
          });
        }
        if (body.path === CLAIM_SESSION_SYNC_SETUP_ACTION) {
          return Response.json(sessionSyncResponse);
        }
        if (body.path === CLAIM_CONVEX_SELF_CONNECTION_ACTION) return Response.json(convexResponse);
        if (body.path === MARK_DEPLOYED_ACTION) {
          return Response.json(markDeployedResponse);
        }
        return Response.json(claimResponse);
      },
    });
    try {
      const client = new JiveServerPendingConnectorHandoff({
        serverUrl: server.url.origin,
        idTokens,
      });

      // 1. Missing claim endpoint -> fails soft with Option.none()
      expect(await Effect.runPromise(Effect.gen(() => client.claimGitHostHandoff({ organization: "acme" })))).toEqual(Option.none());

      // 2. Claim endpoint returns { status: "refused", reason } -> fails soft with Option.none()
      claimResponse = { status: "success", value: { status: "refused", reason: "No pending git-host connection is attached to acme." } };
      expect(await Effect.runPromise(Effect.gen(() => client.claimGitHostHandoff({ organization: "acme" })))).toEqual(Option.none());

      // 3. Claim endpoint returns exact @jive-sh/server claimed connection shape -> maps credential to redacted maybeBlob and mount to maybeMount
      claimResponse = {
        status: "success",
        value: {
          status: "claimed",
          connection: {
            organization: "acme",
            system: "github",
            mount: "github",
            packageName: "jive-connector-github",
            credential: SECRET_BLOB,
            expiresAt: NULL,
            refreshable: false,
            account: { id: "acc-1", name: "acme-owner" },
            reach: ["acme-org"],
            resources: [{ provider: "git-host", resourceType: "repository" }],
          },
        },
      };
      const maybeClaimed = await Effect.runPromise(Effect.gen(() => client.claimGitHostHandoff({ organization: "acme" })));
      expect(Option.isSome(maybeClaimed)).toBe(true);
      if (Option.isSome(maybeClaimed)) {
        expect(maybeClaimed.value.maybeMount).toEqual(Option.some("github"));
        expect(maybeClaimed.value.system).toBe("github");
        expect(Option.map(maybeClaimed.value.maybeBlob, Redacted.value)).toEqual(Option.some(SECRET_BLOB));
      }

      // 4. claimSessionSyncSetup fails soft when endpoint is absent or refuses, and decodes claimed setup with redacted secret
      expect(await Effect.runPromise(Effect.gen(() => client.claimSessionSyncSetup({ organization: "acme" })))).toEqual(Option.none());
      sessionSyncResponse = { status: "success", value: { status: "refused", reason: "already claimed" } };
      expect(await Effect.runPromise(Effect.gen(() => client.claimSessionSyncSetup({ organization: "acme" })))).toEqual(Option.none());
      sessionSyncResponse = {
        status: "success",
        value: {
          status: "claimed",
          organization: "acme",
          syncSecret: "jive_sync_claimed_secret_123",
          creatorAccountId: "acc_creator_1",
        },
      };
      const maybeSyncSetup = await Effect.runPromise(Effect.gen(() => client.claimSessionSyncSetup({ organization: "acme" })));
      expect(Option.isSome(maybeSyncSetup)).toBe(true);
      if (Option.isSome(maybeSyncSetup)) {
        expect(Redacted.value(maybeSyncSetup.value.sessionSyncSecret)).toBe("jive_sync_claimed_secret_123");
        expect(maybeSyncSetup.value.maybeCreatorAccountId).toEqual(Option.some("acc_creator_1"));
      }

      const claimConvex = () => Effect.runPromise(Effect.gen(() => client.claimConvexSelfConnection({ organization: "acme" })));
      expect(await claimConvex()).toEqual(Option.none());
      for (const status of ["unavailable", "refused"]) {
        convexResponse = { status: "success", value: { status, reason: "No deployment available." } };
        expect(await claimConvex()).toEqual(Option.none());
      }
      convexResponse = { status: "success", value: { ...selfConnection, mount: "anotherMount" } };
      expect(await claimConvex()).toEqual(Option.none());
      convexResponse = { status: "success", value: selfConnection };
      const result = Option.getOrThrow(await claimConvex());
      expect({ ...result, blob: Redacted.value(result.blob) }).toEqual(selfConnection);
      expect(Option.getOrThrow(Array.findFirst(requests, ({ path }) => path === "organizationHandoff:claimConvexSelfConnection")).args).toEqual([
        { sessionToken: "sess_pipeline_123", organizationName: "acme" },
      ]);

      // markOrganizationDeployed fails soft when endpoint is absent or refuses, and succeeds when recorded, reusing pipeline session
      await Effect.runPromise(Effect.gen(() => client.markOrganizationDeployed({ organization: "acme" })));
      markDeployedResponse = { status: "success", value: { status: "refused", reason: "not authorized" } };
      await Effect.runPromise(Effect.gen(() => client.markOrganizationDeployed({ organization: "acme" })));
      markDeployedResponse = {
        status: "success",
        value: {
          status: "recorded",
          organization: "acme",
          awaitingFirstDeploy: false,
          firstDeployedAt: 1_700_000_000_000,
        },
      };
      await Effect.runPromise(Effect.gen(() => client.markOrganizationDeployed({ organization: "acme" })));

      // Single pipelineSessions:signIn reused across all claim + markDeployed calls
      expect(idTokenCalls).toBe(1);
      expect(requests.filter(({ path }) => path === "pipelineSessions:signIn")).toHaveLength(1);
      expect(Option.getOrThrow(Array.head(requests.filter(({ path }) => path === CLAIM_GIT_HOST_HANDOFF_ACTION))).args).toEqual([
        {
          sessionToken: "sess_pipeline_123",
          organization: "acme",
        },
      ]);
      expect(Option.getOrThrow(Array.head(requests.filter(({ path }) => path === MARK_DEPLOYED_ACTION))).args).toEqual([
        {
          sessionToken: "sess_pipeline_123",
          organization: "acme",
        },
      ]);
    } finally {
      await server.stop(true);
    }
  });

  test.each([
    { status: "success", response: { status: "success", value: { status: "connected", connection: "deployment" } }, warnings: [] },
    {
      status: "error",
      response: { status: "error", errorMessage: selfConnection.blob, errorData: { code: selfConnection.blob } },
      warnings: [
        "Could not connect the organization to its own Convex deployment (admin call failed: backendHostConvex's connection:connect failed (Convex error)). Continuing deploy.",
      ],
    },
  ])("ConvexCliDeployer completes handoff, session sync and creator setup on Convex self-connection $status", async ({ response, warnings }) => {
    const logs: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") logs.push(String(message));
    });
    const adminPaths: Array<string> = [];
    const convexInvocations: Array<ReadonlyArray<string>> = [];
    const markedOrganizations: Array<string> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        const body = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String }))(await new Request(...args).json());
        adminPaths.push(body.path);
        if (body.path === "connection:forOrganization") return Response.json({ status: "success", value: [] });
        if (body.path === "connection:options") return Response.json({ status: "success", value: [{ id: "deployment-key" }] });
        if (body.path === "connection:connect") return Response.json(response);
        if (body.path === "connectors:pendingGitHostHandoffTarget") {
          return Response.json({
            status: "success",
            value: {
              status: "ready",
              connectors: [{ mount: "github", system: "github" }],
            },
          });
        }
        return Response.json({
          status: "success",
          value: { status: "imported", connectionId: "github:gh-1" },
        });
      },
      { preconnect: realFetch.preconnect },
    );
    try {
      const functionSpec = JSON.stringify({
        functions: [
          {
            identifier: "connectors.js:pendingGitHostHandoffTarget",
            functionType: "Query",
            visibility: { kind: "internal" },
          },
          {
            identifier: "connectors.js:importPendingHandoff",
            functionType: "Action",
            visibility: { kind: "internal" },
          },
          {
            identifier: "teams.js:bootstrapAdmin",
            functionType: "Mutation",
            visibility: { kind: "internal" },
          },
        ],
      });
      await Effect.runPromise(
        Effect.gen(function* () {
          const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") throw new Error("expected command");
              const args = command.args.map(String);
              convexInvocations.push(args);
              const [first = "", second = ""] = args;
              let answer = "";
              if (first === "env" && second === "list") answer = "CONNECTION_KEY";
              if (second === "connectors:serverEnvironment") answer = "[]";
              if (first === "function-spec") answer = functionSpec;
              return yield* realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(answer)})`]));
            }),
          );
          const deployer = new ConvexCliDeployer(
            {
              spawner,
              convex: "convex",
              cwd: process.cwd(),
              base: { PATH: "", HOME: "" },
            },
            {
              *claimGitHostHandoff() {
                return Option.some(claimed);
              },
              *claimConvexSelfConnection() {
                return Option.some(redactedSelfConnection);
              },
              *claimSessionSyncSetup() {
                return Option.some({
                  sessionSyncSecret: Redacted.make("jive_sync_first_deploy_secret"),
                  maybeCreatorAccountId: Option.some("acc_creator_1"),
                });
              },
              *markOrganizationDeployed({ organization }) {
                markedOrganizations.push(organization);
              },
            },
          );
          yield* Effect.gen(() =>
            deployer.deploy(
              {
                hosting: "managed",
                url: "https://configured.convex.cloud",
                deployKey: Redacted.make("test-only"),
              },
              {
                ...DEPLOY_SETUP_DEFAULTS,
                organization: "acme",
                githubOwner: { id: "1001", login: "acme-org" },
              },
            ),
          );
        }).pipe(Effect.provide(BunServices.layer), Effect.provide(Logger.layer([logger]))),
      );
      expect(logs).toEqual([...warnings]);
      expect(adminPaths).toEqual([
        "connectors:pendingGitHostHandoffTarget",
        "connectors:importPendingHandoff",
        "connection:forOrganization",
        "connection:options",
        "connection:connect",
      ]);
      expect(convexInvocations).toContainEqual(["env", "set", SESSION_SYNC_SECRET_VARIABLE]);
      expect(convexInvocations).toContainEqual(["run", "teams:bootstrapAdmin", JSON.stringify({ account: "acc_creator_1" })]);
      expect(markedOrganizations).toEqual(["acme"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
