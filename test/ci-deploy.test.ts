import { brotliDecompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  defineSchema,
  httpRouter,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  type DefaultFunctionArgs,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Result, Schema, Struct } from "effect";
import {
  CI_DEPLOY_FINALIZE_PATH,
  CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
  CI_DEPLOY_PUSH_PATH,
  CI_DEPLOY_UPLOAD_URL_PATH,
  CONNECTION_KEY_VARIABLE,
  ORGANIZATION_DEPLOY_KEY_VARIABLE,
  PROTECTED_DEPLOY_ENV_VARS,
  ciDeployFunctions,
  ciDeployHttpOperations,
  hasConfiguredOrganizationDeployKey,
  resolveLoopbackCloudOrigin,
  sanitizeDeployError,
  updateLoopbackEnvironmentVariables,
  type CiDeployFunctionsInput,
} from "../app/ci-deploy/index";
import { EXECUTE_DEPLOY2_PUSH_DEFAULTS, ciDeployPushFunctions, defaultBrotliCompress, executeDeploy2Push } from "../app/ci-deploy/node";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE } from "../app/ci-gate/claims";
import { CI_HTTP_DEFAULTS, installCiHttp } from "../app/ci-gate/http";
import { pendingHandoffImportValidator } from "../app/connectors/handoff";
import { SESSION_SYNC_SECRET_VARIABLE } from "../app/session-sync/index";
import { CONVEX_SELF_MOUNT, DEPLOYMENT_KEY_METHOD } from "../src/shared/convex-self";
import { COMPUTE_LAUNCHER_MODULE, type ExpectedComputeLauncher } from "../src/shared/readback";
import { SOURCE_REPOSITORY_VARIABLE } from "../src/shared/source-repository";
import { GITHUB_OWNER_ID, NULL, ORGANIZATION, buildJob, deployJob } from "./callers";
import { WITH_GITHUB } from "./github-pipeline";

const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const [own, another] = await Promise.all([crypto.subtle.generateKey(RSA, true, ["sign", "verify"]), crypto.subtle.generateKey(RSA, true, ["sign", "verify"])]);
const KID = "key-ci-deploy";
const PUBLIC = { ...(await crypto.subtle.exportKey("jwk", own.publicKey)), kid: KID, alg: "RS256", use: "sig" };
const NOW = Math.floor(Date.now() / 1000);
const JWT_HEADER = { alg: "RS256", kid: KID, typ: "JWT" };

const encodeBase64Url = (text: string): string => Buffer.from(text).toString("base64url");
const signJwt = async (key: CryptoKey, header: object, claims: object): Promise<string> => {
  const unsigned = `${encodeBase64Url(JSON.stringify(header))}.${encodeBase64Url(JSON.stringify(claims))}`;
  const sig = Buffer.from(await crypto.subtle.sign(RSA.name, key, new TextEncoder().encode(unsigned))).toString("base64url");
  return `${unsigned}.${sig}`;
};
const claimsOf = ({ issuer, subject, ...rest }: typeof buildJob) => ({
  ...rest,
  iss: issuer,
  sub: subject,
  aud: `jive-organization:${ORGANIZATION}`,
  exp: NOW + 300,
});
const DEPLOY_CLAIMS = claimsOf(deployJob);
const BUILD_CLAIMS = claimsOf(buildJob);
const SIBLING_CLAIMS = {
  ...DEPLOY_CLAIMS,
  sub: "repo:jive-sh/sibling:environment:Production",
  repository_id: "99",
  repository: "jive-sh/sibling",
  workflow_ref: "jive-sh/sibling/.github/workflows/pipeline.yml@refs/heads/main",
};

const TEST_CLOUD_ORIGIN = "https://acme-org.convex.cloud";
const TEST_DEPLOY_KEY = "prod:acme-org-123|superSecretKeySegment999";

const EnvChangeRequestSchema = Schema.Struct({
  changes: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
});
const decodeEnvChangeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(EnvChangeRequestSchema));
const decodeJsonRecord = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));

const mockFetchOf = (handler: (url: string, init: RequestInit) => Promise<Response>): typeof fetch =>
  Object.assign(
    (input: string | URL | Request, init: RequestInit = {}) => handler(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init),
    { preconnect: globalThis.fetch.preconnect },
  );

const ENV_KEYS: ReadonlyArray<string> = [
  ORGANIZATION_DEPLOY_KEY_VARIABLE,
  "CONVEX_CLOUD_URL",
  CONNECTION_KEY_VARIABLE,
  SESSION_SYNC_SECRET_VARIABLE,
  GITHUB_OWNER_ID_VARIABLE,
  GITHUB_OWNER_LOGIN_VARIABLE,
  SOURCE_REPOSITORY_ID_VARIABLE,
  SOURCE_REPOSITORY_VARIABLE,
];

const snapshotEnv = (): ReadonlyMap<string, Option.Option<string>> => new Map(ENV_KEYS.map((key) => [key, Option.fromUndefinedOr(process.env[key])]));

const restoreEnv = (snapshot: ReadonlyMap<string, Option.Option<string>>): boolean => {
  for (const [key, maybeValue] of snapshot) {
    if (Option.isSome(maybeValue)) {
      process.env[key] = maybeValue.value;
    } else {
      Reflect.deleteProperty(process.env, key);
    }
  }
  return true;
};

describe("sanitizeDeployError", () => {
  test("redacts the exact deploy key, long pipe-delimited segments, and Convex key patterns", () => {
    const raw = `Error with ${TEST_DEPLOY_KEY}, segment superSecretKeySegment999, prefix prod:acme-org-123, and another dev:other-app|abcd12345678 and preview:pr-1|xyz987654321`;
    const cleaned = sanitizeDeployError(raw, Option.some(TEST_DEPLOY_KEY));
    expect(cleaned).not.toContain(TEST_DEPLOY_KEY);
    expect(cleaned).not.toContain("superSecretKeySegment999");
    expect(cleaned).not.toContain("prod:acme-org-123");
    expect(cleaned).not.toContain("dev:other-app|abcd12345678");
    expect(cleaned).not.toContain("preview:pr-1|xyz987654321");
    expect(cleaned).toContain("[REDACTED]");
  });

  test("redacts Convex key patterns even when maybeDeployKey is none and preserves short segments", () => {
    const cleaned = sanitizeDeployError("token ok and prod:live-app|secretValue12345 failed", Option.none());
    expect(cleaned).toBe("token ok and [REDACTED] failed");
    const shortSegKey = sanitizeDeployError("ok part failed because abc|superLongSecret99 leaked", Option.some("abc|superLongSecret99"));
    expect(shortSegKey).toBe("ok part failed because [REDACTED] leaked");
    expect(shortSegKey).toContain("ok part");
  });
});

describe("hasConfiguredOrganizationDeployKey", () => {
  test("returns true only when ORGANIZATION_DEPLOY_KEY is a non-blank string", () => {
    expect(hasConfiguredOrganizationDeployKey({})).toBe(false);
    expect(hasConfiguredOrganizationDeployKey({ [ORGANIZATION_DEPLOY_KEY_VARIABLE]: "" })).toBe(false);
    expect(hasConfiguredOrganizationDeployKey({ [ORGANIZATION_DEPLOY_KEY_VARIABLE]: "   " })).toBe(false);
    expect(hasConfiguredOrganizationDeployKey({ [ORGANIZATION_DEPLOY_KEY_VARIABLE]: 123 })).toBe(false);
    expect(hasConfiguredOrganizationDeployKey({ [ORGANIZATION_DEPLOY_KEY_VARIABLE]: TEST_DEPLOY_KEY })).toBe(true);
    expect(hasConfiguredOrganizationDeployKey({ [ORGANIZATION_DEPLOY_KEY_VARIABLE]: `  ${TEST_DEPLOY_KEY}  ` })).toBe(true);
  });
});

describe("resolveLoopbackCloudOrigin", () => {
  test("accepts bare https origins and loopback http origins, stripping trailing slash", () => {
    expect(resolveLoopbackCloudOrigin({ CONVEX_CLOUD_URL: "https://acme-org.convex.cloud" })).toEqual(Result.succeed("https://acme-org.convex.cloud"));
    expect(resolveLoopbackCloudOrigin({ CONVEX_CLOUD_URL: "https://acme-org.convex.cloud/" })).toEqual(Result.succeed("https://acme-org.convex.cloud"));
    expect(resolveLoopbackCloudOrigin({ CONVEX_CLOUD_URL: "http://127.0.0.1:3210/" })).toEqual(Result.succeed("http://127.0.0.1:3210"));
    expect(resolveLoopbackCloudOrigin({ CONVEX_CLOUD_URL: "http://localhost:3210" })).toEqual(Result.succeed("http://localhost:3210"));
    expect(resolveLoopbackCloudOrigin({ CONVEX_CLOUD_URL: "http://[::1]:3210/" })).toEqual(Result.succeed("http://[::1]:3210"));
  });

  test.each([
    { name: "missing variable", env: {} },
    { name: "blank string", env: { CONVEX_CLOUD_URL: "   " } },
    { name: "non-string", env: { CONVEX_CLOUD_URL: 123 } },
    { name: "invalid URL", env: { CONVEX_CLOUD_URL: "not-a-url" } },
    { name: "non-loopback http", env: { CONVEX_CLOUD_URL: "http://acme-org.convex.cloud" } },
    { name: "userinfo", env: { CONVEX_CLOUD_URL: "https://user:pass@acme-org.convex.cloud" } },
    { name: "path", env: { CONVEX_CLOUD_URL: "https://acme-org.convex.cloud/api" } },
    { name: "query", env: { CONVEX_CLOUD_URL: "https://acme-org.convex.cloud/?a=1" } },
    { name: "fragment", env: { CONVEX_CLOUD_URL: "https://acme-org.convex.cloud/#top" } },
  ])("refuses $name", ({ env }) => {
    expect(Result.isFailure(resolveLoopbackCloudOrigin(env))).toBe(true);
  });
});

describe("executeDeploy2Push", () => {
  const toBytes = (body: BodyInit): Uint8Array => {
    if (body instanceof Uint8Array) return body;
    if (typeof body === "string") return new TextEncoder().encode(body);
    throw new Error("unexpected body type");
  };

  test("Brotli-compresses start_push & finish_push, overwrites adminKey, forces forCodegen: false, polls wait_for_schema, sets redirect: error", async () => {
    const requests: Array<{
      readonly url: string;
      readonly authorization: string;
      readonly contentEncoding: string;
      readonly redirect: string;
      readonly payload: Readonly<Record<string, unknown>>;
    }> = [];
    let waitCalls = 0;

    const fetchFn = mockFetchOf(async (url, init) => {
      const headers = Option.match(Option.fromUndefinedOr(init.headers), {
        onNone: () => new Headers(),
        onSome: (value) => new Headers(value),
      });
      const encoding = Option.getOrElse(Option.fromNullOr(headers.get("Content-Encoding")), () => "");
      const body = Option.getOrThrow(Option.fromNullishOr(init.body));
      const rawJson = encoding === "br" ? brotliDecompressSync(toBytes(body)).toString("utf8") : new TextDecoder().decode(toBytes(body));
      requests.push({
        url,
        authorization: Option.getOrElse(Option.fromNullOr(headers.get("Authorization")), () => ""),
        contentEncoding: encoding,
        redirect: Option.getOrElse(Option.fromUndefinedOr(init.redirect), () => ""),
        payload: decodeJsonRecord(rawJson),
      });
      if (url.endsWith("/api/deploy2/start_push")) {
        return Response.json({ schemaChange: { allocatedComponentIds: {}, schemaIds: { app: "s1" } }, token: "push-1" });
      }
      if (url.endsWith("/api/deploy2/wait_for_schema")) {
        waitCalls += 1;
        return Response.json(waitCalls === 1 ? { type: "inProgress" } : { type: "complete" });
      }
      if (url.endsWith("/api/deploy2/finish_push")) {
        return Response.json({
          componentDiffs: {
            app: { added: ["ciDeploy.js", "http.js"], removed: ["old.js"] },
            github: { added: ["index.js"], removed: [] },
          },
        });
      }
      return new Response("unexpected", { status: 404 });
    });

    let sleeps = 0;
    const result = await executeDeploy2Push({
      ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
      cloudOrigin: TEST_CLOUD_ORIGIN,
      deployKey: TEST_DEPLOY_KEY,
      rawBundleJson: JSON.stringify({ adminKey: "attacker-key", forCodegen: true, dryRun: true, appDefinition: { modules: [] } }),
      dryRun: false,
      maybeMessage: Option.some("deploy commit abc"),
      fetchFn,
      compressFn: defaultBrotliCompress,
      sleepFn: () => {
        sleeps += 1;
        return Promise.resolve(true);
      },
      nowFn: () => 10_000,
      schemaTimeoutMs: 30_000,
    });

    expect(result).toEqual({
      status: "pushed",
      dryRun: false,
      changedComponents: 2,
      addedModules: 3,
      removedModules: 1,
    });
    expect(sleeps).toBe(1);
    expect(requests.map(({ url }) => url)).toEqual([
      `${TEST_CLOUD_ORIGIN}/api/deploy2/start_push`,
      `${TEST_CLOUD_ORIGIN}/api/deploy2/wait_for_schema`,
      `${TEST_CLOUD_ORIGIN}/api/deploy2/wait_for_schema`,
      `${TEST_CLOUD_ORIGIN}/api/deploy2/finish_push`,
    ]);
    for (const req of requests) {
      expect(req.authorization).toBe(`Convex ${TEST_DEPLOY_KEY}`);
      expect(req.redirect).toBe("error");
    }
    const startReq = Option.getOrThrow(Array.get(requests, 0));
    const waitReq = Option.getOrThrow(Array.get(requests, 1));
    const finishReq = Option.getOrThrow(Array.get(requests, 3));
    expect(startReq.contentEncoding).toBe("br");
    expect(startReq.payload).toEqual({
      adminKey: TEST_DEPLOY_KEY,
      forCodegen: false,
      dryRun: false,
      appDefinition: { modules: [] },
    });
    expect(waitReq.contentEncoding).toBe("");
    expect(waitReq.payload).toEqual({
      adminKey: TEST_DEPLOY_KEY,
      schemaChange: { allocatedComponentIds: {}, schemaIds: { app: "s1" } },
      timeoutMs: 10_000,
    });
    expect(finishReq.contentEncoding).toBe("br");
    expect(finishReq.payload).toEqual({
      adminKey: TEST_DEPLOY_KEY,
      startPush: { schemaChange: { allocatedComponentIds: {}, schemaIds: { app: "s1" } }, token: "push-1" },
      dryRun: false,
      message: "deploy commit abc",
    });
  });

  test("omits message field in finish_push when maybeMessage is none", async () => {
    let finishPayload: Readonly<Record<string, unknown>> = {};
    const fetchFn = mockFetchOf(async (url, init) => {
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: { schemaIds: {} } });
      if (url.endsWith("/api/deploy2/wait_for_schema")) return Response.json({ type: "complete" });
      const body = Option.getOrThrow(Option.fromNullishOr(init.body));
      finishPayload = decodeJsonRecord(brotliDecompressSync(toBytes(body)).toString("utf8"));
      return Response.json({});
    });

    await executeDeploy2Push({
      ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
      cloudOrigin: TEST_CLOUD_ORIGIN,
      deployKey: TEST_DEPLOY_KEY,
      rawBundleJson: JSON.stringify({ appDefinition: {} }),
      dryRun: false,
      maybeMessage: Option.none(),
      fetchFn,
      sleepFn: () => Promise.resolve(true),
      nowFn: () => 0,
      schemaTimeoutMs: 5_000,
    });
    expect(Object.hasOwn(finishPayload, "message")).toBe(false);
  });

  test("counts added and removed modules from nested componentDiffs.*.moduleDiff returned by Convex deploy2", async () => {
    const fetchFn = mockFetchOf(async (url) => {
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: { schemaIds: {} } });
      if (url.endsWith("/api/deploy2/wait_for_schema")) return Response.json({ type: "complete" });
      return Response.json({
        authDiff: { added: [], removed: [] },
        definitionDiffs: {},
        componentDiffs: {
          "": {
            diffType: { type: "modify" },
            moduleDiff: { added: ["version.js", "http.js"], removed: ["legacy.js"] },
          },
        },
      });
    });

    const result = await executeDeploy2Push({
      ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
      cloudOrigin: TEST_CLOUD_ORIGIN,
      deployKey: TEST_DEPLOY_KEY,
      rawBundleJson: JSON.stringify({ appDefinition: {} }),
      dryRun: false,
      maybeMessage: Option.none(),
      fetchFn,
      sleepFn: () => Promise.resolve(true),
      nowFn: () => 0,
      schemaTimeoutMs: 5_000,
    });
    expect(result).toEqual({
      status: "pushed",
      dryRun: false,
      changedComponents: 1,
      addedModules: 2,
      removedModules: 1,
    });
  });

  test("skips finish_push when dryRun is true", async () => {
    const calledUrls: Array<string> = [];
    const fetchFn = mockFetchOf(async (url) => {
      calledUrls.push(url);
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: { schemaIds: {} } });
      if (url.endsWith("/api/deploy2/wait_for_schema")) return Response.json({ type: "complete" });
      throw new Error("finish_push must not be called on dryRun");
    });

    const result = await executeDeploy2Push({
      ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
      cloudOrigin: TEST_CLOUD_ORIGIN,
      deployKey: TEST_DEPLOY_KEY,
      rawBundleJson: JSON.stringify({ appDefinition: {} }),
      dryRun: true,
      maybeMessage: Option.none(),
      fetchFn,
      sleepFn: () => Promise.resolve(true),
      nowFn: () => 0,
      schemaTimeoutMs: 5_000,
    });
    expect(result).toEqual({ status: "pushed", dryRun: true, changedComponents: 0, addedModules: 0, removedModules: 0 });
    expect(calledUrls).toEqual([`${TEST_CLOUD_ORIGIN}/api/deploy2/start_push`, `${TEST_CLOUD_ORIGIN}/api/deploy2/wait_for_schema`]);
  });

  test("fails cleanly on wait_for_schema failed, raceDetected, timeout, non-object JSON, and never echoes deployKey", async () => {
    for (const badJson of ["not-json", "[]", "null", '"hello"', "42"]) {
      await expect(
        executeDeploy2Push({
          ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
          cloudOrigin: TEST_CLOUD_ORIGIN,
          deployKey: TEST_DEPLOY_KEY,
          rawBundleJson: badJson,
          dryRun: false,
          maybeMessage: Option.none(),
          fetchFn: mockFetchOf(() => Promise.reject(new Error("should not fetch"))),
          sleepFn: () => Promise.resolve(true),
          nowFn: () => 0,
          schemaTimeoutMs: 5_000,
        }),
      ).rejects.toThrow("Deploy bundle");
    }

    const failedFetch = mockFetchOf(async (url) => {
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: {} });
      return Response.json({ type: "failed", error: `bad index with ${TEST_DEPLOY_KEY}` });
    });
    let failedMessage = "";
    try {
      await executeDeploy2Push({
        ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
        cloudOrigin: TEST_CLOUD_ORIGIN,
        deployKey: TEST_DEPLOY_KEY,
        rawBundleJson: "{}",
        dryRun: false,
        maybeMessage: Option.none(),
        fetchFn: failedFetch,
        sleepFn: () => Promise.resolve(true),
        nowFn: () => 0,
        schemaTimeoutMs: 5_000,
      });
    } catch (error) {
      failedMessage = error instanceof Error ? error.message : String(error);
    }
    expect(failedMessage).toContain("schema validation failed");
    expect(failedMessage).toContain("[REDACTED]");
    expect(failedMessage).not.toContain(TEST_DEPLOY_KEY);
    expect(failedMessage).not.toContain("superSecretKeySegment999");

    const raceFetch = mockFetchOf(async (url) => {
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: {} });
      return Response.json({ type: "raceDetected" });
    });
    await expect(
      executeDeploy2Push({
        ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
        cloudOrigin: TEST_CLOUD_ORIGIN,
        deployKey: TEST_DEPLOY_KEY,
        rawBundleJson: "{}",
        dryRun: false,
        maybeMessage: Option.none(),
        fetchFn: raceFetch,
        sleepFn: () => Promise.resolve(true),
        nowFn: () => 0,
        schemaTimeoutMs: 5_000,
      }),
    ).rejects.toThrow("raceDetected");

    let tick = 0;
    const timeoutFetch = mockFetchOf(async (url) => {
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: {} });
      tick += 6_000;
      return Response.json({ type: "inProgress" });
    });
    await expect(
      executeDeploy2Push({
        ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
        cloudOrigin: TEST_CLOUD_ORIGIN,
        deployKey: TEST_DEPLOY_KEY,
        rawBundleJson: "{}",
        dryRun: false,
        maybeMessage: Option.none(),
        fetchFn: timeoutFetch,
        sleepFn: () => Promise.resolve(true),
        nowFn: () => tick,
        schemaTimeoutMs: 5_000,
      }),
    ).rejects.toThrow("Timed out waiting for Convex schema validation");

    const leakyHttpErrorFetch = mockFetchOf(async () => new Response(`Upstream rejected ${TEST_DEPLOY_KEY}`, { status: 500 }));
    let httpErrorMessage = "";
    try {
      await executeDeploy2Push({
        ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
        cloudOrigin: TEST_CLOUD_ORIGIN,
        deployKey: TEST_DEPLOY_KEY,
        rawBundleJson: "{}",
        dryRun: false,
        maybeMessage: Option.none(),
        fetchFn: leakyHttpErrorFetch,
        sleepFn: () => Promise.resolve(true),
        nowFn: () => 0,
        schemaTimeoutMs: 5_000,
      });
    } catch (error) {
      httpErrorMessage = error instanceof Error ? error.message : String(error);
    }
    expect(httpErrorMessage).toContain("HTTP 500");
    expect(httpErrorMessage).toContain("[REDACTED]");
    expect(httpErrorMessage).not.toContain(TEST_DEPLOY_KEY);
    expect(httpErrorMessage).not.toContain("superSecretKeySegment999");
  });
});

describe("ciDeployPushFunctions storage lifecycle", () => {
  const saved = snapshotEnv();
  afterEach(() => restoreEnv(saved));

  test("deletes uploaded bundle from storage on both success and failure", async () => {
    process.env[ORGANIZATION_DEPLOY_KEY_VARIABLE] = TEST_DEPLOY_KEY;
    process.env["CONVEX_CLOUD_URL"] = TEST_CLOUD_ORIGIN;

    const okFetch = mockFetchOf(async (url) => {
      if (url.endsWith("/api/deploy2/start_push")) return Response.json({ schemaChange: {} });
      if (url.endsWith("/api/deploy2/wait_for_schema")) return Response.json({ type: "complete" });
      return Response.json({ added: ["a.js"], removed: [] });
    });
    const appOk = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/ciDeployNode.ts": () =>
        Promise.resolve(
          ciDeployPushFunctions({
            ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
            fetchFn: okFetch,
            sleepFn: () => Promise.resolve(true),
          }),
        ),
    });
    const storageIdOk = await appOk.run((ctx) => ctx.storage.store(new Blob([JSON.stringify({ appDefinition: {} })])));
    const pushRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("ciDeployNode:push");
    const pushed = await appOk.action(pushRef, { storageId: storageIdOk, dryRun: false });
    expect(pushed).toEqual({ status: "pushed", dryRun: false, changedComponents: 1, addedModules: 1, removedModules: 0 });
    expect(Option.fromNullOr(await appOk.run((ctx) => ctx.storage.get(storageIdOk)))).toEqual(Option.none());

    const failFetch = mockFetchOf(async () => new Response("boom", { status: 502 }));
    const appFail = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/ciDeployNode.ts": () =>
        Promise.resolve(
          ciDeployPushFunctions({
            ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
            fetchFn: failFetch,
            sleepFn: () => Promise.resolve(true),
          }),
        ),
    });
    const storageIdFail = await appFail.run((ctx) => ctx.storage.store(new Blob([JSON.stringify({ appDefinition: {} })])));
    await expect(appFail.action(pushRef, { storageId: storageIdFail, dryRun: false })).rejects.toThrow("HTTP 502");
    expect(Option.fromNullOr(await appFail.run((ctx) => ctx.storage.get(storageIdFail)))).toEqual(Option.none());
  });

  test("returns structured deploy-key-not-configured refusal and deletes uploaded bundle when ORGANIZATION_DEPLOY_KEY is unset or blank", async () => {
    process.env["CONVEX_CLOUD_URL"] = TEST_CLOUD_ORIGIN;
    let fetchCalls = 0;
    const neverFetch = mockFetchOf(async () => {
      fetchCalls += 1;
      return Response.json({});
    });
    const pushRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("ciDeployNode:push");

    for (const maybeConfigured of [Option.none<string>(), Option.some("   ")]) {
      if (Option.isSome(maybeConfigured)) {
        process.env[ORGANIZATION_DEPLOY_KEY_VARIABLE] = maybeConfigured.value;
      } else {
        Reflect.deleteProperty(process.env, ORGANIZATION_DEPLOY_KEY_VARIABLE);
      }
      const app = convexTest(defineSchema({}), {
        "./convex/_generated/api.ts": () => Promise.resolve({}),
        "./convex/ciDeployNode.ts": () =>
          Promise.resolve(
            ciDeployPushFunctions({
              ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
              fetchFn: neverFetch,
              sleepFn: () => Promise.resolve(true),
            }),
          ),
      });
      const storageId = await app.run((ctx) => ctx.storage.store(new Blob([JSON.stringify({ appDefinition: {} })])));
      const result = await app.action(pushRef, { storageId, dryRun: false });
      expect(result).toEqual({ status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON });
      expect(Option.fromNullOr(await app.run((ctx) => ctx.storage.get(storageId)))).toEqual(Option.none());
    }
    expect(fetchCalls).toBe(0);
  });
});

describe("updateLoopbackEnvironmentVariables", () => {
  test.each([...PROTECTED_DEPLOY_ENV_VARS])("refuses protected variable %s before making any network request", async (protectedName) => {
    let fetchCalls = 0;
    const fetchFn = mockFetchOf(async () => {
      fetchCalls += 1;
      return Response.json({});
    });
    await expect(
      updateLoopbackEnvironmentVariables({
        cloudOrigin: TEST_CLOUD_ORIGIN,
        deployKey: TEST_DEPLOY_KEY,
        changes: [
          { name: "SAFE_VAR", value: "ok" },
          { name: protectedName, value: "hijack" },
        ],
        fetchFn,
      }),
    ).rejects.toThrow(`Refusing to modify protected deployment environment variable ${protectedName}`);
    expect(fetchCalls).toBe(0);
  });

  test("posts non-protected changes with Authorization, redirect: error, and sanitizes errors", async () => {
    const seen: Array<{ readonly url: string; readonly redirect: string; readonly auth: string; readonly body: string }> = [];
    const okFetch = mockFetchOf(async (url, init) => {
      const headers = Option.match(Option.fromUndefinedOr(init.headers), {
        onNone: () => new Headers(),
        onSome: (value) => new Headers(value),
      });
      const maybeBody = Option.filter(Option.fromNullishOr(init.body), (value): value is string => typeof value === "string");
      seen.push({
        url,
        redirect: Option.getOrElse(Option.fromUndefinedOr(init.redirect), () => ""),
        auth: Option.getOrElse(Option.fromNullOr(headers.get("Authorization")), () => ""),
        body: Option.getOrElse(maybeBody, () => ""),
      });
      return Response.json({});
    });
    const updated = await updateLoopbackEnvironmentVariables({
      cloudOrigin: TEST_CLOUD_ORIGIN,
      deployKey: TEST_DEPLOY_KEY,
      changes: [{ name: "WORKER_REPORT_URL", value: "https://acme.convex.site/report" }],
      fetchFn: okFetch,
    });
    expect(updated).toEqual(["WORKER_REPORT_URL"]);
    expect(seen).toEqual([
      {
        url: `${TEST_CLOUD_ORIGIN}/api/update_environment_variables`,
        redirect: "error",
        auth: `Convex ${TEST_DEPLOY_KEY}`,
        body: JSON.stringify({ changes: [{ name: "WORKER_REPORT_URL", value: "https://acme.convex.site/report" }] }),
      },
    ]);

    const leakyFetch = mockFetchOf(async () => new Response(`bad key ${TEST_DEPLOY_KEY}`, { status: 401 }));
    let message = "";
    try {
      await updateLoopbackEnvironmentVariables({
        cloudOrigin: TEST_CLOUD_ORIGIN,
        deployKey: TEST_DEPLOY_KEY,
        changes: [{ name: "WORKER_REPORT_URL", value: "https://acme.convex.site/report" }],
        fetchFn: leakyFetch,
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain(TEST_DEPLOY_KEY);
    expect(message).not.toContain("superSecretKeySegment999");
  });
});

describe("ciDeployHttpOperations OIDC gating via installCiHttp", () => {
  const realFetch = globalThis.fetch;
  const saved = snapshotEnv();

  beforeEach(() => {
    process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = deployJob.repository_id;
    process.env[ORGANIZATION_DEPLOY_KEY_VARIABLE] = TEST_DEPLOY_KEY;
    globalThis.fetch = mockFetchOf(async () => Response.json({ keys: [PUBLIC] }));
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    restoreEnv(saved);
  });

  const startHttp = () => {
    const pushCalls: Array<unknown> = [];
    const finalizeCalls: Array<unknown> = [];
    const http = httpRouter();
    installCiHttp(http, {
      ...CI_HTTP_DEFAULTS,
      organization: ORGANIZATION,
      installed: WITH_GITHUB,
      operations: ciDeployHttpOperations(),
    });
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/http.ts": () => Promise.resolve({ default: http }),
      "./convex/ciDeployNode.ts": () =>
        Promise.resolve({
          push: internalActionGeneric({
            args: { storageId: v.string(), dryRun: v.boolean(), message: v.optional(v.string()) },
            handler: async (_ctx, args) => {
              pushCalls.push(args);
              return { status: "pushed", dryRun: args.dryRun, changedComponents: 1, addedModules: 2, removedModules: 0 };
            },
          }),
        }),
      "./convex/ciDeploy.ts": () =>
        Promise.resolve({
          finalize: internalActionGeneric({
            args: {
              sessionSyncSecret: v.optional(v.string()),
              creatorAccountId: v.optional(v.string()),
              verifiedRepository: v.string(),
            },
            handler: async (_ctx, args) => {
              finalizeCalls.push(args);
              return { status: "finalized", warnings: [], readback: { connectors: 1, workflows: 0, computeLauncher: false } };
            },
          }),
        }),
    });
    const post = async (path: string, auth: string, body: string) => {
      const response = await app.fetch(path, {
        method: "POST",
        headers: auth === "" ? {} : { Authorization: auth },
        body,
      });
      const decoded: unknown = await response.json();
      return { status: response.status, body: decoded };
    };
    return { pushCalls, finalizeCalls, post };
  };

  test("allows exact recorded repository on all 3 deploy routes and injects verifiedRepository from OIDC", async () => {
    const { pushCalls, finalizeCalls, post } = startHttp();
    const auth = `Bearer ${await signJwt(own.privateKey, JWT_HEADER, DEPLOY_CLAIMS)}`;

    const uploadRes = await post(CI_DEPLOY_UPLOAD_URL_PATH, auth, "{}");
    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body).toMatchObject({ status: "ready", uploadUrl: expect.any(String) });

    const pushRes = await post(CI_DEPLOY_PUSH_PATH, auth, JSON.stringify({ storageId: "kg2123", dryRun: true, message: "release" }));
    expect(pushRes.status).toBe(200);
    expect(pushRes.body).toEqual({ status: "pushed", dryRun: true, changedComponents: 1, addedModules: 2, removedModules: 0 });
    expect(pushCalls).toEqual([{ storageId: "kg2123", dryRun: true, message: "release" }]);

    const finalizeRes = await post(CI_DEPLOY_FINALIZE_PATH, auth, JSON.stringify({ creatorAccountId: "acct_1" }));
    expect(finalizeRes.status).toBe(200);
    expect(finalizeRes.body).toEqual({ status: "finalized", warnings: [], readback: { connectors: 1, workflows: 0, computeLauncher: false } });
    expect(finalizeCalls).toEqual([{ creatorAccountId: "acct_1", verifiedRepository: deployJob.repository }]);

    // Caller cannot inject verifiedRepository via body.
    const spoofRes = await post(CI_DEPLOY_FINALIZE_PATH, auth, JSON.stringify({ verifiedRepository: "evil/repo" }));
    expect(spoofRes.status).toBe(400);
  });

  test("refuses sibling repo, wrong owner, non-main branch, build job (403), and forged/invalid JWT (401) on all 3 routes", async () => {
    const { pushCalls, finalizeCalls, post } = startHttp();
    const routes: ReadonlyArray<{ readonly path: string; readonly body: string }> = [
      { path: CI_DEPLOY_UPLOAD_URL_PATH, body: "{}" },
      { path: CI_DEPLOY_PUSH_PATH, body: JSON.stringify({ storageId: "kg2123" }) },
      { path: CI_DEPLOY_FINALIZE_PATH, body: "{}" },
    ];

    const forbiddenClaims = [
      SIBLING_CLAIMS,
      { ...DEPLOY_CLAIMS, repository_owner_id: "2002", repository: "other-org/infra" },
      { ...DEPLOY_CLAIMS, ref: "refs/heads/feature", workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/feature" },
      BUILD_CLAIMS,
    ];
    for (const claims of forbiddenClaims) {
      const auth = `Bearer ${await signJwt(own.privateKey, JWT_HEADER, claims)}`;
      for (const route of routes) {
        expect((await post(route.path, auth, route.body)).status).toBe(403);
      }
    }

    const unauthenticated = [
      "",
      `Bearer ${await signJwt(another.privateKey, JWT_HEADER, DEPLOY_CLAIMS)}`,
      `Bearer ${await signJwt(own.privateKey, JWT_HEADER, { ...DEPLOY_CLAIMS, aud: "jive-organization:other" })}`,
      `Bearer ${await signJwt(own.privateKey, JWT_HEADER, { ...DEPLOY_CLAIMS, exp: NOW - 10 })}`,
      `Bearer ${await signJwt(own.privateKey, JWT_HEADER, Struct.omit(DEPLOY_CLAIMS, ["iat"]))}`,
    ];
    for (const auth of unauthenticated) {
      for (const route of routes) {
        expect((await post(route.path, auth, route.body)).status).toBe(401);
      }
    }

    expect(pushCalls).toEqual([]);
    expect(finalizeCalls).toEqual([]);
  });

  test("returns deploy-key-not-configured refusal on upload-url, push (deleting blob), and finalize when deploy key is unset", async () => {
    Reflect.deleteProperty(process.env, ORGANIZATION_DEPLOY_KEY_VARIABLE);
    process.env["CONVEX_CLOUD_URL"] = TEST_CLOUD_ORIGIN;
    const finalizeCalls: Array<unknown> = [];
    const http = httpRouter();
    installCiHttp(http, {
      ...CI_HTTP_DEFAULTS,
      organization: ORGANIZATION,
      installed: WITH_GITHUB,
      operations: ciDeployHttpOperations(),
    });
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/http.ts": () => Promise.resolve({ default: http }),
      "./convex/ciDeployNode.ts": () =>
        Promise.resolve(
          ciDeployPushFunctions({
            ...EXECUTE_DEPLOY2_PUSH_DEFAULTS,
            fetchFn: mockFetchOf(async () => Response.json({})),
            sleepFn: () => Promise.resolve(true),
          }),
        ),
      "./convex/ciDeploy.ts": () =>
        Promise.resolve({
          finalize: internalActionGeneric({
            args: {
              sessionSyncSecret: v.optional(v.string()),
              creatorAccountId: v.optional(v.string()),
              verifiedRepository: v.string(),
            },
            handler: async (_ctx, args) => {
              finalizeCalls.push(args);
              return { status: "finalized", warnings: [], readback: { connectors: 0, workflows: 0, computeLauncher: false } };
            },
          }),
        }),
    });

    const auth = `Bearer ${await signJwt(own.privateKey, JWT_HEADER, DEPLOY_CLAIMS)}`;
    const post = async (path: string, body: string) => {
      const response = await app.fetch(path, { method: "POST", headers: { Authorization: auth }, body });
      const decoded: unknown = await response.json();
      return { status: response.status, body: decoded };
    };

    const uploadRes = await post(CI_DEPLOY_UPLOAD_URL_PATH, "{}");
    expect(uploadRes).toEqual({ status: 200, body: { status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON } });

    const storageId = await app.run((ctx) => ctx.storage.store(new Blob([JSON.stringify({ appDefinition: {} })])));
    const pushRes = await post(CI_DEPLOY_PUSH_PATH, JSON.stringify({ storageId, dryRun: false }));
    expect(pushRes).toEqual({ status: 200, body: { status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON } });
    expect(Option.fromNullOr(await app.run((ctx) => ctx.storage.get(storageId)))).toEqual(Option.none());

    const finalizeRes = await post(CI_DEPLOY_FINALIZE_PATH, JSON.stringify({ creatorAccountId: "acct_1" }));
    expect(finalizeRes).toEqual({ status: 200, body: { status: "refused", reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON } });
    expect(finalizeCalls).toEqual([]);

    // Unauthorized OIDC callers are still refused with 403 even when ORGANIZATION_DEPLOY_KEY is unset.
    const siblingAuth = `Bearer ${await signJwt(own.privateKey, JWT_HEADER, SIBLING_CLAIMS)}`;
    const siblingRes = await app.fetch(CI_DEPLOY_UPLOAD_URL_PATH, { method: "POST", headers: { Authorization: siblingAuth }, body: "{}" });
    expect(siblingRes.status).toBe(403);
  });
});

describe("ciDeployFunctions finalize orchestration", () => {
  const saved = snapshotEnv();
  beforeEach(() => {
    process.env[ORGANIZATION_DEPLOY_KEY_VARIABLE] = TEST_DEPLOY_KEY;
    process.env["CONVEX_CLOUD_URL"] = TEST_CLOUD_ORIGIN;
    Reflect.deleteProperty(process.env, CONNECTION_KEY_VARIABLE);
    Reflect.deleteProperty(process.env, SESSION_SYNC_SECRET_VARIABLE);
    Reflect.deleteProperty(process.env, GITHUB_OWNER_LOGIN_VARIABLE);
    Reflect.deleteProperty(process.env, SOURCE_REPOSITORY_VARIABLE);
  });
  afterEach(() => restoreEnv(saved));

  const LAUNCHER: ExpectedComputeLauncher = {
    organization: ORGANIZATION,
    mount: "computeDigitalOcean",
    module: COMPUTE_LAUNCHER_MODULE,
    maybeWorkerScopedPool: Option.some("pool-1"),
  };

  interface HarnessOptions {
    readonly config: CiDeployFunctionsInput;
    readonly serverEnv: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly connectFromVariableResult: Record<string, unknown>;
    readonly convexSelfStatus: "ready" | "alreadyConnected";
    readonly convexSelfConnectResult: Record<string, unknown>;
    readonly registerShouldThrow: boolean;
    readonly observabilityConfirmed: boolean;
    readonly connectorReadbackResult: ReadonlyArray<Record<string, unknown>>;
    readonly workflowReadbackResult: unknown;
    readonly computeReadbackResult: Record<string, unknown>;
  }

  const defaultHarnessOptions = (): HarnessOptions => ({
    config: {
      organization: ORGANIZATION,
      connectors: [{ mount: "github", system: "github" }],
      workflows: [{ name: "deployFlow", maybePackage: Option.some({ name: "wf-pkg", version: "1.2.3" }) }],
      hasKeys: true,
      hasTeams: true,
      hasWorkflows: true,
      hasObservability: false,
      maybeComputeLauncher: Option.some(LAUNCHER),
    },
    serverEnv: [{ name: "WORKER_REPORT_URL", value: "https://acme-org.convex.site/report" }],
    connectFromVariableResult: { status: "connected", connection: "npm:c1" },
    convexSelfStatus: "ready",
    convexSelfConnectResult: { status: "connected", connection: "deployment" },
    registerShouldThrow: false,
    observabilityConfirmed: true,
    connectorReadbackResult: [{ status: "ok", mount: "github", system: "github", types: [{ provider: "git-host", type: "repository" }] }],
    workflowReadbackResult: { graph: { name: "deployFlow" }, version: "v1", package: { name: "wf-pkg", version: "1.2.3" } },
    computeReadbackResult: {
      expected: { organization: ORGANIZATION, mount: "computeDigitalOcean", module: COMPUTE_LAUNCHER_MODULE, workerScopedPool: "pool-1" },
      preparation: {
        status: "present",
        organization: ORGANIZATION,
        mount: "computeDigitalOcean",
        active: true,
        workerScopedPool: "pool-1",
      },
      wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
    },
  });

  const makeHarness = (change: (usual: HarnessOptions) => HarnessOptions = (usual) => usual) => {
    const opts = change(defaultHarnessOptions());
    const envUpdates: Array<ReadonlyArray<{ readonly name: string; readonly value: string }>> = [];
    const callLog: Array<{ readonly fn: string; readonly args: unknown }> = [];
    const fetchFn = mockFetchOf(async (url, init) => {
      const maybeBody = Option.filter(Option.fromNullishOr(init.body), (value): value is string => typeof value === "string");
      if (url === `${TEST_CLOUD_ORIGIN}/api/update_environment_variables` && Option.isSome(maybeBody)) {
        envUpdates.push(decodeEnvChangeRequest(maybeBody.value).changes);
        return Response.json({});
      }
      return new Response("unexpected url", { status: 404 });
    });

    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/ciDeploy.ts": () => Promise.resolve(ciDeployFunctions(opts.config, { fetchFn })),
      "./convex/connectors.ts": () =>
        Promise.resolve({
          serverEnvironment: internalActionGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "connectors:serverEnvironment", args: {} });
              return opts.serverEnv;
            },
          }),
          connectFromVariable: internalActionGeneric({
            args: { mount: v.string(), reach: v.array(v.string()), value: v.string() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "connectors:connectFromVariable", args });
              return opts.connectFromVariableResult;
            },
          }),
          configurePasskeySigners: internalActionGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "connectors:configurePasskeySigners", args: {} });
              return { status: "ok" };
            },
          }),
          pendingGitHostHandoffTarget: internalQueryGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "connectors:pendingGitHostHandoffTarget", args: {} });
              return { status: "ready", connectors: [{ mount: "github", system: "github" }] };
            },
          }),
          importPendingHandoff: internalActionGeneric({
            args: pendingHandoffImportValidator.fields,
            handler: async (_ctx, args) => {
              callLog.push({ fn: "connectors:importPendingHandoff", args });
              return { status: "imported", connectionId: "github:c1" };
            },
          }),
          pendingConvexSelfConnectionTarget: internalQueryGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "connectors:pendingConvexSelfConnectionTarget", args: {} });
              return opts.convexSelfStatus === "ready" ? { status: "ready", mount: CONVEX_SELF_MOUNT } : { status: "alreadyConnected" };
            },
          }),
          connectConvexSelf: internalActionGeneric({
            args: { method: v.string(), reach: v.array(v.string()), requested: v.any(), blob: v.string() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "connectors:connectConvexSelf", args });
              return opts.convexSelfConnectResult;
            },
          }),
          runDeploySetup: internalActionGeneric({
            args: { resources: v.any() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "connectors:runDeploySetup", args });
              return {
                status: "ready",
                results: [
                  {
                    name: "mirrors",
                    provider: "compute",
                    resourceType: "filesystem",
                    id: "builders/mirrors",
                    status: "ready",
                    immutableId: "vol-immutable-1",
                  },
                ],
              };
            },
          }),
          reconcileDeclaredResources: internalActionGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "connectors:reconcileDeclaredResources", args: {} });
              return { applied: 1, alreadyEnabled: 0, skipped: 0, warnings: [] };
            },
          }),
          reconcileObservability: internalActionGeneric({
            args: {},
            handler: (_ctx, args) => {
              callLog.push({ fn: "connectors:reconcileObservability", args });
              return opts.observabilityConfirmed;
            },
          }),
          readback: internalActionGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "connectors:readback", args: {} });
              return opts.connectorReadbackResult;
            },
          }),
        }),
      "./convex/keys.ts": () =>
        Promise.resolve({
          initialize: internalActionGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "keys:initialize", args: {} });
              return { status: "ok" };
            },
          }),
        }),
      "./convex/teams.ts": () =>
        Promise.resolve({
          bootstrapAdmin: internalMutationGeneric({
            args: { account: v.string() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "teams:bootstrapAdmin", args });
              return { status: "bootstrapped" };
            },
          }),
        }),
      "./convex/workflows.ts": () =>
        Promise.resolve({
          bindingImmutableIds: internalActionGeneric({
            args: { bindings: v.any() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "workflows:bindingImmutableIds", args });
              return [{ workflow: "deployFlow", resource: "fs", status: "given", provider: "compute" }];
            },
          }),
          bindResources: internalMutationGeneric({
            args: { workflow: v.string(), bindings: v.any() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "workflows:bindResources", args });
              return { status: "bound" };
            },
          }),
          register: internalMutationGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "workflows:register", args: {} });
              if (opts.registerShouldThrow) throw new Error("register exploded");
              return { status: "registered" };
            },
          }),
          workflow: internalQueryGeneric({
            args: { workflow: v.string() },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "workflows:workflow", args });
              return opts.workflowReadbackResult;
            },
          }),
          budgets: internalQueryGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "workflows:budgets", args: {} });
              return [{ workflow: "legacyFlow", budgets: { agents: 1, cpu: 2 } }];
            },
          }),
        }),
      "./convex/computeLauncher.ts": () =>
        Promise.resolve({
          prepare: internalMutationGeneric({
            args: { organization: v.string(), activate: v.optional(v.boolean()) },
            handler: async (_ctx, args) => {
              callLog.push({ fn: "computeLauncher:prepare", args });
              return { status: "ok" };
            },
          }),
          readback: internalQueryGeneric({
            args: {},
            handler: async () => {
              callLog.push({ fn: "computeLauncher:readback", args: {} });
              return opts.computeReadbackResult;
            },
          }),
        }),
    });

    const finalizeRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("ciDeploy:finalize");
    return { app, envUpdates, callLog, finalize: (args: Record<string, unknown>) => app.action(finalizeRef, args) };
  };

  test("runs declared observability before registration and stops on an unconfirmed result", async () => {
    const configured = (usual: HarnessOptions) => ({ ...usual, config: { ...usual.config, hasObservability: true } });
    const success = makeHarness(configured);
    const args = { verifiedRepository: "jive-sh/jive-org" };
    await success.finalize(args);
    expect(success.callLog.filter(({ fn }) => fn === "connectors:reconcileObservability" || fn === "workflows:register")).toEqual([
      { fn: "connectors:reconcileObservability", args: {} },
      { fn: "workflows:register", args: {} },
    ]);
    const failure = makeHarness((usual) => ({ ...configured(usual), observabilityConfirmed: false }));
    await expect(failure.finalize(args)).rejects.toThrow("did not confirm observability");
    expect(failure.callLog.some(({ fn }) => fn === "workflows:register")).toBe(false);
  });

  test("runs full Phase A + Phase B orchestration, server-side connectConvexSelf, compute hold/activate, and readback", async () => {
    const { envUpdates, callLog, finalize } = makeHarness();
    const result = await finalize({
      verifiedRepository: "Jive-SH/Infra-Org",
      sessionSyncSecret: "sync-secret-1",
      creatorAccountId: "acct-creator",
      connect: [{ mount: "npm", reach: ["jive-sh"], value: "npm_secret_token" }],
      pendingGitHostHandoff: {
        system: "github",
        account: { id: "1001", name: "Jive-SH" },
        blob: "gho_handoff_token",
        refreshable: false,
      },
      setupResources: [
        {
          name: "mirrors",
          provider: "compute",
          resourceType: "filesystem",
          id: "builders/mirrors",
          connector: "digitalocean.c1",
          dependsOn: [],
          setup: { resources: {}, args: { sizeGib: 100 } },
        },
      ],
      bindings: [
        {
          workflow: "deployFlow",
          resource: "fs",
          provider: "compute",
          type: "filesystem",
          connection: "computeDigitalOcean:c1",
          instance: "builders/mirrors",
        },
      ],
      setupBindings: [{ workflow: "deployFlow", resource: "fs", name: "mirrors" }],
    });

    expect(result).toEqual({
      status: "finalized",
      warnings: [],
      readback: { connectors: 1, workflows: 1, computeLauncher: true },
    });

    expect(envUpdates).toHaveLength(1);
    const changes = Option.getOrThrow(Option.fromUndefinedOr(envUpdates[0]));
    const byName = new Map(changes.map(({ name, value }) => [name, value]));
    expect(Option.fromUndefinedOr(byName.get("WORKER_REPORT_URL"))).toEqual(Option.some("https://acme-org.convex.site/report"));
    expect(Option.fromUndefinedOr(byName.get(SESSION_SYNC_SECRET_VARIABLE))).toEqual(Option.some("sync-secret-1"));
    expect(Option.fromUndefinedOr(byName.get(GITHUB_OWNER_LOGIN_VARIABLE))).toEqual(Option.some("Jive-SH"));
    expect(Option.fromUndefinedOr(byName.get(SOURCE_REPOSITORY_VARIABLE))).toEqual(Option.some("jive-sh/infra-org"));
    const generatedConnectionKey = Option.getOrThrow(Option.fromUndefinedOr(byName.get(CONNECTION_KEY_VARIABLE)));
    expect(generatedConnectionKey.startsWith("1:")).toBe(true);
    expect(Buffer.from(generatedConnectionKey.slice(2), "base64").byteLength).toBe(32);

    const maybeSelfConnectCall = Array.findFirst(callLog, ({ fn }) => fn === "connectors:connectConvexSelf");
    expect(Option.isSome(maybeSelfConnectCall)).toBe(true);
    expect(Option.getOrThrow(maybeSelfConnectCall).args).toEqual({
      method: DEPLOYMENT_KEY_METHOD,
      reach: [ORGANIZATION],
      requested: [{ provider: "backend-host", resourceType: "server" }],
      blob: JSON.stringify({ "server-url": TEST_CLOUD_ORIGIN, "deploy-key": TEST_DEPLOY_KEY }),
    });

    // Pin from setupResources propagated to bindingImmutableIds and bindResources.
    const maybeBindCall = Array.findFirst(callLog, ({ fn }) => fn === "workflows:bindResources");
    expect(Option.getOrThrow(maybeBindCall).args).toEqual({
      workflow: "deployFlow",
      bindings: [
        {
          resource: "fs",
          immutableId: "vol-immutable-1",
          provider: "compute",
          type: "filesystem",
          connection: "computeDigitalOcean:c1",
          instance: "builders/mirrors",
        },
      ],
    });

    expect(callLog.some(({ fn }) => fn === "connectors:reconcileObservability")).toBe(false);
    // Compute launcher prepare hold ran before bindResources/register, then activate ran after.
    const sequence = callLog
      .filter(({ fn }) => ["computeLauncher:prepare", "workflows:bindResources", "workflows:register", "computeLauncher:readback"].includes(fn))
      .map(({ fn, args }) => ({ fn, args }));
    expect(sequence).toEqual([
      { fn: "computeLauncher:prepare", args: { organization: ORGANIZATION } },
      {
        fn: "workflows:bindResources",
        args: {
          workflow: "deployFlow",
          bindings: [
            {
              resource: "fs",
              immutableId: "vol-immutable-1",
              provider: "compute",
              type: "filesystem",
              connection: "computeDigitalOcean:c1",
              instance: "builders/mirrors",
            },
          ],
        },
      },
      { fn: "workflows:register", args: {} },
      { fn: "computeLauncher:prepare", args: { organization: ORGANIZATION, activate: true } },
      { fn: "computeLauncher:readback", args: {} },
    ]);
  });

  test("preserves existing write-once CONNECTION_KEY and JIVE_SESSION_SYNC_SECRET and skips unchanged owner/repo env updates", async () => {
    process.env[CONNECTION_KEY_VARIABLE] = "1:existingConnectionKeyValue==";
    process.env[SESSION_SYNC_SECRET_VARIABLE] = "existing-sync-secret";
    process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/jive-org";

    const { envUpdates, finalize } = makeHarness((usual) => ({ ...usual, serverEnv: [] }));
    const result = await finalize({
      verifiedRepository: "jive-sh/jive-org",
      sessionSyncSecret: "new-secret-must-be-ignored",
    });
    expect(result).toMatchObject({ status: "finalized" });
    expect(envUpdates).toEqual([]);
  });

  test.each([...PROTECTED_DEPLOY_ENV_VARS])("rejects protected env var %s when returned by connectors:serverEnvironment", async (protectedName) => {
    const { envUpdates, finalize } = makeHarness((usual) => ({
      ...usual,
      serverEnv: [{ name: protectedName, value: "tampered" }],
    }));
    await expect(finalize({ verifiedRepository: "jive-sh/jive-org" })).rejects.toThrow(
      `Refusing to modify protected deployment environment variable ${protectedName}`,
    );
    expect(envUpdates).toEqual([]);
  });

  test("does not echo secret or connector reason when connectFromVariable refuses", async () => {
    const { finalize } = makeHarness((usual) => ({
      ...usual,
      connectFromVariableResult: { status: "refused", reason: "rejected token npm_secret_value_12345" },
    }));
    let message = "";
    try {
      await finalize({
        verifiedRepository: "jive-sh/jive-org",
        connect: [{ mount: "npm", reach: ["jive-sh"], value: "npm_secret_value_12345" }],
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("npm refused the sign-in");
    expect(message).not.toContain("npm_secret_value_12345");
  });

  test("fails soft and sanitizes deploy key when connectConvexSelf refuses with a leaky reason", async () => {
    const { finalize } = makeHarness((usual) => ({
      ...usual,
      convexSelfConnectResult: { status: "refused", reason: `bad deploy key ${TEST_DEPLOY_KEY}` },
    }));
    const raw = await finalize({ verifiedRepository: "jive-sh/jive-org" });
    const decoded = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal("finalized"),
        warnings: Schema.Array(Schema.String),
      }),
    )(raw);
    expect(decoded.status).toBe("finalized");
    expect(decoded.warnings.length).toBeGreaterThan(0);
    expect(decoded.warnings.join(" ")).not.toContain(TEST_DEPLOY_KEY);
    expect(decoded.warnings.join(" ")).not.toContain("superSecretKeySegment999");
  });

  test("re-activates compute launcher when workflows:register throws after holding starts", async () => {
    const { callLog, finalize } = makeHarness((usual) => ({ ...usual, registerShouldThrow: true }));
    await expect(finalize({ verifiedRepository: "jive-sh/jive-org" })).rejects.toThrow("register exploded");
    const prepareCalls = callLog.filter(({ fn }) => fn === "computeLauncher:prepare").map(({ args }) => args);
    expect(prepareCalls).toEqual([{ organization: ORGANIZATION }, { organization: ORGANIZATION, activate: true }]);
  });

  test("fails finalize when post-deploy readback reports connector, workflow, or compute launcher problems", async () => {
    const { finalize } = makeHarness((usual) => ({
      ...usual,
      connectorReadbackResult: [{ status: "failed", mount: "github", system: "github", reason: "connection:types did not answer" }],
      workflowReadbackResult: NULL,
      computeReadbackResult: {
        expected: { organization: ORGANIZATION, mount: "computeDigitalOcean", module: COMPUTE_LAUNCHER_MODULE, workerScopedPool: "pool-1" },
        preparation: {
          status: "present",
          organization: ORGANIZATION,
          mount: "computeDigitalOcean",
          active: false,
          workerScopedPool: "pool-1",
        },
        wake: { status: "missing" },
      },
    }));
    let message = "";
    try {
      await finalize({ verifiedRepository: "jive-sh/jive-org" });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Post-deploy readback failed");
    expect(message).toContain("connector github (github): connection:types did not answer");
    expect(message).toContain("workflow deployFlow: not registered");
    expect(message).toContain("computePreparation is inactive");
    expect(message).toContain("compute launcher recurring wake");
  });

  test("reads workflows:budgets when configured workflows list is empty and hasWorkflows is true", async () => {
    const { finalize } = makeHarness((usual) => ({
      ...usual,
      config: {
        organization: ORGANIZATION,
        connectors: [{ mount: "github", system: "github" }],
        workflows: [],
        hasKeys: false,
        hasTeams: false,
        hasWorkflows: true,
        hasObservability: false,
        maybeComputeLauncher: Option.none(),
      },
    }));
    const result = await finalize({ verifiedRepository: "jive-sh/jive-org" });
    expect(result).toEqual({
      status: "finalized",
      warnings: [],
      readback: { connectors: 1, workflows: 1, computeLauncher: false },
    });
  });
});
