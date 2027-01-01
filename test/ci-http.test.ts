import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { defineSchema, httpRouter } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema, Struct } from "effect";
import { GITHUB_OWNER_ID_VARIABLE, JOB_TOKEN_MAX_AGE_MS, SOURCE_REPOSITORY_ID_VARIABLE } from "../app/ci-gate/claims";
import {
  CI_CALLER_PATH,
  CI_HTTP_DEFAULTS,
  CI_SESSION_PATH,
  ciArguments,
  ciOperation,
  ciOrganizationDeployOperation,
  ciPipelineOperation,
  installCiHttp,
  verifiedPipelineIdentity,
  type CiHttpInput,
} from "../app/ci-gate/http";
import { PREPARATION_CALLBACK } from "../app/dependencies/lock-preparation";
import {
  CI_SESSION_PREFIX,
  SESSION_SYNC_SECRET_VARIABLE,
  resolveSyncedSession,
  sessionSyncFunctions,
  sessionSyncTables,
  verifyCiSessionToken,
} from "../app/session-sync/index";
import { buildJob, deployJob, GITHUB_OWNER_ID, NULL, ORGANIZATION, pullRequestJob } from "./callers";
import { GITHUB_ACTIONS_JWKS_URL, WITH_GITHUB } from "./github-pipeline";

/**
 * The routes a pipeline job calls: a valid token of a job that may call, for this organization, and arguments the route
 * takes. Which jobs may call, by their claims, is in ci-gate.test.ts. Every answer of a git host's keys is made here.
 */
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const [own, another] = await Promise.all([crypto.subtle.generateKey(RSA, true, ["sign", "verify"]), crypto.subtle.generateKey(RSA, true, ["sign", "verify"])]);
const KID = "key-1";
const PUBLIC = { ...(await crypto.subtle.exportKey("jwk", own.publicKey)), kid: KID, alg: "RS256", use: "sig" };
const NOW = Math.floor(Date.now() / 1000);

const encoded = (text: string): string => Buffer.from(text).toString("base64url");
const signedWith = async (key: CryptoKey, header: string, claims: string): Promise<string> => {
  const unsigned = `${encoded(header)}.${encoded(claims)}`;
  return `${unsigned}.${Buffer.from(await crypto.subtle.sign(RSA.name, key, new TextEncoder().encode(unsigned))).toString("base64url")}`;
};
const HEADER = { alg: "RS256", kid: KID, typ: "JWT" };
const claimsOf = ({ issuer, subject, ...claims }: typeof buildJob) => ({
  ...claims,
  iss: issuer,
  sub: subject,
  aud: `jive-organization:${ORGANIZATION}`,
  exp: NOW + 300,
});
const DEPLOY = claimsOf(deployJob);
const BUILD = claimsOf(buildJob);
const tokenOf = (claims: object, header: object = HEADER) => signedWith(own.privateKey, JSON.stringify(header), JSON.stringify(claims));

const ECHO = "/ci/echo";
const ANY = "/ci/any";
/** An organization's server with one operation deploy jobs may call and one every job may, both of which answer what they are asked. */
const start = (change: (usual: CiHttpInput) => CiHttpInput = (usual) => usual) => {
  const calls: Array<object> = [];
  const http = httpRouter();
  const checks = {
    name: ciArguments.string,
    note: ciArguments.optionalString,
    value: ciArguments.any,
    extra: ciArguments.optional,
  };
  const answer = async (ctx: Parameters<typeof verifiedPipelineIdentity>[0], args: { readonly name: string }): Promise<unknown> => {
    calls.push({
      args,
      identity: Option.getOrThrow(verifiedPipelineIdentity(ctx)),
    });
    if (args.name === "nothing") return;
    return args.name === "null" ? NULL : { name: args.name };
  };
  installCiHttp(
    http,
    change({
      ...CI_HTTP_DEFAULTS,
      organization: ORGANIZATION,
      installed: WITH_GITHUB,
      operations: { [ECHO]: ciOperation(answer, checks), [ANY]: ciPipelineOperation(answer, checks) },
    }),
  );
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/http.ts": () => Promise.resolve({ default: http }),
  });
  const post = async (path: string, authorization: string, body: string = JSON.stringify({ name: "x", value: 1 })) => {
    const response = await app.fetch(path, { method: "POST", headers: authorization === "" ? {} : { Authorization: authorization }, body });
    const answered: unknown = response.status === 404 ? NULL : await response.json();
    return { status: response.status, body: answered, cache: Option.getOrElse(Option.fromNullOr(response.headers.get("Cache-Control")), () => "") };
  };
  return { calls, post };
};

/** Where the git host's keys are read from and what is done with a redirect, and what the git host answers. */
let read: ReadonlyArray<string> = [];
let published: () => Response = () => Response.json({ keys: [PUBLIC] });
// Assigned, not spied on: once any convex-test handler has run in this process, `fetch` is its accessor, which `spyOn` can't wrap.
const realFetch = globalThis.fetch;
const maybeOwnerBefore = Option.fromUndefinedOr(process.env[GITHUB_OWNER_ID_VARIABLE]);
beforeEach(() => {
  read = [];
  published = () => Response.json({ keys: [PUBLIC] });
  globalThis.fetch = Object.assign(
    (url: string | URL | Request, init: RequestInit = {}) => {
      read = [...read, `${String(url)}, redirect: ${Option.getOrElse(Option.fromUndefinedOr(init.redirect), () => "follow")}`];
      return Promise.resolve(published());
    },
    { preconnect: realFetch.preconnect },
  );
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  if (Option.isSome(maybeOwnerBefore)) process.env[GITHUB_OWNER_ID_VARIABLE] = maybeOwnerBefore.value;
  else Reflect.deleteProperty(process.env, GITHUB_OWNER_ID_VARIABLE);
});

const refused = (status: number, reason: string) => ({ status, body: { status: "refused", reason }, cache: "no-store" });
const NO_TOKEN = refused(401, "A valid pipeline token for this organization is required.");

describe("a job's token", () => {
  test("opens a route when the git host's published key signed it, and tells the operation whose it is", async () => {
    const { calls, post } = start();
    for (const scheme of ["Bearer", "bearer"])
      expect(await post(ECHO, `${scheme} ${await tokenOf(DEPLOY)}`)).toEqual({ status: 200, body: { name: "x" }, cache: "no-store" });
    const { issuer, subject } = deployJob;
    const identity = { ...DEPLOY, issuer, subject, tokenIdentifier: `${issuer}|${subject}` };
    expect(calls).toEqual([
      { args: { name: "x", value: 1 }, identity },
      { args: { name: "x", value: 1 }, identity },
    ]);
    expect(read).toEqual([`${GITHUB_ACTIONS_JWKS_URL}, redirect: error`, `${GITHUB_ACTIONS_JWKS_URL}, redirect: error`]);
  });

  test("is checked with a test's own keys where it names them", async () => {
    const { post } = start((usual) => ({ ...usual, maybePipelineJwks: Option.some("https://keys.example.test/jwks") }));
    expect((await post(ECHO, `Bearer ${await tokenOf(DEPLOY)}`)).status).toBe(200);
    expect(read).toEqual(["https://keys.example.test/jwks, redirect: error"]);
  });

  test.each([
    { name: "no token", authorization: async () => "" },
    { name: "another scheme", authorization: async () => `Basic ${await tokenOf(DEPLOY)}` },
    { name: "two parts", authorization: async () => `Bearer ${(await tokenOf(DEPLOY)).split(".").slice(0, 2).join(".")}` },
    { name: "four parts", authorization: async () => `Bearer ${await tokenOf(DEPLOY)}.x` },
    { name: "over 16,384 characters", authorization: async () => `Bearer ${await tokenOf({ ...DEPLOY, more: "x".repeat(16_384) })}` },
    { name: "a header that is no JSON", authorization: async () => `Bearer ${await signedWith(own.privateKey, "{", JSON.stringify(DEPLOY))}` },
    { name: "claims that are no JSON", authorization: async () => `Bearer ${await signedWith(own.privateKey, JSON.stringify(HEADER), "{")}` },
    { name: "claims that are a list", authorization: async () => `Bearer ${await signedWith(own.privateKey, JSON.stringify(HEADER), "[]")}` },
    { name: "claims that are null", authorization: async () => `Bearer ${await signedWith(own.privateKey, JSON.stringify(HEADER), "null")}` },
    {
      name: "a deadline without an end",
      authorization: async () =>
        `Bearer ${await signedWith(own.privateKey, JSON.stringify(HEADER), JSON.stringify(DEPLOY).replace(`"exp":${DEPLOY.exp}`, `"exp":1e999`))}`,
    },
    ...[
      { name: "no algorithm", header: { ...HEADER, alg: "none" } },
      { name: "a shared secret's algorithm", header: { ...HEADER, alg: "HS256" } },
      { name: "another algorithm", header: { ...HEADER, alg: "RS512" } },
      { name: "an extension it says is critical", header: { ...HEADER, crit: ["exp"] } },
      { name: "an extension that is null", header: { ...HEADER, crit: NULL } },
      { name: "no key id", header: Struct.omit(HEADER, ["kid"]) },
      { name: "a key id that is a path", header: { ...HEADER, kid: "../key-1" } },
      { name: "a key id that is a number", header: { ...HEADER, kid: 1 } },
    ].map(({ name, header }) => ({ name, authorization: async () => `Bearer ${await tokenOf(DEPLOY, header)}` })),
    ...[
      { name: "another issuer", claims: { ...DEPLOY, iss: "https://issuer.example.test" } },
      { name: "another organization's audience", claims: { ...DEPLOY, aud: "jive-organization:other" } },
      { name: "a list of audiences", claims: { ...DEPLOY, aud: [DEPLOY.aud] } },
      { name: "no audience", claims: Struct.omit(DEPLOY, ["aud"]) },
      { name: "no subject", claims: Struct.omit(DEPLOY, ["sub"]) },
      { name: "an empty subject", claims: { ...DEPLOY, sub: "" } },
      { name: "a subject that is a number", claims: { ...DEPLOY, sub: 1 } },
      { name: "a deadline that has passed", claims: { ...DEPLOY, exp: NOW - 1 } },
      { name: "no deadline", claims: Struct.omit(DEPLOY, ["exp"]) },
      { name: "a deadline in words", claims: { ...DEPLOY, exp: String(NOW + 300) } },
      { name: "a time of issue to come", claims: { ...DEPLOY, iat: NOW + 60 } },
      { name: "no time of issue", claims: Struct.omit(DEPLOY, ["iat"]) },
      { name: "a time of issue in words", claims: { ...DEPLOY, iat: String(NOW - 30) } },
      { name: "a start to come", claims: { ...DEPLOY, nbf: NOW + 60 } },
      { name: "a start in words", claims: { ...DEPLOY, nbf: String(NOW - 30) } },
      { name: "a start that is null", claims: { ...DEPLOY, nbf: NULL } },
    ].map(({ name, claims }) => ({ name, authorization: async () => `Bearer ${await tokenOf(claims)}` })),
  ])("is refused with $name, before any key is read", async ({ authorization }) => {
    const { calls, post } = start();
    expect(await post(ECHO, await authorization())).toEqual(NO_TOKEN);
    expect(calls).toEqual([]);
    expect(read).toEqual([]);
  });

  test("may say when it starts, once that has come", async () => {
    expect((await start().post(ECHO, `Bearer ${await tokenOf({ ...DEPLOY, nbf: NOW - 30 })}`)).status).toBe(200);
  });

  test.each([
    { name: "another key signed it", token: () => signedWith(another.privateKey, JSON.stringify(HEADER), JSON.stringify(DEPLOY)) },
    {
      name: "its claims were changed after",
      token: async () => {
        const [header = "", , signature = ""] = (await tokenOf(BUILD)).split(".");
        return [header, encoded(JSON.stringify(DEPLOY)), signature].join(".");
      },
    },
  ])("is refused where $name", async ({ token }) => {
    const { calls, post } = start();
    expect(await post(ECHO, `Bearer ${await token()}`)).toEqual(NO_TOKEN);
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "can't be read", answer: () => Response.json({ keys: [PUBLIC] }, { status: 500 }) },
    { name: "are no JSON", answer: () => new Response("{") },
    { name: "are no list", answer: () => Response.json({ keys: PUBLIC }) },
    { name: "are null", answer: () => Response.json(NULL) },
    { name: "don't hold the one it names", answer: () => Response.json({ keys: [{ ...PUBLIC, kid: "key-2" }] }) },
    { name: "hold two under its name", answer: () => Response.json({ keys: [PUBLIC, PUBLIC] }) },
    { name: "hold one of another kind", answer: () => Response.json({ keys: [{ ...PUBLIC, kty: "EC" }] }) },
    { name: "hold one for another algorithm", answer: () => Response.json({ keys: [{ ...PUBLIC, alg: "RS512" }] }) },
    { name: "hold one to encrypt with", answer: () => Response.json({ keys: [{ ...PUBLIC, use: "enc" }] }) },
    { name: "hold one without its number", answer: () => Response.json({ keys: [Struct.omit(PUBLIC, ["n"])] }) },
  ])("is refused where the git host's keys $name", async ({ answer }) => {
    published = answer;
    expect(await start().post(ECHO, `Bearer ${await tokenOf(DEPLOY)}`)).toEqual(NO_TOKEN);
    expect(read).toHaveLength(1);
  });

  test("is checked with the one key it names, which needn't say what it is for", async () => {
    published = () => Response.json({ keys: [NULL, "key-1", { ...PUBLIC, kid: "key-2" }, Struct.omit(PUBLIC, ["alg", "use"])] });
    expect((await start().post(ECHO, `Bearer ${await tokenOf(DEPLOY)}`)).status).toBe(200);
  });

  test.each([
    { name: "of another kind", other: { kty: "EC" } },
    { name: "for another algorithm", other: { alg: "RS512" } },
    { name: "to encrypt with", other: { use: "enc" } },
  ])("is checked with the key to sign with where one $name has the same name", async ({ other }) => {
    published = () => Response.json({ keys: [{ ...PUBLIC, ...other }, PUBLIC] });
    expect((await start().post(ECHO, `Bearer ${await tokenOf(DEPLOY)}`)).status).toBe(200);
  });

  test("is refused once it ends while the keys are being read", async () => {
    published = () => {
      setSystemTime(new Date((DEPLOY.exp + 1) * 1000));
      return Response.json({ keys: [PUBLIC] });
    };
    expect(await start().post(ECHO, `Bearer ${await tokenOf(DEPLOY)}`)).toEqual(NO_TOKEN);
  });
});

describe("a route", () => {
  const as = async (claims: object) => `Bearer ${await tokenOf(claims)}`;

  test("for deploy jobs lets no other job in, and one for every job does", async () => {
    const { calls, post } = start();
    expect(await post(ECHO, await as(BUILD))).toEqual(refused(403, "the job runs in no GitHub Actions environment; only a deploy job may call"));
    expect(calls).toEqual([]);
    for (const claims of [DEPLOY, BUILD, claimsOf(pullRequestJob)]) expect((await post(ANY, await as(claims))).status).toBe(200);
    expect(await post(ANY, await as({ ...BUILD, event_name: "schedule" }))).toEqual(
      refused(403, "a schedule run may not call; only push, workflow_dispatch and pull_request may"),
    );
    expect(calls).toHaveLength(3);
  });

  test("is for deploy jobs alone where another package makes it, as the workflow platform does its compute's", async () => {
    const seen: Array<unknown> = [];
    const { post } = start((usual) => ({
      ...usual,
      operations: {
        [ECHO]: (_ctx, args) => {
          seen.push(args);
          return Object.hasOwn(args, "wrong") ? Promise.resolve() : Promise.resolve(NULL);
        },
      },
    }));
    for (const claims of [BUILD, claimsOf(pullRequestJob)]) expect((await post(ECHO, await as(claims))).status).toBe(403);
    expect(seen).toEqual([]);
    expect(await post(ECHO, await as(DEPLOY), "{}")).toEqual({ status: 200, body: NULL, cache: "no-store" });
    expect(await post(ECHO, await as(DEPLOY), `{"wrong":1}`)).toEqual(refused(400, "Invalid arguments."));
    expect(seen).toEqual([{}, { wrong: 1 }]);
  });

  test("lets nobody in before the organization's first deploy says whose repositories are its own", async () => {
    Reflect.deleteProperty(process.env, GITHUB_OWNER_ID_VARIABLE);
    for (const path of [ECHO, ANY, CI_CALLER_PATH])
      expect(await start().post(path, await as(DEPLOY))).toMatchObject({ status: 403, body: { reason: expect.stringContaining("knows no GitHub owner") } });
  });

  test.each(["{", "[]", "null", "1", ""])("refuses the body '%s'", async (body) => {
    const { calls, post } = start();
    expect(await post(ECHO, await as(DEPLOY), body)).toEqual(refused(400, "Expected a JSON object."));
    expect(calls).toEqual([]);
  });

  const WRONG: ReadonlyArray<{ readonly name: string; readonly args: object }> = [
    { name: "without one it needs", args: { name: "x" } },
    { name: "with empty text", args: { name: "", value: 1 } },
    { name: "with a number for text", args: { name: 1, value: 1 } },
    { name: "with one it doesn't know", args: { name: "x", value: 1, other: 1 } },
    { name: "with one every object has", args: { name: "x", value: 1, constructor: 1 } },
    { name: "with a number for text that may be left out", args: { name: "x", value: 1, note: 1 } },
    { name: "with null for text that may be left out", args: { name: "x", value: 1, note: NULL } },
  ];
  test.each([...WRONG])("refuses arguments $name", async ({ args }) => {
    const { calls, post } = start();
    expect(await post(ECHO, await as(DEPLOY), JSON.stringify(args))).toEqual(refused(400, "Invalid arguments."));
    expect(calls).toEqual([]);
  });

  test("takes what may be left out, and any value where any will do", async () => {
    const { calls, post } = start();
    for (const args of [
      { name: "x", value: NULL },
      { name: "x", value: false, note: "n", extra: NULL },
    ])
      expect((await post(ECHO, await as(DEPLOY), JSON.stringify(args))).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test("answers null as it is, and says of an operation without an answer that it took none of the arguments", async () => {
    const { post } = start();
    expect(await post(ECHO, await as(DEPLOY), JSON.stringify({ name: "null", value: 1 }))).toEqual({ status: 200, body: NULL, cache: "no-store" });
    expect(await post(ECHO, await as(DEPLOY), JSON.stringify({ name: "nothing", value: 1 }))).toEqual(refused(400, "Invalid arguments."));
  });
});

describe("asking who calls", () => {
  test("names a deploy job's repository, and tells what observes jobs of it", async () => {
    const seen: Array<unknown> = [];
    const { post } = start((usual) => ({
      ...usual,
      maybeObserveJob: Option.some((_ctx, job) => {
        seen.push(job);
        return Promise.resolve();
      }),
    }));
    const authorization = `Bearer ${await tokenOf(DEPLOY)}`;
    expect(await post(CI_CALLER_PATH, authorization, "{}")).toEqual({
      status: 200,
      body: { status: "allowed", kind: "job", holder: "repository:42" },
      cache: "no-store",
    });
    expect(seen).toMatchObject([{ repository: { id: "42", owner: "jive-sh", name: "jive" }, environment: "Production" }]);
    expect(await post(CI_CALLER_PATH, authorization, `{"name":"x"}`)).toEqual(refused(400, "Invalid arguments."));
    expect((await post(CI_CALLER_PATH, `Bearer ${await tokenOf(BUILD)}`, "{}")).status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  test("is no operation of the organization's to replace", async () => {
    const { calls, post } = start((usual) => ({ ...usual, operations: { [CI_CALLER_PATH]: ciPipelineOperation(() => Promise.resolve("replaced"), {}) } }));
    expect(await post(CI_CALLER_PATH, `Bearer ${await tokenOf(DEPLOY)}`, "{}")).toMatchObject({ body: { holder: "repository:42" } });
    expect(calls).toEqual([]);
  });
});

describe("a prepared lockfile", () => {
  const PREPARING = claimsOf({ ...buildJob, event_name: "workflow_dispatch" });
  const preparing = (answer: () => unknown) => {
    const seen: Array<unknown> = [];
    return {
      seen,
      ...start((usual) => ({
        ...usual,
        maybeLockPreparation: Option.some((_ctx, args) => {
          seen.push(args);
          return Promise.resolve(answer());
        }),
      })),
    };
  };

  test("is returned by a dispatched run on main, which needs no environment, and by no other", async () => {
    const { seen, post } = preparing(() => ({ status: "accepted" }));
    expect(await post(PREPARATION_CALLBACK, `Bearer ${await tokenOf(PREPARING)}`, `{"lock":1}`)).toEqual({
      status: 200,
      body: { status: "accepted" },
      cache: "no-store",
    });
    for (const claims of [DEPLOY, BUILD, { ...PREPARING, ref: "refs/heads/other" }])
      expect((await post(PREPARATION_CALLBACK, `Bearer ${await tokenOf(claims)}`, `{"lock":1}`)).status).toBe(403);
    expect(await post(ECHO, `Bearer ${await tokenOf(PREPARING)}`)).toMatchObject({ status: 403 });
    expect(seen).toEqual([{ lock: 1 }]);
  });

  test("is refused where the callback takes none of it, and has no route in an organization that prepares none", async () => {
    const token = `Bearer ${await tokenOf(PREPARING)}`;
    expect(await preparing(() => {}).post(PREPARATION_CALLBACK, token, "{}")).toEqual(refused(400, "Invalid arguments."));
    expect((await start().post(PREPARATION_CALLBACK, token, "{}")).status).toBe(404);
  });
});

describe("exchanging OIDC for a stateless CI session (POST /ci/session)", () => {
  const SECRET = "ci-session-signing-secret-for-tests";
  const maybeSecretBefore = Option.fromUndefinedOr(process.env[SESSION_SYNC_SECRET_VARIABLE]);
  beforeEach(() => {
    process.env[SESSION_SYNC_SECRET_VARIABLE] = SECRET;
  });
  afterEach(() => {
    if (Option.isSome(maybeSecretBefore)) process.env[SESSION_SYNC_SECRET_VARIABLE] = maybeSecretBefore.value;
    else Reflect.deleteProperty(process.env, SESSION_SYNC_SECRET_VARIABLE);
  });

  const CiSessionBody = Schema.Struct({
    status: Schema.Literal("authenticated"),
    sessionToken: Schema.String,
    expiresAt: Schema.Number,
    kind: Schema.Literals(["job", "ci-job"]),
    holder: Schema.String,
  });
  const decodeCiSessionBody = Schema.decodeUnknownSync(CiSessionBody);

  test("mints a deploy CI session (kind: job), observes the job, accepts {} or empty body, and caps expiry", async () => {
    const seen: Array<unknown> = [];
    const { post } = start((usual) => ({
      ...usual,
      maybeObserveJob: Option.some((_ctx, job) => {
        seen.push(job);
        return Promise.resolve();
      }),
    }));
    const longLived = { ...DEPLOY, exp: NOW + 7200, iat: NOW - 30 };
    const auth = `Bearer ${await tokenOf(longLived)}`;
    const first = await post(CI_SESSION_PATH, auth, "{}");
    expect(first.status).toBe(200);
    expect(first.cache).toBe("no-store");
    const firstBody = decodeCiSessionBody(first.body);
    expect(firstBody.status).toBe("authenticated");
    expect(firstBody.kind).toBe("job");
    expect(firstBody.holder).toBe("repository:42");
    expect(firstBody.sessionToken.startsWith(CI_SESSION_PREFIX)).toBe(true);
    expect(firstBody.expiresAt).toBeLessThanOrEqual(longLived.iat * 1000 + JOB_TOKEN_MAX_AGE_MS);

    const verified = await verifyCiSessionToken({
      organization: ORGANIZATION,
      token: firstBody.sessionToken,
      maybeGithubOwnerId: Option.some(GITHUB_OWNER_ID),
      now: Date.now(),
      maybeSecret: Option.none(),
    });
    expect(verified).toMatchObject({
      status: "allowed",
      kind: "job",
      holder: "repository:42",
      job: { repository: { id: "42", owner: "jive-sh", name: "jive" }, environment: "Production" },
    });

    const second = await post(CI_SESSION_PATH, auth, "");
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(2);
  });

  test("mints a narrow CI session (kind: ci-job) for build and pull_request jobs without observing a deploy job", async () => {
    const seen: Array<unknown> = [];
    const { post } = start((usual) => ({
      ...usual,
      maybeObserveJob: Option.some((_ctx, job) => {
        seen.push(job);
        return Promise.resolve();
      }),
    }));
    for (const claims of [BUILD, claimsOf(pullRequestJob)]) {
      const resp = await post(CI_SESSION_PATH, `Bearer ${await tokenOf(claims)}`, "{}");
      expect(resp.status).toBe(200);
      const body = decodeCiSessionBody(resp.body);
      expect(body.status).toBe("authenticated");
      expect(body.kind).toBe("ci-job");
      expect(body.holder).toBe("ci-job:42");
      expect(body.sessionToken.startsWith(CI_SESSION_PREFIX)).toBe(true);
    }
    expect(seen).toEqual([]);
  });

  test("refuses pull_request_target, schedule, non-empty bodies, invalid OIDC, and missing signing secret", async () => {
    const { post } = start();
    expect((await post(CI_SESSION_PATH, "", "{}")).status).toBe(401);
    expect((await post(CI_SESSION_PATH, `Bearer ${await tokenOf(DEPLOY)}`, `{"extra":1}`)).status).toBe(400);
    expect((await post(CI_SESSION_PATH, `Bearer ${await tokenOf(DEPLOY)}`, "[]")).status).toBe(400);
    expect((await post(CI_SESSION_PATH, `Bearer ${await tokenOf({ ...BUILD, event_name: "pull_request_target" })}`, "{}")).status).toBe(403);
    expect((await post(CI_SESSION_PATH, `Bearer ${await tokenOf({ ...BUILD, event_name: "schedule" })}`, "{}")).status).toBe(403);
    Reflect.deleteProperty(process.env, SESSION_SYNC_SECRET_VARIABLE);
    expect((await post(CI_SESSION_PATH, `Bearer ${await tokenOf(DEPLOY)}`, "{}")).status).toBe(503);
  });

  test("cannot be shadowed by custom operations", async () => {
    const { calls, post } = start((usual) => ({ ...usual, operations: { [CI_SESSION_PATH]: ciPipelineOperation(() => Promise.resolve("hijacked"), {}) } }));
    const resp = await post(CI_SESSION_PATH, `Bearer ${await tokenOf(DEPLOY)}`, "{}");
    expect(resp.status).toBe(200);
    expect(resp.body).toMatchObject({ status: "authenticated", kind: "job", holder: "repository:42" });
    expect(calls).toEqual([]);
  });

  test("strictly isolates jive_org_ci. tokens from human synced session resolution", async () => {
    const { post } = start();
    const resp = await post(CI_SESSION_PATH, `Bearer ${await tokenOf(DEPLOY)}`, "{}");
    const { sessionToken } = decodeCiSessionBody(resp.body);
    const sessionApp = convexTest(defineSchema(sessionSyncTables), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
    });
    const resolved = await sessionApp.run((ctx) => resolveSyncedSession(ctx, { organization: ORGANIZATION, sessionToken }));
    expect(resolved).toEqual({ status: "unauthenticated", reason: "That session token is not valid for this organization." });
  });
});

describe("an organization deploy route", () => {
  const ORG_DEPLOY = "/ci/org-deploy";
  const SIBLING = {
    ...DEPLOY,
    sub: "repo:jive-sh/sibling:environment:Production",
    repository_id: "99",
    repository: "jive-sh/sibling",
    workflow_ref: "jive-sh/sibling/.github/workflows/pipeline.yml@refs/heads/main",
  };
  const maybeSourceRepoBefore = Option.fromUndefinedOr(process.env[SOURCE_REPOSITORY_ID_VARIABLE]);
  beforeEach(() => {
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = deployJob.repository_id;
  });
  afterEach(() => {
    if (Option.isSome(maybeSourceRepoBefore)) process.env[SOURCE_REPOSITORY_ID_VARIABLE] = maybeSourceRepoBefore.value;
    else Reflect.deleteProperty(process.env, SOURCE_REPOSITORY_ID_VARIABLE);
  });

  const startOrgDeploy = () => {
    const calls: Array<object> = [];
    const result = start((usual) => ({
      ...usual,
      operations: {
        ...usual.operations,
        [ORG_DEPLOY]: ciOrganizationDeployOperation(
          (ctx, args: { readonly release: string }) => {
            calls.push({ args, identity: Option.getOrThrow(verifiedPipelineIdentity(ctx)) });
            return Promise.resolve({ accepted: true, release: args.release });
          },
          { release: ciArguments.string },
        ),
      },
    }));
    return { calls, post: result.post };
  };

  test("accepts a signed OIDC token from the exact recorded infrastructure repository", async () => {
    const { calls, post } = startOrgDeploy();
    expect(await post(ORG_DEPLOY, `Bearer ${await tokenOf(DEPLOY)}`, JSON.stringify({ release: "0.115.0" }))).toEqual({
      status: 200,
      body: { accepted: true, release: "0.115.0" },
      cache: "no-store",
    });
    expect(calls).toHaveLength(1);
  });

  test("refuses a sibling repository in the same GitHub owner while /ci/caller and deploy routes remain org-wide", async () => {
    const { calls, post } = startOrgDeploy();
    const siblingAuth = `Bearer ${await tokenOf(SIBLING)}`;
    expect(await post(ORG_DEPLOY, siblingAuth, JSON.stringify({ release: "0.115.0" }))).toEqual(
      refused(403, "jive-sh/sibling (repository id 99) is not this organization's recorded infrastructure repository (42)"),
    );
    expect(calls).toEqual([]);
    expect(await post(CI_CALLER_PATH, siblingAuth, "{}")).toEqual({
      status: 200,
      body: { status: "allowed", kind: "job", holder: "repository:99" },
      cache: "no-store",
    });
    expect((await post(ECHO, siblingAuth)).status).toBe(200);
  });

  test("refuses another owner, non-main branch, wrong workflow ref, and build jobs without an environment", async () => {
    const { calls, post } = startOrgDeploy();
    const body = JSON.stringify({ release: "0.115.0" });
    for (const claims of [
      { ...DEPLOY, repository_owner_id: "2002", repository: "other-org/site" },
      { ...DEPLOY, ref: "refs/heads/feature", workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/feature" },
      { ...DEPLOY, job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/attack" },
      BUILD,
    ]) {
      expect((await post(ORG_DEPLOY, `Bearer ${await tokenOf(claims)}`, body)).status).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  test("fails closed when ORGANIZATION_SOURCE_REPOSITORY_ID is unset, blank, or non-numeric", async () => {
    const { calls, post } = startOrgDeploy();
    const auth = `Bearer ${await tokenOf(DEPLOY)}`;
    const body = JSON.stringify({ release: "0.115.0" });
    Reflect.deleteProperty(process.env, SOURCE_REPOSITORY_ID_VARIABLE);
    expect(await post(ORG_DEPLOY, auth, body)).toMatchObject({
      status: 403,
      body: { status: "refused", reason: expect.stringContaining(SOURCE_REPOSITORY_ID_VARIABLE) },
      cache: "no-store",
    });
    for (const value of ["", "   ", "jive-sh/jive"]) {
      process.env[SOURCE_REPOSITORY_ID_VARIABLE] = value;
      expect(await post(ORG_DEPLOY, auth, body)).toMatchObject({
        status: 403,
        body: { status: "refused", reason: expect.stringContaining(SOURCE_REPOSITORY_ID_VARIABLE) },
        cache: "no-store",
      });
    }
    expect(calls).toEqual([]);
  });

  test("refuses forged or invalid JWTs before admitting the route", async () => {
    const { calls, post } = startOrgDeploy();
    const body = JSON.stringify({ release: "0.115.0" });
    const [header = "", , signature = ""] = (await tokenOf(SIBLING)).split(".");
    const tampered = [header, encoded(JSON.stringify(DEPLOY)), signature].join(".");
    for (const auth of [
      "",
      `Bearer ${await signedWith(another.privateKey, JSON.stringify(HEADER), JSON.stringify(DEPLOY))}`,
      `Bearer ${tampered}`,
      `Bearer ${await tokenOf({ ...DEPLOY, aud: "jive-organization:other" })}`,
      `Bearer ${await tokenOf({ ...DEPLOY, exp: NOW - 1 })}`,
    ]) {
      expect(await post(ORG_DEPLOY, auth, body)).toEqual(NO_TOKEN);
    }
    expect(calls).toEqual([]);
  });
});
