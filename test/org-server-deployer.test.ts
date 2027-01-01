import { BunServices } from "@effect/platform-bun";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Array, Effect, Exit, Option, pipe, Predicate, Record, Redacted, Result, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEPLOY_SETUP_DEFAULTS, type DeploySetup } from "../src/deploy/convex-deployer";
import { NoIdToken, type IGitHubActionsIdTokens } from "../src/deploy/github-actions-id-token";
import {
  OFFLINE_PUSH_PLACEHOLDER_ADMIN_KEY,
  OFFLINE_PUSH_PLACEHOLDER_URL,
  ORG_SERVER_DEPLOYER_DEFAULTS,
  ORG_SERVER_DEPLOY_REQUEST_DEFAULTS,
  OrgServerDeployFailed,
  OrgServerDeployUnavailable,
  OrgServerDeployer,
  bundleOfflinePushRequest,
  sanitizeOrgDeployError,
} from "../src/deploy/org-server-deployer";
import { NO_PENDING_HANDOFF, type ClaimedConnectorHandoff, type ClaimedSessionSyncSetup, type IPendingConnectorHandoff } from "../src/deploy/pending-handoff";
import { CI_DEPLOY_FINALIZE_PATH, CI_DEPLOY_KEY_NOT_CONFIGURED_REASON, CI_DEPLOY_PUSH_PATH, CI_DEPLOY_UPLOAD_URL_PATH } from "../src/shared/organization-ci";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "org-server-deployer-unit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const TEST_ORG = "acme";
const TEST_CLOUD_URL = "https://happy-otter-123.convex.cloud";
const TEST_SITE_URL = "https://happy-otter-123.convex.site";
const TEST_OIDC_TOKEN = "eyJhbGciOiJSUzI1NiJ9.eyJhdWQiOiJqaXZlLW9yZ2FuaXphdGlvbjphY21lIn0.SuperSecretJwtSignature999";
const TEST_DEPLOY_SETUP: DeploySetup = {
  ...DEPLOY_SETUP_DEFAULTS,
  organization: TEST_ORG,
  githubOwner: { id: "1001", login: "acme-gh" },
};

const decodeJsonRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

const requestUrlOf = (input: string | URL | Request): string => {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
};

const mockFetchOf = (handler: (url: string, init: RequestInit) => Promise<Response>): typeof fetch => {
  const impl = (input: string | URL | Request, init: RequestInit = {}) => handler(requestUrlOf(input), init);
  return Object.assign(impl, { preconnect: globalThis.fetch.preconnect });
};

interface RecordedSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly maybeCwd: Option.Option<string>;
  readonly maybeEnv: Option.Option<Readonly<Record<string, string>>>;
  readonly maybeExtendEnv: Option.Option<boolean>;
  readonly maybeWritePushRequestPrefix: Option.Option<string>;
}

const flagValue = (args: ReadonlyArray<string>, flag: string): Option.Option<string> => {
  const index = args.indexOf(flag);
  return index >= 0 ? Array.get(args, index + 1) : Option.none();
};

interface FakeConvexSpawnerInput {
  readonly realSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly bundleText: string;
  readonly writeMode: "dotJson" | "exactPath" | "skipWrite";
  readonly exitCode: number;
  readonly stderr: string;
  readonly recorded: Array<RecordedSpawn>;
}

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly maybeAuthorization: Option.Option<string>;
  readonly maybeContentType: Option.Option<string>;
  readonly maybeRedirect: Option.Option<string>;
  readonly body: string;
}

const makeFakeConvexSpawner = (input: FakeConvexSpawnerInput) => {
  return ChildProcessSpawner.make((command) => {
    return Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        throw new Error("expected StandardCommand");
      }
      const args = command.args.map(String);
      const maybePrefix = flagValue(args, "--write-push-request");
      const decodeEnvEntry = (entry: string | Redacted.Redacted<string>): string => (Predicate.isString(entry) ? entry : Redacted.value(entry));
      const maybeRawEnv = Option.fromUndefinedOr(command.options.env);
      const maybeEnv = Option.map(maybeRawEnv, (env) => {
        const mapped = Record.map(env, (value) => Option.map(Option.fromUndefinedOr(value), decodeEnvEntry));
        return Record.getSomes(mapped);
      });
      input.recorded.push({
        command: command.command,
        args,
        maybeCwd: Option.fromUndefinedOr(command.options.cwd),
        maybeEnv,
        maybeExtendEnv: Option.fromUndefinedOr(command.options.extendEnv),
        maybeWritePushRequestPrefix: maybePrefix,
      });
      if (input.exitCode === 0 && Option.isSome(maybePrefix) && input.writeMode !== "skipWrite") {
        const target = input.writeMode === "dotJson" ? `${maybePrefix.value}.json` : maybePrefix.value;
        writeFileSync(target, input.bundleText, "utf8");
      }
      const errorScript = `process.stderr.write(${JSON.stringify(input.stderr)}); process.exitCode = ${input.exitCode};`;
      const script = input.exitCode === 0 ? "process.exitCode = 0;" : errorScript;
      return yield* input.realSpawner.spawn(ChildProcess.make(process.execPath, ["-e", script]));
    });
  });
};

const runWithRealSpawner = <A, E>(make: (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) => Effect.Effect<A, E>) => {
  const program = pipe(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return yield* make(spawner);
    }),
    Effect.provide(BunServices.layer),
  );
  return Effect.runPromise(program);
};

afterEach(() => {
  Reflect.deleteProperty(process.env, "JIVE_ORGANIZATION_HTTP_URL");
});

describe("sanitizeOrgDeployError", () => {
  test("redacts OIDC JWTs, JWT segments, deploy secrets, and Convex deploy key patterns", () => {
    const connectSecret = "npm_superSecretConnectValue888";
    const syncSecret = "sync_superSecretValue777";
    const raw = [
      `token=${TEST_OIDC_TOKEN}`,
      "sig=SuperSecretJwtSignature999",
      `connect=${connectSecret}`,
      `sync=${syncSecret}`,
      "key=prod:acme-123|secretSegment456789",
      "otherJwt=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJvdGhlciJ9.AnotherSecretSig1234",
    ].join(" ");
    const cleaned = sanitizeOrgDeployError(raw, [TEST_OIDC_TOKEN, connectSecret, syncSecret]);
    expect(cleaned).not.toContain(TEST_OIDC_TOKEN);
    expect(cleaned).not.toContain("SuperSecretJwtSignature999");
    expect(cleaned).not.toContain(connectSecret);
    expect(cleaned).not.toContain(syncSecret);
    expect(cleaned).not.toContain("prod:acme-123|secretSegment456789");
    expect(cleaned).not.toContain("AnotherSecretSig1234");
    expect(cleaned).toContain("[REDACTED]");
  });
});

describe("bundleOfflinePushRequest", () => {
  test("runs convex deploy offline with placeholder URL/adminKey, clean env, reads .json output, and cleans up temp dir", async () => {
    const root = mkdtempSync(join(scratch, "declarative-org-"));
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export default {};\n");
    writeFileSync(join(root, "dist", "convex.json"), '{"functions":"convex"}\n');

    const recorded: Array<RecordedSpawn> = [];
    const expectedBundle = JSON.stringify({ adminKey: OFFLINE_PUSH_PLACEHOLDER_ADMIN_KEY, appDefinition: { modules: [] } });
    const bundleJson = await runWithRealSpawner((realSpawner) => {
      const spawner = makeFakeConvexSpawner({
        realSpawner,
        bundleText: expectedBundle,
        writeMode: "dotJson",
        exitCode: 0,
        stderr: "",
        recorded,
      });
      return bundleOfflinePushRequest({
        spawner,
        convex: "/fake/node_modules/.bin/convex",
        cwd: root,
        base: { PATH: "/usr/bin", HOME: "/tmp/home" },
      });
    });

    expect(bundleJson).toBe(expectedBundle);
    expect(recorded).toHaveLength(1);
    const spawn = Option.getOrThrow(Array.get(recorded, 0));
    expect(spawn.command).toBe("/fake/node_modules/.bin/convex");
    expect(spawn.maybeCwd).toEqual(Option.some(join(root, "dist")));
    expect(spawn.maybeExtendEnv).toEqual(Option.some(false));
    expect(spawn.maybeEnv).toEqual(Option.some({ PATH: "/usr/bin", HOME: "/tmp/home", CONVEX_DEPLOYMENT: "" }));
    expect(spawn.args).toContain("deploy");
    expect(spawn.args).toContain("--yes");
    expect(spawn.args).toContain("--push-all-modules");
    expect(flagValue(spawn.args, "--url")).toEqual(Option.some(OFFLINE_PUSH_PLACEHOLDER_URL));
    expect(flagValue(spawn.args, "--admin-key")).toEqual(Option.some(OFFLINE_PUSH_PLACEHOLDER_ADMIN_KEY));
    expect(flagValue(spawn.args, "--typecheck")).toEqual(Option.some("disable"));
    expect(flagValue(spawn.args, "--codegen")).toEqual(Option.some("disable"));
    const prefix = Option.getOrThrow(spawn.maybeWritePushRequestPrefix);
    expect(existsSync(dirname(prefix))).toBe(false);
  });

  test("cleans up temp dir and fails cleanly on CLI error, missing output file, or invalid JSON", async () => {
    const root = mkdtempSync(join(scratch, "legacy-org-"));
    writeFileSync(join(root, "convex.json"), '{"functions":"convex"}\n');

    for (const scenario of [
      {
        name: "non-zero exit",
        writeMode: "dotJson" as const,
        exitCode: 1,
        stderr: "esbuild syntax error",
        bundleText: "{}",
        expectedError: "esbuild syntax error",
      },
      {
        name: "missing file",
        writeMode: "skipWrite" as const,
        exitCode: 0,
        stderr: "",
        bundleText: "{}",
        expectedError: "did not write a push request file",
      },
      {
        name: "non-object JSON",
        writeMode: "dotJson" as const,
        exitCode: 0,
        stderr: "",
        bundleText: "[1,2,3]",
        expectedError: "unreadable push request JSON",
      },
      {
        name: "invalid JSON",
        writeMode: "dotJson" as const,
        exitCode: 0,
        stderr: "",
        bundleText: "{broken",
        expectedError: "unreadable push request JSON",
      },
    ]) {
      const recorded: Array<RecordedSpawn> = [];
      const error = await runWithRealSpawner((realSpawner) => {
        const spawner = makeFakeConvexSpawner({
          realSpawner,
          bundleText: scenario.bundleText,
          writeMode: scenario.writeMode,
          exitCode: scenario.exitCode,
          stderr: scenario.stderr,
          recorded,
        });
        return Effect.flip(bundleOfflinePushRequest({ spawner, convex: "/fake/convex", cwd: root, base: { PATH: "/usr/bin", HOME: "/tmp/home" } }));
      });
      expect(error.message).toContain(scenario.expectedError);
      const prefix = Option.getOrThrow(Option.getOrThrow(Array.get(recorded, 0)).maybeWritePushRequestPrefix);
      expect(existsSync(dirname(prefix))).toBe(false);
    }
  });
});

describe("OrgServerDeployer", () => {
  const makeOrgRoot = (prefix: string): string => {
    const root = mkdtempSync(join(scratch, prefix));
    writeFileSync(join(root, "convex.json"), '{"functions":"convex"}\n');
    return root;
  };

  test("executes full keyless flow: OIDC -> upload-url -> offline bundle -> storage POST (no Auth) -> push -> finalize -> markDeployed", async () => {
    const root = makeOrgRoot("happy-flow-");
    const audiences: Array<string> = [];
    const idTokens: IGitHubActionsIdTokens = {
      *idToken(audience: string) {
        audiences.push(audience);
        return Redacted.make(TEST_OIDC_TOKEN);
      },
    };
    const handoffCalls: Array<string> = [];
    const pendingHandoff: IPendingConnectorHandoff = {
      *claimSessionSyncSetup({ organization }) {
        handoffCalls.push(`claimSessionSyncSetup:${organization}`);
        const claimed: ClaimedSessionSyncSetup = {
          sessionSyncSecret: Redacted.make("sync-secret-abc"),
          maybeCreatorAccountId: Option.some("acct-creator-1"),
        };
        return Option.some(claimed);
      },
      *claimGitHostHandoff({ organization }) {
        handoffCalls.push(`claimGitHostHandoff:${organization}`);
        const claimed: ClaimedConnectorHandoff = {
          maybeMount: Option.some("github"),
          system: "github",
          account: { id: "1001", name: "Acme" },
          maybeBlob: Option.some(Redacted.make("gho_handoff_secret_123")),
          maybeSealed: Option.none(),
          maybeExpiresAt: Option.some(1_900_000_000),
          refreshable: false,
          reach: ["acme"],
          maybeOwner: Option.some("acme-gh"),
          resources: [{ provider: "git-host", resourceType: "repository" }],
        };
        return Option.some(claimed);
      },
      *claimConvexSelfConnection({ organization }) {
        handoffCalls.push(`claimConvexSelfConnection:${organization}`);
        return Option.none();
      },
      *markOrganizationDeployed({ organization }) {
        handoffCalls.push(`markOrganizationDeployed:${organization}`);
      },
    };

    const recorded: Array<RecordedSpawn> = [];
    let uploadUrlSpawnCount = -1;
    let storageUploadSpawnCount = -1;
    const requests: Array<RecordedRequest> = [];
    const storageUploadUrl = "https://happy-otter-123.convex.cloud/api/storage/upload?token=upload-tok-1";
    const expectedBundle = JSON.stringify({ appDefinition: { modules: [{ path: "http.js" }] } });

    const fetchFn = mockFetchOf(async (url, init) => {
      const headers = Option.match(Option.fromUndefinedOr(init.headers), {
        onNone: () => new Headers(),
        onSome: (value) => new Headers(value),
      });
      const rawBody = Option.match(Option.fromNullishOr(init.body), {
        onNone: () => "",
        onSome: (value) => {
          if (typeof value === "string") return value;
          return value instanceof Uint8Array ? new TextDecoder().decode(value) : "";
        },
      });
      requests.push({
        url,
        method: Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET"),
        maybeAuthorization: Option.fromNullOr(headers.get("Authorization")),
        maybeContentType: Option.fromNullOr(headers.get("Content-Type")),
        maybeRedirect: Option.fromUndefinedOr(init.redirect),
        body: rawBody,
      });
      if (url === `${TEST_SITE_URL}${CI_DEPLOY_UPLOAD_URL_PATH}`) {
        uploadUrlSpawnCount = recorded.length;
        return Response.json({ status: "ready", uploadUrl: storageUploadUrl });
      }
      if (url === storageUploadUrl) {
        storageUploadSpawnCount = recorded.length;
        return Response.json({ storageId: "kg2storageid123" });
      }
      if (url === `${TEST_SITE_URL}${CI_DEPLOY_PUSH_PATH}`) {
        return Response.json({ status: "pushed", dryRun: false, changedComponents: 1, addedModules: 2, removedModules: 0 });
      }
      if (url === `${TEST_SITE_URL}${CI_DEPLOY_FINALIZE_PATH}`) {
        return Response.json({ status: "finalized", warnings: [], readback: { connectors: 1, workflows: 1, computeLauncher: false } });
      }
      return new Response("unexpected route", { status: 404 });
    });

    const setup: DeploySetup = {
      ...TEST_DEPLOY_SETUP,
      connect: [{ mount: "npm", reach: ["acme"], value: Redacted.make("npm_token_secret_456") }],
      setupResources: [
        {
          name: "mirrors",
          provider: "compute",
          resourceType: "filesystem",
          id: "builders/mirrors",
          connector: Option.some("digitalocean.c1"),
          dependsOn: [],
          setup: { resources: {}, args: { sizeGib: 50 } },
        },
      ],
      bindings: [
        {
          workflow: "review",
          resource: "fs",
          immutableId: Option.none(),
          provider: Option.some("compute"),
          type: Option.some("filesystem"),
          connection: "computeDigitalOcean:c1",
          instance: "builders/mirrors",
        },
      ],
      setupBindings: [{ workflow: "review", resource: "fs", name: "mirrors" }],
    };

    const deployed = await runWithRealSpawner((realSpawner) => {
      const deployer = new OrgServerDeployer({
        ...ORG_SERVER_DEPLOYER_DEFAULTS,
        spawner: makeFakeConvexSpawner({
          realSpawner,
          bundleText: expectedBundle,
          writeMode: "dotJson",
          exitCode: 0,
          stderr: "",
          recorded,
        }),
        convex: "/fake/convex",
        cwd: root,
        base: { PATH: "/usr/bin", HOME: "/tmp/home" },
        idTokens,
        pendingHandoff,
        fetchFn,
      });
      const deployRequest = {
        ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS,
        url: TEST_CLOUD_URL,
        setup,
        maybeMessage: Option.some("deploy sha deadbeef"),
      };
      return Effect.gen(() => deployer.deploy(deployRequest));
    });

    expect(uploadUrlSpawnCount).toBe(0);
    expect(storageUploadSpawnCount).toBe(1);
    expect(audiences).toEqual([`jive-organization:${TEST_ORG}`]);
    expect(handoffCalls).toEqual([`claimSessionSyncSetup:${TEST_ORG}`, `claimGitHostHandoff:${TEST_ORG}`, `markOrganizationDeployed:${TEST_ORG}`]);
    expect(handoffCalls).not.toContain(`claimConvexSelfConnection:${TEST_ORG}`);

    expect(deployed).toEqual({
      url: TEST_CLOUD_URL,
      httpOrigin: TEST_SITE_URL,
      push: { status: "pushed", dryRun: false, changedComponents: 1, addedModules: 2, removedModules: 0 },
      maybeFinalize: Option.some({
        status: "finalized",
        warnings: [],
        readback: { connectors: 1, workflows: 1, computeLauncher: false },
      }),
    });

    expect(requests.map(({ url, method }) => `${method} ${url}`)).toEqual([
      `POST ${TEST_SITE_URL}${CI_DEPLOY_UPLOAD_URL_PATH}`,
      `POST ${storageUploadUrl}`,
      `POST ${TEST_SITE_URL}${CI_DEPLOY_PUSH_PATH}`,
      `POST ${TEST_SITE_URL}${CI_DEPLOY_FINALIZE_PATH}`,
    ]);
    for (const req of requests) {
      expect(req.maybeRedirect).toEqual(Option.some("error"));
      expect(req.maybeContentType).toEqual(Option.some("application/json"));
    }

    const uploadUrlReq = Option.getOrThrow(Array.get(requests, 0));
    const storageReq = Option.getOrThrow(Array.get(requests, 1));
    const pushReq = Option.getOrThrow(Array.get(requests, 2));
    const finalizeReq = Option.getOrThrow(Array.get(requests, 3));

    expect(uploadUrlReq.maybeAuthorization).toEqual(Option.some(`Bearer ${TEST_OIDC_TOKEN}`));
    expect(uploadUrlReq.body).toBe("{}");

    // Pre-signed storage upload MUST NOT receive the OIDC bearer token.
    expect(storageReq.maybeAuthorization).toEqual(Option.none());
    expect(storageReq.body).toBe(expectedBundle);

    expect(pushReq.maybeAuthorization).toEqual(Option.some(`Bearer ${TEST_OIDC_TOKEN}`));
    expect(decodeJsonRecord(pushReq.body)).toEqual({
      storageId: "kg2storageid123",
      dryRun: false,
      message: "deploy sha deadbeef",
    });

    expect(finalizeReq.maybeAuthorization).toEqual(Option.some(`Bearer ${TEST_OIDC_TOKEN}`));
    const finalizePayload = decodeJsonRecord(finalizeReq.body);
    expect(Object.hasOwn(finalizePayload, "verifiedRepository")).toBe(false);
    expect(Object.hasOwn(finalizePayload, "deployKey")).toBe(false);
    expect(Object.hasOwn(finalizePayload, "adminKey")).toBe(false);
    expect(finalizePayload).toEqual({
      sessionSyncSecret: "sync-secret-abc",
      creatorAccountId: "acct-creator-1",
      connect: [{ mount: "npm", reach: ["acme"], value: "npm_token_secret_456" }],
      pendingGitHostHandoff: {
        mount: "github",
        system: "github",
        account: { id: "1001", name: "Acme" },
        blob: "gho_handoff_secret_123",
        expiresAt: 1_900_000_000,
        refreshable: false,
        reach: ["acme"],
        owner: "acme-gh",
        resources: [{ provider: "git-host", resourceType: "repository" }],
      },
      setupResources: [
        {
          name: "mirrors",
          provider: "compute",
          resourceType: "filesystem",
          id: "builders/mirrors",
          connector: "digitalocean.c1",
          dependsOn: [],
          setup: { resources: {}, args: { sizeGib: 50 } },
        },
      ],
      bindings: [
        {
          workflow: "review",
          resource: "fs",
          provider: "compute",
          type: "filesystem",
          connection: "computeDigitalOcean:c1",
          instance: "builders/mirrors",
        },
      ],
      setupBindings: [{ workflow: "review", resource: "fs", name: "mirrors" }],
    });
  });

  test("dryRun skips /ci/deploy/finalize and markOrganizationDeployed, and omits empty message", async () => {
    const root = makeOrgRoot("dry-run-");
    const calledUrls: Array<string> = [];
    let pushBody = "";
    let marked = false;
    const idTokens: IGitHubActionsIdTokens = {
      *idToken() {
        return Redacted.make(TEST_OIDC_TOKEN);
      },
    };
    const pendingHandoff: IPendingConnectorHandoff = {
      ...NO_PENDING_HANDOFF,
      *markOrganizationDeployed() {
        marked = true;
      },
    };
    const fetchFn = mockFetchOf(async (url, init) => {
      calledUrls.push(url);
      if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
        return Response.json({ status: "ready", uploadUrl: "https://happy-otter-123.convex.cloud/api/storage/upload?token=t" });
      }
      if (url.includes("/api/storage/upload")) {
        return Response.json({ storageId: "kg2dryrun" });
      }
      if (url.endsWith(CI_DEPLOY_PUSH_PATH)) {
        pushBody = Option.match(Option.fromNullishOr(init.body), {
          onNone: () => "",
          onSome: (value) => (typeof value === "string" ? value : ""),
        });
        return Response.json({ status: "pushed", dryRun: true, changedComponents: 0, addedModules: 0, removedModules: 0 });
      }
      throw new Error(`unexpected call to ${url}`);
    });

    const recorded: Array<RecordedSpawn> = [];
    const result = await runWithRealSpawner((realSpawner) => {
      const deployer = new OrgServerDeployer({
        ...ORG_SERVER_DEPLOYER_DEFAULTS,
        spawner: makeFakeConvexSpawner({
          realSpawner,
          bundleText: JSON.stringify({ appDefinition: {} }),
          writeMode: "dotJson",
          exitCode: 0,
          stderr: "",
          recorded,
        }),
        convex: "/fake/convex",
        cwd: root,
        base: { PATH: "/usr/bin", HOME: "/tmp/home" },
        idTokens,
        pendingHandoff,
        fetchFn,
      });
      const deployRequest = {
        url: TEST_CLOUD_URL,
        setup: TEST_DEPLOY_SETUP,
        dryRun: true,
        maybeMessage: Option.some(""),
      };
      return Effect.gen(() => deployer.deploy(deployRequest));
    });

    expect(result.push.dryRun).toBe(true);
    expect(result.maybeFinalize).toEqual(Option.none());
    expect(marked).toBe(false);
    expect(decodeJsonRecord(pushBody)).toEqual({ storageId: "kg2dryrun", dryRun: true });
    expect(calledUrls).not.toContain(`${TEST_SITE_URL}${CI_DEPLOY_FINALIZE_PATH}`);
  });

  test("honors explicit maybeHttpOrigin and JIVE_ORGANIZATION_HTTP_URL overrides for self-hosted/local servers", async () => {
    const root = makeOrgRoot("origin-override-");
    const idTokens: IGitHubActionsIdTokens = {
      *idToken() {
        return Redacted.make(TEST_OIDC_TOKEN);
      },
    };
    const seenOrigins: Array<string> = [];
    const fetchFn = mockFetchOf(async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === CI_DEPLOY_UPLOAD_URL_PATH) {
        seenOrigins.push(parsed.origin);
        return Response.json({ status: "ready", uploadUrl: "http://127.0.0.1:41000/api/storage/upload?token=local" });
      }
      if (parsed.pathname === "/api/storage/upload") return Response.json({ storageId: "kg2local" });
      if (parsed.pathname === CI_DEPLOY_PUSH_PATH) {
        return Response.json({ status: "pushed", dryRun: true, changedComponents: 0, addedModules: 0, removedModules: 0 });
      }
      return new Response("unexpected", { status: 404 });
    });

    const recorded: Array<RecordedSpawn> = [];
    await runWithRealSpawner((realSpawner) => {
      const deployer = new OrgServerDeployer({
        ...ORG_SERVER_DEPLOYER_DEFAULTS,
        spawner: makeFakeConvexSpawner({
          realSpawner,
          bundleText: "{}",
          writeMode: "dotJson",
          exitCode: 0,
          stderr: "",
          recorded,
        }),
        convex: "/fake/convex",
        cwd: root,
        base: { PATH: "/usr/bin", HOME: "/tmp/home" },
        idTokens,
        fetchFn,
        maybeHttpOrigin: Option.some("http://127.0.0.1:41001"),
      });
      const deployRequest = {
        url: "http://127.0.0.1:41000",
        setup: TEST_DEPLOY_SETUP,
        dryRun: true,
        maybeMessage: Option.none(),
      };
      return Effect.gen(() => deployer.deploy(deployRequest));
    });

    process.env["JIVE_ORGANIZATION_HTTP_URL"] = "https://http.globex.example";
    await runWithRealSpawner((realSpawner) => {
      const deployer = new OrgServerDeployer({
        ...ORG_SERVER_DEPLOYER_DEFAULTS,
        spawner: makeFakeConvexSpawner({
          realSpawner,
          bundleText: "{}",
          writeMode: "dotJson",
          exitCode: 0,
          stderr: "",
          recorded,
        }),
        convex: "/fake/convex",
        cwd: root,
        base: { PATH: "/usr/bin", HOME: "/tmp/home" },
        idTokens,
        fetchFn,
      });
      const deployRequest = {
        url: "https://convex.globex.example",
        setup: TEST_DEPLOY_SETUP,
        dryRun: true,
        maybeMessage: Option.none(),
      };
      return Effect.gen(() => deployer.deploy(deployRequest));
    });

    expect(seenOrigins).toEqual(["http://127.0.0.1:41001", "https://http.globex.example"]);
  });

  test("surfaces OIDC gate refusals, rejects unsafe uploadUrl, and never leaks OIDC token or deploy secrets in errors", async () => {
    const root = makeOrgRoot("security-checks-");
    const npmSecret = "npm_secretCredentialValue999";
    const idTokens: IGitHubActionsIdTokens = {
      *idToken() {
        return Redacted.make(TEST_OIDC_TOKEN);
      },
    };
    const recorded: Array<RecordedSpawn> = [];

    const runWithFetch = (fetchFn: typeof fetch) => {
      return runWithRealSpawner((realSpawner) => {
        const deployer = new OrgServerDeployer({
          ...ORG_SERVER_DEPLOYER_DEFAULTS,
          spawner: makeFakeConvexSpawner({
            realSpawner,
            bundleText: "{}",
            writeMode: "dotJson",
            exitCode: 0,
            stderr: "",
            recorded,
          }),
          convex: "/fake/convex",
          cwd: root,
          base: { PATH: "/usr/bin", HOME: "/tmp/home" },
          idTokens,
          fetchFn,
        });
        const deployRequest = {
          ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS,
          url: TEST_CLOUD_URL,
          setup: { ...TEST_DEPLOY_SETUP, connect: [{ mount: "npm", reach: ["acme"], value: Redacted.make(npmSecret) }] },
        };
        return Effect.result(Effect.gen(() => deployer.deploy(deployRequest)));
      });
    };

    // 1. 403 refusal from /ci/deploy/upload-url surfaces reason and sanitizes echoed token/key.
    const refusedReason = `wrong repo for ${TEST_OIDC_TOKEN} and prod:acme-1|leakedKey123456`;
    const refusedFetch = mockFetchOf(async () => Response.json({ status: "refused", reason: refusedReason }, { status: 403 }));
    const refusedResult = await runWithFetch(refusedFetch);
    expect(Result.isFailure(refusedResult)).toBe(true);
    const refusedMsg = Result.isFailure(refusedResult) ? refusedResult.failure.message : "";
    expect(refusedMsg).toContain("POST /ci/deploy/upload-url refused (HTTP 403)");
    expect(refusedMsg).toContain("wrong repo");
    expect(refusedMsg).not.toContain(TEST_OIDC_TOKEN);
    expect(refusedMsg).not.toContain("SuperSecretJwtSignature999");
    expect(refusedMsg).not.toContain("prod:acme-1|leakedKey123456");

    // 2. Rejects non-https non-loopback uploadUrl without contacting it.
    let contactedEvil = false;
    const unsafeUploadFetch = mockFetchOf(async (url) => {
      if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
        return Response.json({ status: "ready", uploadUrl: "http://evil.example/upload" });
      }
      contactedEvil = true;
      return Response.json({ storageId: "should-not-happen" });
    });
    const unsafeUploadResult = await runWithFetch(unsafeUploadFetch);
    expect(Result.isFailure(unsafeUploadResult)).toBe(true);
    expect(contactedEvil).toBe(false);
    expect(Result.isFailure(unsafeUploadResult) ? unsafeUploadResult.failure.message : "").toContain("https: or a loopback http:");

    // 3. Finalize HTTP 500 echoing connect secret never leaks connect secret.
    const leakyFinalizeFetch = mockFetchOf(async (url) => {
      if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
        return Response.json({ status: "ready", uploadUrl: "https://happy-otter-123.convex.cloud/api/storage/upload?token=t" });
      }
      if (url.includes("/api/storage/upload")) return Response.json({ storageId: "kg2leak" });
      if (url.endsWith(CI_DEPLOY_PUSH_PATH)) {
        return Response.json({ status: "pushed", dryRun: false, changedComponents: 1, addedModules: 1, removedModules: 0 });
      }
      return new Response(`finalize failed with ${npmSecret} and ${TEST_OIDC_TOKEN}`, { status: 500 });
    });
    const leakyFinalizeResult = await runWithFetch(leakyFinalizeFetch);
    expect(Result.isFailure(leakyFinalizeResult)).toBe(true);
    const leakyMsg = Result.isFailure(leakyFinalizeResult) ? leakyFinalizeResult.failure.message : "";
    expect(leakyMsg).toContain("POST /ci/deploy/finalize failed with HTTP 500");
    expect(leakyMsg).not.toContain(npmSecret);
    expect(leakyMsg).not.toContain(TEST_OIDC_TOKEN);
    expect(leakyMsg).toContain("[REDACTED]");
  });

  test("fails before bundling when GitHub Actions OIDC token is unavailable", async () => {
    const root = makeOrgRoot("no-oidc-");
    const recorded: Array<RecordedSpawn> = [];
    const exit = await runWithRealSpawner((realSpawner) => {
      const deployer = new OrgServerDeployer({
        ...ORG_SERVER_DEPLOYER_DEFAULTS,
        spawner: makeFakeConvexSpawner({
          realSpawner,
          bundleText: "{}",
          writeMode: "dotJson",
          exitCode: 0,
          stderr: "",
          recorded,
        }),
        convex: "/fake/convex",
        cwd: root,
        base: { PATH: "/usr/bin", HOME: "/tmp/home" },
        idTokens: {
          *idToken(audience: string) {
            return yield* Effect.fail(new NoIdToken({ audience, cause: "not in GitHub Actions" }));
          },
        },
      });
      return Effect.exit(Effect.gen(() => deployer.deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: TEST_CLOUD_URL, setup: TEST_DEPLOY_SETUP })));
    });
    expect(Exit.isFailure(exit)).toBe(true);
    expect(recorded).toHaveLength(0);
  });

  test("probes upload-url before bundling and classifies 404 and structured deploy-key-not-configured refusals as OrgServerDeployUnavailable", async () => {
    const root = makeOrgRoot("unavailable-checks-");
    const idTokens: IGitHubActionsIdTokens = {
      *idToken() {
        return Redacted.make(TEST_OIDC_TOKEN);
      },
    };
    const runScenario = async (fetchFn: typeof fetch) => {
      const recorded: Array<RecordedSpawn> = [];
      const outcome = await runWithRealSpawner((realSpawner) => {
        const deployer = new OrgServerDeployer({
          ...ORG_SERVER_DEPLOYER_DEFAULTS,
          spawner: makeFakeConvexSpawner({
            realSpawner,
            bundleText: "{}",
            writeMode: "dotJson",
            exitCode: 0,
            stderr: "",
            recorded,
          }),
          convex: "/fake/convex",
          cwd: root,
          base: { PATH: "/usr/bin", HOME: "/tmp/home" },
          idTokens,
          fetchFn,
        });
        return Effect.result(Effect.gen(() => deployer.deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: TEST_CLOUD_URL, setup: TEST_DEPLOY_SETUP })));
      });
      return { outcome, recorded };
    };

    const notFound = await runScenario(mockFetchOf(async () => new Response("Not Found", { status: 404 })));
    expect(Result.isFailure(notFound.outcome)).toBe(true);
    expect(
      Result.isFailure(notFound.outcome) &&
        notFound.outcome.failure instanceof OrgServerDeployUnavailable &&
        notFound.outcome.failure.reason === "endpoint-not-found",
    ).toBe(true);
    expect(notFound.recorded).toHaveLength(0);

    for (const status of [200, 503]) {
      const uploadUrlRefused = await runScenario(
        mockFetchOf(async () => Response.json({ status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON }, { status })),
      );
      expect(
        Result.isFailure(uploadUrlRefused.outcome) &&
          uploadUrlRefused.outcome.failure instanceof OrgServerDeployUnavailable &&
          uploadUrlRefused.outcome.failure.reason === CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
      ).toBe(true);
      expect(uploadUrlRefused.recorded).toHaveLength(0);

      const pushRefused = await runScenario(
        mockFetchOf(async (url) => {
          if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
            return Response.json({ status: "ready", uploadUrl: "https://happy-otter-123.convex.cloud/api/storage/upload?token=t" });
          }
          if (url.includes("/api/storage/upload")) return Response.json({ storageId: "kg2missingkey" });
          return Response.json({ status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON }, { status });
        }),
      );
      expect(
        Result.isFailure(pushRefused.outcome) &&
          pushRefused.outcome.failure instanceof OrgServerDeployUnavailable &&
          pushRefused.outcome.failure.reason === CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
      ).toBe(true);
      expect(pushRefused.recorded).toHaveLength(1);

      const finalizeRefused = await runScenario(
        mockFetchOf(async (url) => {
          if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
            return Response.json({ status: "ready", uploadUrl: "https://happy-otter-123.convex.cloud/api/storage/upload?token=t" });
          }
          if (url.includes("/api/storage/upload")) return Response.json({ storageId: "kg2finalizekey" });
          if (url.endsWith(CI_DEPLOY_PUSH_PATH)) {
            return Response.json({ status: "pushed", dryRun: false, changedComponents: 1, addedModules: 1, removedModules: 0 });
          }
          return Response.json({ status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON }, { status });
        }),
      );
      expect(
        Result.isFailure(finalizeRefused.outcome) &&
          finalizeRefused.outcome.failure instanceof OrgServerDeployUnavailable &&
          finalizeRefused.outcome.failure.reason === CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
      ).toBe(true);
      expect(finalizeRefused.recorded).toHaveLength(1);
    }
  });

  test("fails with OrgServerDeployFailed on HTTP 500 Server Error, text-only key errors, and other refusals across all routes", async () => {
    const root = makeOrgRoot("failed-checks-");
    const idTokens: IGitHubActionsIdTokens = {
      *idToken() {
        return Redacted.make(TEST_OIDC_TOKEN);
      },
    };
    const runScenario = async (fetchFn: typeof fetch) => {
      const recorded: Array<RecordedSpawn> = [];
      const outcome = await runWithRealSpawner((realSpawner) => {
        const deployer = new OrgServerDeployer({
          ...ORG_SERVER_DEPLOYER_DEFAULTS,
          spawner: makeFakeConvexSpawner({
            realSpawner,
            bundleText: "{}",
            writeMode: "dotJson",
            exitCode: 0,
            stderr: "",
            recorded,
          }),
          convex: "/fake/convex",
          cwd: root,
          base: { PATH: "/usr/bin", HOME: "/tmp/home" },
          idTokens,
          fetchFn,
        });
        return Effect.result(Effect.gen(() => deployer.deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: TEST_CLOUD_URL, setup: TEST_DEPLOY_SETUP })));
      });
      return { outcome, recorded };
    };

    const forbidden = await runScenario(mockFetchOf(async () => Response.json({ status: "refused", reason: "wrong repo" }, { status: 403 })));
    expect(Result.isFailure(forbidden.outcome) && forbidden.outcome.failure instanceof OrgServerDeployFailed).toBe(true);
    expect(forbidden.recorded).toHaveLength(0);

    const otherRefusal = await runScenario(mockFetchOf(async () => Response.json({ status: "refused", reason: "maintenance" }, { status: 200 })));
    expect(Result.isFailure(otherRefusal.outcome) && otherRefusal.outcome.failure instanceof OrgServerDeployFailed).toBe(true);
    expect(otherRefusal.recorded).toHaveLength(0);

    // Production Convex redacts thrown errors to "Server Error"; we also never match on error text substrings.
    for (const body of ["Server Error", "ORGANIZATION_DEPLOY_KEY is not configured on this server."]) {
      const uploadUrl500 = await runScenario(mockFetchOf(async () => new Response(body, { status: 500 })));
      expect(Result.isFailure(uploadUrl500.outcome) && uploadUrl500.outcome.failure instanceof OrgServerDeployFailed).toBe(true);
      expect(uploadUrl500.recorded).toHaveLength(0);

      const push500 = await runScenario(
        mockFetchOf(async (url) => {
          if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
            return Response.json({ status: "ready", uploadUrl: "https://happy-otter-123.convex.cloud/api/storage/upload?token=t" });
          }
          if (url.includes("/api/storage/upload")) return Response.json({ storageId: "kg2servererr" });
          return new Response(body, { status: 500 });
        }),
      );
      expect(Result.isFailure(push500.outcome) && push500.outcome.failure instanceof OrgServerDeployFailed).toBe(true);

      const finalize500 = await runScenario(
        mockFetchOf(async (url) => {
          if (url.endsWith(CI_DEPLOY_UPLOAD_URL_PATH)) {
            return Response.json({ status: "ready", uploadUrl: "https://happy-otter-123.convex.cloud/api/storage/upload?token=t" });
          }
          if (url.includes("/api/storage/upload")) return Response.json({ storageId: "kg2finalizeerr" });
          if (url.endsWith(CI_DEPLOY_PUSH_PATH)) {
            return Response.json({ status: "pushed", dryRun: false, changedComponents: 1, addedModules: 1, removedModules: 0 });
          }
          return new Response(body, { status: 500 });
        }),
      );
      expect(Result.isFailure(finalize500.outcome) && finalize500.outcome.failure instanceof OrgServerDeployFailed).toBe(true);
    }
  });
});
