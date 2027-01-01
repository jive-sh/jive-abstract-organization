import { fixtureSessions } from "../integration/sessions";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Effect, Option, pipe, Predicate, Record as Rec, Redacted, Schema, Struct } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { sealCredential } from "jive-abstract-connector";
import { ConvexCliDeployer, DEPLOY_SETUP_DEFAULTS, runAsAdmin } from "../src/deploy/convex-deployer";
import { NULL } from "../test/callers";

/**
 * An organization's connectors and its CI gate on a real Convex backend, local and anonymous, on ports of its own
 * (3274 and 3275): two real connector components (GitHub's and DigitalOcean's) installed with `installConnectors`,
 * pushed by the real deployer, with GitHub and Jive replaced by key pairs this run makes, so nothing but this test can
 * sign a token the backend trusts, and GitHub's API replaced by a server on this machine that records every call.
 */
setDefaultTimeout(240_000);
/** The Convex functions of the app this pushes, named here so that the audit knows which files this test depends on. */
const app = resolve(import.meta.dir, "convex");
const directory = dirname(app);
const home = resolve(directory, "../.home");
const url = "http://127.0.0.1:3274";
const site = "http://127.0.0.1:3275";
const environment = {
  PATH: Option.getOrElse(Option.fromNullishOr(process.env["PATH"]), () => ""),
  HOME: home,
  TMPDIR: resolve(home, "tmp"),
  CONVEX_TMPDIR: resolve(home, "tmp"),
  CONVEX_AGENT_MODE: "anonymous",
};
const convexCli = resolve(directory, "../node_modules/.bin/convex");
const ORGANIZATION = "fixture";
const OWNER_ID = "1001";
const GITHUB_ACCESS_TOKEN = "gho_fixtureSecretAccessToken0123456789";
let maybeBackend: Option.Option<ReturnType<typeof Bun.spawn>> = Option.none();
let adminKey = "";

// ---- schemas for decoding backend responses ------------------------------------------------------------------------

const LocalConfig = Schema.Struct({
  adminKey: Schema.String,
  backendVersion: Schema.String,
  deploymentName: Schema.String,
  instanceSecret: Schema.String,
});
const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });
const StoredConnection = Schema.Struct({ connection: Schema.String });
const SealedCredential = Schema.Struct({
  status: Schema.Literal("sealed"),
  sealed: Schema.String,
  keyVersion: Schema.Number,
  organization: Schema.String,
  system: Schema.String,
});
const OrganizationConnection = Schema.Struct({
  connection: Schema.String,
  system: Schema.String,
  types: Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String })),
});
const CiSessionResponse = Schema.Struct({
  status: Schema.Literal("authenticated"),
  sessionToken: Schema.String,
  expiresAt: Schema.Number,
  kind: Schema.Literals(["job", "ci-job"]),
  holder: Schema.String,
});
const ForOrganizationRow = Schema.Struct({
  connection: Schema.String,
  account: Schema.Struct({ id: Schema.String }),
});
const GroupsResponse = Schema.Struct({
  canConnect: Schema.Boolean,
  categories: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      connectors: Schema.Array(
        Schema.Struct({
          mount: Schema.String,
          connections: Schema.Array(Schema.Struct({ connectionId: Schema.String })),
          connect: Schema.OptionFromNullOr(
            Schema.Struct({
              steps: Schema.Array(Schema.Struct({ kind: Schema.String })),
            }),
          ),
          connectHosts: Schema.Array(Schema.String),
          connectOptions: Schema.Array(Schema.Struct({ id: Schema.String, steps: Schema.Array(Schema.Struct({ kind: Schema.String })) })),
        }),
      ),
    }),
  ),
});
const JwtPayload = Schema.Struct({ iss: Schema.String });

const decodeConfig = Schema.decodeUnknownSync(LocalConfig);
const decodeRefused = Schema.decodeUnknownSync(Refused);
const decodeStoredConnection = Schema.decodeUnknownSync(StoredConnection);
const decodeSealed = Schema.decodeUnknownSync(SealedCredential);
const decodeOrgConnections = Schema.decodeUnknownSync(Schema.Array(OrganizationConnection));
const decodeCiSession = Schema.decodeUnknownSync(CiSessionResponse);
const decodeForOrgRows = Schema.decodeUnknownSync(Schema.Array(ForOrganizationRow));
const decodeGroups = Schema.decodeUnknownSync(GroupsResponse);
const decodeJwtPayloadOption = Schema.decodeUnknownOption(JwtPayload);

// ---- the run's own GitHub and Jive -------------------------------------------------------------------------------

const isKeyPair = (value: unknown): value is CryptoKeyPair => Predicate.isObject(value) && "publicKey" in value && "privateKey" in value;

const generateKeyPair = async (algorithm: RsaHashedKeyGenParams | EcKeyGenParams): Promise<CryptoKeyPair> => {
  const generated = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  if (!isKeyPair(generated)) throw new Error("expected a key pair");
  return generated;
};

const encode = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");
const rsa: RsaHashedKeyGenParams = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
};
const github = await generateKeyPair(rsa);
const impostor = await generateKeyPair(rsa);
const githubJwks = {
  keys: [
    {
      ...(await crypto.subtle.exportKey("jwk", github.publicKey)),
      kid: "github-1",
      alg: "RS256",
      use: "sig",
    },
  ],
};
const signed = async (input: {
  readonly claims: Record<string, unknown>;
  readonly key: CryptoKey;
  readonly alg: "RS256";
  readonly kid: string;
  readonly typ: string;
}) => {
  const body = `${encode(JSON.stringify({ alg: input.alg, typ: input.typ, kid: input.kid }))}.${encode(JSON.stringify(input.claims))}`;
  const algorithm = { name: "RSASSA-PKCS1-v1_5" };
  return `${body}.${encode(new Uint8Array(await crypto.subtle.sign(algorithm, input.key, new TextEncoder().encode(body))))}`;
};
const now = () => Math.floor(Date.now() / 1000);
/** A GitHub Actions ID token of a deploy job of the shared pipeline on the fixture organization's repository's main. */
const baseJobClaims = () => ({
  iss: "https://token.actions.githubusercontent.com",
  aud: `jive-organization:${ORGANIZATION}`,
  sub: "repo:fixture-gh/site:environment:Production",
  repository_id: "42",
  repository_owner_id: OWNER_ID,
  repository: "fixture-gh/site",
  workflow_ref: "fixture-gh/site/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  ref_protected: "true",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: now() - 10,
  nbf: now() - 10,
  exp: now() + 300,
});
const jobToken = (change: Record<string, unknown> = {}, key: CryptoKey = github.privateKey, omitEnvironment = false) => {
  const base = omitEnvironment ? Struct.omit(baseJobClaims(), ["environment"]) : baseJobClaims();
  return signed({
    claims: { ...base, ...change },
    key,
    alg: "RS256",
    kid: "github-1",
    typ: "JWT",
  });
};
const personToken = async ({ role = "owner", organization = ORGANIZATION, expired = false } = {}) => {
  if (organization !== ORGANIZATION) return "jive_org_other";
  return sessions.seed(role === "owner" ? "account-7" : "account-member", "app", Date.now() + (expired ? -1000 : 600000));
};

// ---- GitHub's API, on this machine ---------------------------------------------------------------------------------

const githubCalls: Array<{ readonly path: string; readonly maybeAuthorization: Option.Option<string> }> = [];
const githubApi = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname === "/fixture-jwks") return Response.json(githubJwks);
    githubCalls.push({ path: new URL(request.url).pathname, maybeAuthorization: Option.fromNullishOr(request.headers.get("authorization")) });
    return Response.json({ message: "Not Found" }, { status: 404 });
  },
});

// ---- the backend ---------------------------------------------------------------------------------------------------

/** The CLI against the local backend as its admin, the way a deploy reaches a self-hosted server. */
const adminEnvironment = () => ({ ...environment, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey });
const cli = async (args: ReadonlyArray<string>, maybeStdin: Option.Option<string> = Option.none()): Promise<string> => {
  const child = Bun.spawn([convexCli, ...args], {
    cwd: directory,
    env: adminEnvironment(),
    stdin: Option.match(maybeStdin, { onNone: () => "ignore" as const, onSome: (text) => new Blob([text]) }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const second = Option.getOrElse(Arr.get(args, 1), () => "");
  if (exitCode !== 0) throw new Error(`convex ${Option.getOrElse(Arr.get(args, 0), () => "")} ${second} failed: ${stderr}`);
  return stdout;
};
/** Runs any function as the backend's admin, a component's internal ones included, over HTTP: a CLI process per call takes longer than the call. */
const runAdmin = (fn: string, args: Record<string, unknown>, maybeComponent: Option.Option<string> = Option.none()): Promise<unknown> =>
  runAsAdmin({ url, key: Redacted.make(adminKey) }, { maybeComponent, name: fn, args });

const sessions = fixtureSessions(runAdmin);
const deploy = () =>
  Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const deployer = new ConvexCliDeployer({
          spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          convex: convexCli,
          cwd: directory,
          base: { PATH: environment.PATH, HOME: home },
        });
        yield* Effect.gen(() =>
          deployer.deploy(
            { hosting: "selfHosted", url, adminKey: Redacted.make(adminKey) },
            { ...DEPLOY_SETUP_DEFAULTS, organization: ORGANIZATION, githubOwner: { id: OWNER_ID, login: "fixture-gh" } },
          ),
        );
      }),
      Effect.provide(BunServices.layer),
    ),
  );

beforeAll(async () => {
  rmSync(resolve(directory, ".convex"), { recursive: true, force: true });
  mkdirSync(resolve(home, "tmp"), { recursive: true });
  const logPath = resolve(home, `connectors-${Date.now()}.log`);
  writeFileSync(logPath, "");
  const log = Bun.file(logPath);
  // Let the CLI provision its local backend, then run the binary without a function-push watcher.
  const setup = Bun.spawn([convexCli, "dev", "--once", "--skip-push", "--local-cloud-port", "3274", "--local-site-port", "3275"], {
    cwd: directory,
    env: environment,
    stdout: log,
    stderr: log,
  });
  if ((await setup.exited) !== 0) throw new Error(`Local Convex setup failed: ${await log.text()}`);
  const state = resolve(directory, ".convex/local/default");
  const config = decodeConfig(await Bun.file(resolve(state, "config.json")).json());
  const binary = resolve(home, ".cache/convex/binaries", config.backendVersion, "convex-local-backend");
  const spawned = Bun.spawn(
    [
      binary,
      "--interface",
      "127.0.0.1",
      "--port",
      "3274",
      "--site-proxy-port",
      "3275",
      "--instance-name",
      config.deploymentName,
      "--instance-secret",
      config.instanceSecret,
      "--disable-beacon",
      "--local-storage",
      resolve(state, "convex_local_storage"),
      resolve(state, "convex_local_backend.sqlite3"),
    ],
    {
      cwd: directory,
      // Convex gives each query and mutation one second to run its own code, loading every connector's code included. That
      // takes half a second on a free machine and two on a busy one, and nothing here tests speed.
      env: { ...environment, DATABASE_UDF_USER_TIMEOUT_SECONDS: "10" },
      stdout: "ignore",
      stderr: log,
    },
  );
  maybeBackend = Option.some(spawned);
  writeFileSync(resolve(home, "backend.pid"), String(spawned.pid));
  const deadline = Date.now() + 30_000;
  while (Option.isNone(Option.fromNullishOr(spawned.exitCode)) && Date.now() < deadline) {
    const maybeResponse = await fetch(url + "/instance_name", { signal: AbortSignal.timeout(1_000) }).then(Option.some, () => Option.none());
    if (Option.isSome(maybeResponse) && maybeResponse.value.ok && (await maybeResponse.value.text()) === config.deploymentName) {
      adminKey = config.adminKey;
      break;
    }
    await Bun.sleep(500);
  }
  if (!adminKey) throw new Error(`Local Convex backend did not start at ${url}: ${await log.text()}`);
  await cli(["env", "set", "GITHUB_API_URL"], Option.some(githubApi.url.origin));
  await cli(["env", "set", "CI_FIXTURE_JWKS"], Option.some(githubApi.url.origin + "/fixture-jwks"));
  await cli(["env", "set", "SIGNER_CUSTOM_TAG"], Option.some("fixture-custom-env-value"));
  await cli(["env", "set", "JIVE_SESSION_SYNC_SECRET"], Option.some("fixture-ci-session-secret-0123456789"));
  await deploy();
  const adminToken = await sessions.bootstrap();
  await client(Option.some(adminToken)).mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), {
    account: "account-member",
    teams: ["member"],
  });
});

afterAll(async () => {
  if (Option.isSome(maybeBackend)) {
    maybeBackend.value.kill("SIGTERM");
    await maybeBackend.value.exited;
  }
  githubApi.stop(true);
});

const client = (maybeToken: Option.Option<string>) => {
  const one = new ConvexHttpClient(url);
  const auth = Rec.getSomes({ sessionToken: maybeToken });
  return {
    query: (ref: ReturnType<typeof makeFunctionReference<"query">>, args: object) => one.query(ref, { ...args, ...auth }),
    mutation: (ref: ReturnType<typeof makeFunctionReference<"mutation">>, args: object) => one.mutation(ref, { ...args, ...auth }),
    action: (ref: ReturnType<typeof makeFunctionReference<"action">>, args: object) => one.action(ref, { ...args, ...auth }),
  };
};
/** What the server answers a caller; a token Convex itself refuses (another key, audience, issuer, an expired one) is a refusal too. */
const answer = async (call: () => Promise<unknown>): Promise<unknown> => {
  try {
    return await call();
  } catch (error) {
    return { status: "refused", reason: `the backend refused the token: ${String(error).slice(0, 120)}` };
  }
};
const ci = async (
  maybeToken: Option.Option<string>,
  path: string,
  args: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (Option.isSome(maybeToken)) headers.set("Authorization", "Bearer " + maybeToken.value);
  const response = await fetch(site + path, { method: "POST", headers, body: JSON.stringify(args) });
  const body = await response.text();
  const contentType = Option.getOrElse(Option.fromNullishOr(response.headers.get("content-type")), () => "");
  if (!contentType.includes("application/json")) {
    throw new Error(path + " returned HTTP " + response.status + " " + body.slice(0, 250));
  }
  return { status: response.status, body: JSON.parse(body) };
};
const callerAs = async (maybeToken: Option.Option<string>) => (await ci(maybeToken, "/ci/caller")).body;
const exchangeCiSession = async (maybeToken: Option.Option<string>) => {
  const response = await ci(maybeToken, "/ci/session", {});
  if (response.status !== 200) throw new Error(`POST /ci/session failed (${response.status}): ${JSON.stringify(response.body)}`);
  return decodeCiSession(response.body);
};
const ungrantedJobToken = () =>
  jobToken({
    sub: "repo:fixture-gh/ungranted:environment:Production",
    repository_id: "99",
    repository: "fixture-gh/ungranted",
    workflow_ref: "fixture-gh/ungranted/.github/workflows/pipeline.yml@refs/heads/main",
  });
const CI_ROUTES: Readonly<Record<string, string>> = {
  "connectors:call": "/ci/connectors/call",
  "connectors:issue": "/ci/connectors/issue",
  "connectors:on": "/ci/connectors/on",
};
const isGitHubToken = (token: string): boolean => {
  if (token.startsWith("jive_org_")) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  return Option.exists(Arr.get(parts, 1), (part) => {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString());
      return Option.exists(decodeJwtPayloadOption(parsed), (payload) => payload.iss === "https://token.actions.githubusercontent.com");
    } catch {
      return false;
    }
  });
};
const action = async (maybeToken: Option.Option<string>, name: string, args: Record<string, unknown>): Promise<unknown> => {
  const maybeRoute = Rec.get(CI_ROUTES, name);
  if (Option.isSome(maybeRoute) && Option.isSome(maybeToken) && isGitHubToken(maybeToken.value)) {
    return (await ci(maybeToken, maybeRoute.value, args)).body;
  }
  return answer(() => client(maybeToken).action(makeFunctionReference<"action">(name), args));
};

// ---- the deploy ----------------------------------------------------------------------------------------------------

describe("the deploy", () => {
  test("only the admin can check or attempt a self-connection on a server without a Convex connector", async () => {
    const target = "connectors:pendingConvexSelfConnectionTarget";
    const action = "connectors:connectConvexSelf";
    const args = { method: "deployment-key", reach: [ORGANIZATION], requested: [], blob: "unused" };
    expect(await runAdmin(target, {})).toEqual({ status: "notInstalled" });
    expect(await runAdmin(action, args)).toMatchObject({ status: "refused" });
    const caller = client(Option.some(await personToken()));
    await expect(caller.query(makeFunctionReference<"query">(target), {})).rejects.toThrow("Could not find public function");
    await expect(caller.action(makeFunctionReference<"action">(action), args)).rejects.toThrow("Could not find public function");
  });

  test("gives the server its own CONNECTION_KEY, which a second deploy keeps", async () => {
    const first = (await cli(["env", "get", "CONNECTION_KEY"])).trim();
    expect(first).toMatch(/^1:[A-Za-z0-9+/]{43}=$/);
    await deploy();
    expect((await cli(["env", "get", "CONNECTION_KEY"])).trim()).toBe(first);
  });

  test("sets the gate's GitHub owner and the compute connector's report address to this server's own route", async () => {
    expect((await cli(["env", "get", "ORGANIZATION_GITHUB_OWNER_ID"])).trim()).toBe(OWNER_ID);
    expect((await cli(["env", "get", "WORKER_REPORT_URL"])).trim()).toBe(`${site}/connectors/compute/digitalocean/worker-report`);
  });

  test("wires each connector only CONNECTION_KEY and the env vars its own manifest declares, including a custom connector's env var", async () => {
    const connectionKey = (await cli(["env", "get", "CONNECTION_KEY"])).trim();
    const visible = await runAdmin(
      "ask:readEnv",
      {
        names: ["CONNECTION_KEY", "SIGNER_CUSTOM_TAG", "GITHUB_API_URL", "WORKER_REPORT_URL", "DIGITALOCEAN_API_URL", "ORGANIZATION_GITHUB_OWNER_ID"],
      },
      Option.some("signer"),
    );
    expect(visible).toEqual({
      CONNECTION_KEY: connectionKey,
      SIGNER_CUSTOM_TAG: "fixture-custom-env-value",
      GITHUB_API_URL: NULL,
      WORKER_REPORT_URL: NULL,
      DIGITALOCEAN_API_URL: NULL,
      ORGANIZATION_GITHUB_OWNER_ID: NULL,
    });
  });
});

// ---- the CI gate ---------------------------------------------------------------------------------------------------

describe("the CI gate", () => {
  test("lets in a deploy job of the organization's own repository, as that repository", async () => {
    expect(await callerAs(Option.some(await jobToken()))).toEqual({ status: "allowed", kind: "job", holder: "repository:42" });
  });

  test.each([
    {
      name: "a job of another organization's repository",
      change: {
        repository_owner_id: "2002",
        repository: "other-org/site",
        repository_id: "77",
      },
      omitEnvironment: false,
    },
    {
      name: "a pull request's run",
      change: { event_name: "pull_request", ref: "refs/pull/3/merge" },
      omitEnvironment: false,
    },
    {
      name: "another workflow",
      change: {
        workflow_ref: "fixture-gh/site/.github/workflows/release.yml@refs/heads/main",
      },
      omitEnvironment: false,
    },
    {
      name: "a job whose steps aren't the shared pipeline's",
      change: {
        job_workflow_ref: "fixture-gh/site/.github/workflows/pipeline.yml@refs/heads/main",
      },
      omitEnvironment: false,
    },
    {
      name: "another branch",
      change: { ref: "refs/heads/feature" },
      omitEnvironment: false,
    },
    {
      name: "a self-hosted runner",
      change: { runner_environment: "self-hosted" },
      omitEnvironment: false,
    },
    {
      name: "a build job, with no environment",
      change: {},
      omitEnvironment: true,
    },
    {
      name: "a token issued over an hour ago that GitHub still lets live",
      change: { iat: now() - 3_700, nbf: now() - 3_700 },
      omitEnvironment: false,
    },
  ])("refuses $name", async ({ change, omitEnvironment }) => {
    expect((await ci(Option.some(await jobToken(change, github.privateKey, omitEnvironment)), "/ci/caller")).status).toBe(403);
  });

  test.each([
    { name: "a token GitHub didn't sign", token: async () => Option.some(await jobToken({}, impostor.privateKey)) },
    { name: "a token for another organization's audience", token: async () => Option.some(await jobToken({ aud: "jive-organization:other" })) },
    { name: "a token for Jive's own API", token: async () => Option.some(await jobToken({ aud: "https://api.jive.sh" })) },
    { name: "an expired token", token: async () => Option.some(await jobToken({ iat: now() - 600, nbf: now() - 600, exp: now() - 60 })) },
    { name: "no token", token: async () => Option.none<string>() },
  ])("refuses $name before anything reads it", async ({ token }) => {
    const maybePresented = await token();
    expect((await ci(maybePresented, "/ci/caller")).status).toBe(401);
    expect((await ci(maybePresented, "/ci/session", {})).status).toBe(401);
  });

  test("POST /ci/session exchanges verified deploy and narrow CI OIDC tokens for stateless jive_org_ci. sessions with strict domain isolation", async () => {
    const deploySession = await exchangeCiSession(Option.some(await jobToken()));
    expect(deploySession.kind).toBe("job");
    expect(deploySession.holder).toBe("repository:42");
    expect(deploySession.sessionToken.startsWith("jive_org_ci.")).toBe(true);
    expect(deploySession.expiresAt).toBeGreaterThan(Date.now());

    const narrowSession = await exchangeCiSession(Option.some(await jobToken({}, github.privateKey, true)));
    expect(narrowSession.kind).toBe("ci-job");
    expect(narrowSession.holder).toBe("ci-job:42");
    expect(narrowSession.sessionToken.startsWith("jive_org_ci.")).toBe(true);

    const prTarget = await ci(
      Option.some(await jobToken({ event_name: "pull_request_target", ref: "refs/heads/main" }, github.privateKey, true)),
      "/ci/session",
      {},
    );
    expect(prTarget.status).toBe(403);

    // Strict domain isolation: a CI session token is refused on every human-only endpoint.
    expect(
      decodeRefused(await answer(() => client(Option.some(deploySession.sessionToken)).query(makeFunctionReference<"query">("connectors:groups"), {}))).status,
    ).toBe("refused");
    await expect(client(Option.some(deploySession.sessionToken)).query(makeFunctionReference<"query">("teams:myTeams"), {})).rejects.toThrow();
    await expect(client(Option.some(deploySession.sessionToken)).query(makeFunctionReference<"query">("workflows:list"), {})).rejects.toThrow();
  });
});

// ---- the organization's passkey, through a connector ---------------------------------------------------------------

describe("a connector that declares one passkey site", () => {
  const SITE = "sign.example";
  const UNDECLARED = "bank.example";
  const sha256 = async (value: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  /** A WebAuthn assertion for a site. */
  const assertionFor = async (rpId: string) => new Uint8Array([...(await sha256(rpId)), 5, 0, 0, 0, 0, ...(await sha256("challenge"))]).buffer;
  const ask = async (rpId: string, signedFor = rpId) =>
    await runAdmin("ask:sign", { organization: ORGANIZATION, rpId, signedBytes: await assertionFor(signedFor) }, Option.some("signer")).then(
      () => "signed",
      () => "refused",
    );

  beforeAll(async () => {
    for (const rpId of [SITE, UNDECLARED]) {
      expect(
        await answer(async () => client(Option.some(await personToken())).action(makeFunctionReference<"action">("keys:createPasskey"), { rpId })),
      ).toMatchObject({ rpId });
    }
  });

  test("gets a signature there and nowhere else, on a real backend", async () => {
    expect(await ask(SITE)).toBe("signed");
    expect(await ask(UNDECLARED)).toBe("refused");
    expect(await ask(SITE, UNDECLARED)).toBe("refused");
  });

  test("still does after another deploy replaced its key", async () => {
    await deploy();
    expect(await ask(SITE)).toBe("signed");
    expect(await ask(UNDECLARED)).toBe("refused");
  });

  test("has its account's step completed by an owner, never by a member or a job", async () => {
    const { connection } = decodeStoredConnection(
      await runAdmin(
        "connection:connect",
        {
          organization: ORGANIZATION,
          reach: ["*"],
          requested: [{ provider: "box-host", resourceType: "box" }],
          blob: "fixture-box-token",
        },
        Option.some("signer"),
      ),
    );
    const complete = async (maybeToken: Option.Option<string>) =>
      await answer(() =>
        client(maybeToken).action(makeFunctionReference<"action">("connectors:completeSetupStep"), { connectionId: `signer:${connection}`, step: "passkey" }),
      );
    for (const maybeToken of [Option.some(await personToken({ role: "member" })), Option.some(await jobToken()), Option.none<string>()]) {
      expect(await complete(maybeToken)).toMatchObject({ status: "refused" });
    }
    expect(await complete(Option.some(await personToken()))).toEqual({ status: "completed" });
    expect(await runAdmin("connection:disconnect", { connection, organization: ORGANIZATION }, Option.some("signer"))).toMatchObject({
      status: "disconnected",
    });
  });
});

// ---- connections, stored as a sign-in stores them ------------------------------------------------------------------

interface Resource {
  readonly provider: string;
  readonly resourceType: string;
}
/** Every resource type a GitHub sign-in can enable: organizations, repositories, and static sites. */
const GITHUB_RESOURCES: ReadonlyArray<Resource> = [
  { provider: "git-host", resourceType: "organization" },
  { provider: "git-host", resourceType: "repository" },
  { provider: "static-site-host", resourceType: "site" },
];
const DIGITALOCEAN_RESOURCES: ReadonlyArray<Resource> = [
  { provider: "compute", resourceType: "worker" },
  { provider: "compute", resourceType: "filesystem" },
];

/** Stores a connection the way a sign-in does, sealed under this server's key for `organization`, as its admin can. */
const storeConnection = async (input: {
  readonly mount: string;
  readonly system: string;
  readonly organization: string;
  readonly reach: ReadonlyArray<string>;
  readonly blob: string;
  readonly account: string;
  readonly resources: ReadonlyArray<Resource>;
}) => {
  const key = (await cli(["env", "get", "CONNECTION_KEY"])).trim();
  const sealed = await sealCredential(Option.fromNullishOr(key), input.blob, JSON.stringify([input.organization, input.system]));
  if (typeof sealed === "string") throw new Error(`sealing failed: ${sealed}`);
  const stored = decodeStoredConnection(
    await runAdmin(
      "connection:store",
      {
        organization: input.organization,
        system: input.system,
        account: { id: input.account, name: input.account },
        reach: input.reach,
        sealed: sealed.sealed,
        keyVersion: sealed.keyVersion,
        expiresAt: NULL,
        refreshable: false,
        resources: input.resources,
      },
      Option.some(input.mount),
    ),
  );
  return stored.connection;
};

/** The organization's connections, as its own inventory reads them from its connectors (`connectors:connections`). */
const organizationConnections = async () => decodeOrgConnections(await runAdmin("connectors:connections", {}));

// ---- the organization's connectors ---------------------------------------------------------------------------------

describe("the organization's connectors", () => {
  let own = "";
  let others = "";
  beforeAll(async () => {
    own = await storeConnection({
      mount: "github",
      system: "github",
      organization: ORGANIZATION,
      reach: ["fixture-gh"],
      account: "fixture-gh",
      resources: GITHUB_RESOURCES,
      blob: JSON.stringify({ accessToken: GITHUB_ACCESS_TOKEN, refreshToken: NULL }),
    });
    others = await storeConnection({
      mount: "github",
      system: "github",
      organization: "other",
      reach: ["other-gh"],
      account: "other-gh",
      resources: GITHUB_RESOURCES,
      blob: JSON.stringify({ accessToken: "gho_otherOrganizationsToken", refreshToken: NULL }),
    });
  });

  test("the inventory lists this organization's connections with their system and provider/type pairs, and no other organization's", async () => {
    const connections = await organizationConnections();
    expect(connections.map(({ connection, system }) => ({ connection, system }))).toEqual([{ connection: `github:${own}`, system: "github" }]);
    const first = Option.getOrThrow(Arr.head(connections));
    expect(first.types).toContainEqual({ provider: "git-host", type: "repository" });
    expect(JSON.stringify(connections)).not.toContain(GITHUB_ACCESS_TOKEN);
  });

  test("the inventory, connection-reading functions, and removed grant/caller endpoints are no caller's", async () => {
    const owner = client(Option.some(await personToken()));
    await expect(client(Option.some(await jobToken())).query(makeFunctionReference<"query">("connectors:connections"), {})).rejects.toThrow(
      "Could not find public function",
    );
    await expect(owner.query(makeFunctionReference<"query">("connectors:serverEnvironment"), {})).rejects.toThrow("Could not find public function");
    await expect(owner.query(makeFunctionReference<"query">("connectors:caller"), {})).rejects.toThrow("Could not find public function");
    await expect(owner.action(makeFunctionReference<"action">("connectors:allow"), {})).rejects.toThrow("Could not find public function");
    await expect(owner.action(makeFunctionReference<"action">("compute:allow"), {})).rejects.toThrow("Could not find public function");
  });

  const get = (maybeToken: Option.Option<string>, connection = `github:${own}`) =>
    action(maybeToken, "connectors:call", { connection, module: "repositories", function: "get", args: { id: "fixture-gh/site" } });

  test("a job of the organization with no in-code grant gets nothing, and GitHub is never asked", async () => {
    const before = githubCalls.length;
    const ungrantedOidc = await ungrantedJobToken();
    const ungrantedSession = await exchangeCiSession(Option.some(ungrantedOidc));
    for (const maybeToken of [Option.some(ungrantedSession.sessionToken), Option.some(ungrantedOidc)]) {
      const refused = decodeRefused(await get(maybeToken));
      expect(refused.status).toBe("refused");
      expect(refused.reason).toContain("repository:99 is not authorized");
    }
    expect(githubCalls.length).toBe(before);
  });

  test("when its repository holds an in-code grant, the job reaches GitHub via /ci/session and /ci/connectors/call without leaking the token", async () => {
    const oidc = await jobToken();
    const ciSession = await exchangeCiSession(Option.some(oidc));
    for (const maybeToken of [Option.some(ciSession.sessionToken), Option.some(oidc)]) {
      const before = githubCalls.length;
      const answered = await get(maybeToken);
      expect(answered).toEqual({ status: "missing" });
      expect(githubCalls.slice(before).map(({ path }) => path)).toContain("/repos/fixture-gh/site");
      const sentAuth = githubCalls
        .slice(before)
        .every(({ maybeAuthorization }) => Option.exists(maybeAuthorization, (value) => value.includes(GITHUB_ACCESS_TOKEN)));
      expect(sentAuth).toBe(true);
      expect(JSON.stringify(answered)).not.toContain(GITHUB_ACCESS_TOKEN);
    }
  });

  test("the grant is the repository's: another organization's job, another branch or a person without a grant of their own gets nothing", async () => {
    const before = githubCalls.length;
    for (const token of [
      await jobToken({ repository_owner_id: "2002", repository: "other-org/site" }),
      await jobToken({ ref: "refs/heads/feature" }),
      await personToken(),
    ]) {
      expect(decodeRefused(await get(Option.some(token))).status).toBe("refused");
    }
    expect(githubCalls.length).toBe(before);
  });

  test("the grant covers only what it names", async () => {
    const before = githubCalls.length;
    const ciSession = await exchangeCiSession(Option.some(await jobToken()));
    const refused = decodeRefused(
      await action(Option.some(ciSession.sessionToken), "connectors:call", {
        connection: `github:${own}`,
        module: "repositories",
        function: "get",
        args: { id: "fixture-gh/other" },
      }),
    );
    expect(refused.reason).toContain("is not authorized");
    expect(githubCalls.length).toBe(before);
  });

  test("another organization's connection in the same connector is reached by no one here", async () => {
    const ciSession = await exchangeCiSession(Option.some(await jobToken()));
    const before = githubCalls.length;
    expect(await get(Option.some(ciSession.sessionToken), `github:${others}`)).toEqual({
      status: "refused",
      reason: "that is no connection of this organization's",
    });
    expect(githubCalls.length).toBe(before);
  });

  test("no caller grants itself, connects, disconnects, spoofs organization/caller, or opens a connection through the gate", async () => {
    for (const target of [
      { module: "connection", function: "allow", args: { organization: ORGANIZATION, holder: "repository:42", grants: [] } },
      { module: "connection", function: "disconnect", args: { organization: ORGANIZATION } },
      { module: "connection", function: "sealedOf", args: { organization: ORGANIZATION } },
      { module: "deviceSignIn", function: "start", args: {} },
      { module: "repositories", function: "get", args: { id: "fixture-gh/site", organization: "other" } },
      { module: "repositories", function: "get", args: { id: "fixture-gh/site", caller: { holder: "account:root", organization: ORGANIZATION } } },
    ]) {
      expect(decodeRefused(await action(Option.some(await personToken()), "connectors:call", { connection: `github:${own}`, ...target })).status).toBe(
        "refused",
      );
    }
    expect(await runAdmin("connection:status", { connection: own, organization: ORGANIZATION }, Option.some("github"))).toMatchObject({ status: "connected" });
  });

  test("invalid sessions cannot call connectors", async () => {
    expect(decodeRefused(await get(Option.some("invalid"))).status).toBe("refused");
    expect(decodeRefused(await get(Option.some("jive_org_unknown"))).status).toBe("refused");
    expect(decodeRefused(await get(Option.some("jive_org_ci.tampered.sig"))).status).toBe("refused");
  });

  test("a verified job calls sites.publication and sites.get through connectors:call and /ci/connectors/call only when granted in org code", async () => {
    const callSite = async (maybeToken: Option.Option<string>, fn: "publication" | "get", args: Record<string, unknown>) =>
      action(maybeToken, "connectors:call", { connection: `github:${own}`, module: "sites", function: fn, args });
    const ungrantedSession = await exchangeCiSession(Option.some(await ungrantedJobToken()));
    const beforeDenied = githubCalls.length;
    const refusedPublication = decodeRefused(
      await callSite(Option.some(ungrantedSession.sessionToken), "publication", { id: "fixture-gh/site", revision: "rev-1" }),
    );
    expect(refusedPublication.reason).toContain("repository:99 is not authorized");
    expect(decodeRefused(await callSite(Option.some(ungrantedSession.sessionToken), "get", { id: "fixture-gh/site" })).reason).toContain(
      "repository:99 is not authorized",
    );
    expect(githubCalls.length).toBe(beforeDenied);

    const grantedOidc = await jobToken();
    const grantedSession = await exchangeCiSession(Option.some(grantedOidc));
    for (const maybeToken of [Option.some(grantedSession.sessionToken), Option.some(grantedOidc)]) {
      const beforeGranted = githubCalls.length;
      const publicationAnswer = await callSite(maybeToken, "publication", { id: "fixture-gh/site", revision: "rev-1" });
      const getAnswer = await callSite(maybeToken, "get", { id: "fixture-gh/site" });
      expect(publicationAnswer).toEqual({ status: "missing" });
      expect(getAnswer).toEqual({ status: "missing" });
      const siteCalls = githubCalls.slice(beforeGranted);
      expect(siteCalls.map(({ path }) => path)).toEqual(["/repos/fixture-gh/site/pages", "/repos/fixture-gh/site/pages"]);
      expect(siteCalls.every(({ maybeAuthorization }) => Option.exists(maybeAuthorization, (value) => value.includes(GITHUB_ACCESS_TOKEN)))).toBe(true);
      expect(JSON.stringify({ publicationAnswer, getAnswer })).not.toContain(GITHUB_ACCESS_TOKEN);
    }
  });
});

// ---- compute -------------------------------------------------------------------------------------------------------

/** One compute action through the generic `connectors:on`, the only way workers and filesystems are run (0.98.0). */
const onCompute = (
  resource: "worker" | "filesystem",
  name: "create" | "get" | "remove",
  args: Record<string, unknown>,
  maybeConnector: Option.Option<string>,
) => ({
  provider: "compute",
  resource,
  action: name,
  args,
  ...Rec.getSomes({ connector: maybeConnector }),
});

describe("compute", () => {
  test("refuses while the organization has no compute connection", async () => {
    const asked = onCompute("worker", "get", { id: "jive-compute-test/build" }, Option.none());
    expect(decodeRefused(await action(Option.some(await jobToken()), "connectors:on", asked)).reason).toBe(
      "No connected connector provides compute.worker for this organization.",
    );
  });

  test("has no compute functions or CI routes of its own for workers and filesystems", async () => {
    for (const path of ["run", "get", "remove", "create-filesystem", "remove-filesystem", "create-volume", "remove-volume"]) {
      const response = await fetch(`${site}/ci/compute/${path}`, { method: "POST", body: "{}" });
      expect(response.status).toBe(404);
    }
    const caller = client(Option.some(await personToken()));
    for (const name of ["allow", "run", "get", "remove", "createFilesystem", "removeFilesystem", "createVolume", "removeVolume"]) {
      await expect(caller.action(makeFunctionReference<"action">(`compute:${name}`), {})).rejects.toThrow("Could not find public function");
    }
  });

  describe("with a connection", () => {
    let connection = "";
    beforeAll(async () => {
      connection = await storeConnection({
        mount: "computeDigitalOcean",
        system: "digitalocean",
        organization: ORGANIZATION,
        reach: ["jive-compute-test"],
        account: "team-1",
        resources: DIGITALOCEAN_RESOURCES,
        blob: JSON.stringify({ accessToken: "do_fixture", refreshToken: NULL }),
      });
    });

    test("the installed connector exposes the selected team once and replays its migration without changing metadata", async () => {
      const read = async () =>
        decodeForOrgRows(await runAdmin("connection:forOrganization", { organization: ORGANIZATION }, Option.some("computeDigitalOcean"))).filter(
          (one) => one.account.id === "team-1",
        );
      const selected = await read();
      expect(selected).toHaveLength(1);
      expect(Option.getOrThrow(Arr.head(selected)).connection).toBe(connection);
      for (let replay = 0; replay < 2; replay++) {
        expect(await runAdmin("connection:migrateFilesystems", { organization: ORGANIZATION, connection }, Option.some("computeDigitalOcean"))).toEqual({
          grants: 0,
          resources: 0,
        });
      }
      expect(await read()).toEqual(selected);
      await expect(runAdmin("connection:migrateFilesystems", { organization: "other", connection }, Option.some("computeDigitalOcean"))).rejects.toThrow();
    });

    test("filesystems enforce the CI gate before any provider action", async () => {
      const foreign = "computeDigitalOcean:other";
      const spec = { pool: "jive-compute-test", name: "cache", sizeGib: 100, region: "nyc3" };
      const id = "jive-compute-test/cache";
      const maybeJob = Option.some(await jobToken());
      for (const [operation, data] of [
        ["create", { spec }],
        ["remove", { id }],
      ] as const) {
        const asked = onCompute("filesystem", operation, data, Option.some(foreign));
        const reason = `Connection ${foreign} is not an active connection of this organization.`;
        expect(decodeRefused((await ci(maybeJob, "/ci/connectors/on", asked)).body).reason).toBe(reason);
        expect((await ci(Option.none(), "/ci/connectors/on", asked)).status).toBe(401);
        const injected = { ...asked, args: { ...data, caller: { holder: "account:owner" } } };
        expect(decodeRefused((await ci(maybeJob, "/ci/connectors/on", injected)).body).status).toBe("refused");
        const injectedOrg = { ...asked, args: { ...data, organization: "other" } };
        expect(decodeRefused((await ci(maybeJob, "/ci/connectors/on", injectedOrg)).body).status).toBe("refused");
      }
    });

    test("a job reads only a worker it holds an in-code grant on, and DigitalOcean is asked nothing else", async () => {
      const oidc = await jobToken();
      const ciSession = await exchangeCiSession(Option.some(oidc));
      const asked = onCompute("worker", "get", { id: "jive-compute-test/build" }, Option.none());
      for (const maybeToken of [Option.some(ciSession.sessionToken), Option.some(oidc)]) {
        const refused = decodeRefused(await action(maybeToken, "connectors:on", asked));
        expect(refused.status).toBe("refused");
        expect(refused.reason).toContain("is not authorized");
      }
    });

    test("a job of another organization runs nothing", async () => {
      const other = await jobToken({ repository_owner_id: "2002", repository: "other-org/site" });
      const asked = onCompute("worker", "create", { spec: {} }, Option.none());
      expect(decodeRefused(await action(Option.some(other), "connectors:on", asked)).status).toBe("refused");
    });
  });

  test("the worker report route answers only whether the connector took the report", async () => {
    const post = (body: string) => fetch(`${site}/connectors/compute/digitalocean/worker-report`, { method: "POST", body });
    expect((await post("not json")).status).toBe(400);
    expect((await post(JSON.stringify({ worker: "jive-compute-test-w1", secret: "nope", exitCode: 0, timedOut: false, outputBase64: "" }))).status).toBe(403);
  });
});

// ---- moving a connection here from another server -----------------------------------------------------------------

describe("importing a connection", () => {
  test("a credential sealed here for import is one the connector opens, once the admin stores it", async () => {
    const credential = JSON.stringify({ accessToken: "gho_importedConnectionToken42", refreshToken: NULL });
    const sealed = decodeSealed(await runAdmin("connectors:sealForImport", { mount: "github", credential }));
    expect(sealed).toMatchObject({ status: "sealed", keyVersion: 1, organization: ORGANIZATION, system: "github" });
    expect(JSON.stringify(sealed)).not.toContain("gho_importedConnectionToken42");
    // The organization already has a GitHub account here, so a second one waits for its admission to open.
    await runAdmin("connection:activateAdditionalAccounts", { organization: ORGANIZATION }, Option.some("github"));
    const { connection } = decodeStoredConnection(
      await runAdmin(
        "connection:store",
        {
          organization: ORGANIZATION,
          system: "github",
          account: { id: "imported", name: "imported" },
          reach: ["imported-gh"],
          sealed: sealed.sealed,
          keyVersion: sealed.keyVersion,
          expiresAt: NULL,
          refreshable: false,
          resources: GITHUB_RESOURCES,
        },
        Option.some("github"),
      ),
    );
    const ciSession = await exchangeCiSession(Option.some(await jobToken()));
    const before = githubCalls.length;
    expect(
      await action(Option.some(ciSession.sessionToken), "connectors:call", {
        connection: `github:${connection}`,
        module: "repositories",
        function: "get",
        args: { id: "imported-gh/site" },
      }),
    ).toEqual({ status: "missing" });
    expect(
      githubCalls
        .slice(before)
        .every(({ maybeAuthorization }) => Option.exists(maybeAuthorization, (value) => value.includes("gho_importedConnectionToken42"))),
    ).toBe(true);
  });

  test("refuses a mount the organization doesn't install, and is no caller's", async () => {
    expect(await runAdmin("connectors:sealForImport", { mount: "nope", credential: "x" })).toEqual({
      status: "refused",
      reason: "nope is no connector this organization installs",
    });
    await expect(
      client(Option.some(await personToken())).action(makeFunctionReference<"action">("connectors:sealForImport"), { mount: "github", credential: "x" }),
    ).rejects.toThrow("Could not find public function");
  });

  test("a connection is connected from a pipeline variable only for a connector the app maps one to, and only by the admin", async () => {
    expect(await runAdmin("connectors:connectFromVariable", { mount: "github", reach: ["*"], value: "x" })).toEqual({
      status: "refused",
      reason: "github is connected from no pipeline variable",
    });
    await expect(
      client(Option.some(await personToken())).action(makeFunctionReference<"action">("connectors:connectFromVariable"), {
        mount: "github",
        reach: ["*"],
        value: "x",
      }),
    ).rejects.toThrow("Could not find public function");
  });
});

// ---- the app's access token and its Connectors flow ---------------------------------------------------------------

describe("workflow app endpoints", () => {
  test("members read the workflow list and live needs, and only owners reach binding validation", async () => {
    const componentConnection = await storeConnection({
      mount: "github",
      system: "github",
      organization: ORGANIZATION,
      reach: ["fixture-gh"],
      account: "workflow-fixture",
      resources: GITHUB_RESOURCES,
      blob: JSON.stringify({ accessToken: GITHUB_ACCESS_TOKEN, refreshToken: NULL }),
    });
    const member = client(Option.some(await personToken({ role: "member" })));
    const owner = client(Option.some(await personToken()));
    const list = makeFunctionReference<"query">("workflows:list");
    const needs = makeFunctionReference<"query">("workflows:checkNeeds");
    const bind = makeFunctionReference<"mutation">("workflows:bind");
    const args = { workflow: "candidate", resource: "repo", connection: `github:${componentConnection}`, instance: "fixture-gh/site" };
    // The tests above left the organization GitHub connections of its own: a repository can be bound to any of them,
    // and to the one just stored at once, with no deploy between.
    const repositories = (await organizationConnections())
      .filter(({ types }) => types.some(({ provider, type }) => provider === "git-host" && type === "repository"))
      .map(({ connection, system }) => ({ connection, system }));
    expect(repositories).toContainEqual({ connection: args.connection, system: "github" });
    expect(await member.query(list, {})).toEqual([]);
    expect(
      await member.query(needs, {
        workflows: [
          {
            name: args.workflow,
            resources: [
              { name: args.resource, provider: "git-host", type: "repository" },
              { name: "board", provider: "task-board", type: "board" },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        name: args.workflow,
        resources: [
          { name: args.resource, provider: "git-host", type: "repository", connectorInstalled: true, connections: repositories },
          { name: "board", provider: "task-board", type: "board", connectorInstalled: false, connections: [] },
        ],
      },
    ]);
    await expect(member.mutation(bind, args)).rejects.toThrow("Only an owner");
    await expect(owner.mutation(bind, args)).rejects.toThrow("not installed in this organization");
    const ciSession = await exchangeCiSession(Option.some(await jobToken()));
    for (const maybeToken of [
      Option.none<string>(),
      Option.some("invalid"),
      Option.some(await jobToken()),
      Option.some(ciSession.sessionToken),
      Option.some(await personToken({ organization: "other" })),
    ]) {
      await expect(client(maybeToken).query(list, {})).rejects.toThrow();
    }
  });
});

describe("the app's access token", () => {
  const groupsAs = async (maybeToken: Option.Option<string>) => answer(() => client(maybeToken).query(makeFunctionReference<"query">("connectors:groups"), {}));

  test("lets a member read the organization's connectors, grouped, and only an owner may connect", async () => {
    const asOwner = decodeGroups(await groupsAs(Option.some(await personToken())));
    expect(asOwner.canConnect).toBe(true);
    const mounts = asOwner.categories.flatMap((category) => category.connectors.map(({ mount }) => mount));
    expect([...new Set(mounts)].sort()).toEqual(["computeDigitalOcean", "github", "signer"]);
    const gitHost = Option.getOrThrow(Arr.findFirst(asOwner.categories, (category) => category.kind === "git-host"));
    const githubConnector = Option.getOrThrow(Arr.head(gitHost.connectors));
    const githubConnections = (await organizationConnections()).filter(({ system }) => system === "github").map(({ connection }) => connection);
    expect(githubConnections.length).toBeGreaterThan(0);
    expect(githubConnector.connections.map(({ connectionId }) => connectionId).sort()).toEqual(githubConnections.sort());
    expect(githubConnector.connect).toEqual(Option.none());
    expect(githubConnector.connectHosts).toEqual(["app"]);
    expect(githubConnector.connectOptions).toEqual([
      { id: "personal-account", steps: [{ kind: "device-code" }, { kind: "done" }] },
      { id: "jive-app", steps: [{ kind: "device-code" }, { kind: "done" }] },
    ]);
    const computeCategory = Option.getOrThrow(Arr.findFirst(asOwner.categories, (category) => category.kind === "compute"));
    const digitalOcean = Option.getOrThrow(Arr.head(computeCategory.connectors));
    expect(digitalOcean).toMatchObject({ mount: "computeDigitalOcean", connect: Option.none(), connectHosts: [] });
    expect(decodeGroups(await groupsAs(Option.some(await personToken({ role: "member" })))).canConnect).toBe(false);
  });

  test.each([
    {
      name: "for another organization",
      token: () => personToken({ organization: "other" }),
    },
    { name: "expired", token: () => personToken({ expired: true }) },
    { name: "malformed", token: async () => "invalid" },
    { name: "a job's token", token: () => jobToken() },
    { name: "a CI session token", token: async () => (await exchangeCiSession(Option.some(await jobToken()))).sessionToken },
  ])("refuses a token $name", async ({ token }) => {
    expect(decodeRefused(await groupsAs(Option.some(await token()))).status).toBe("refused");
  });

  test("starts no sign-in for a member, and none that needs a redirect back", async () => {
    expect(
      decodeRefused(await action(Option.some(await personToken({ role: "member" })), "connectors:startSignIn", { mount: "github", inputs: {} })).reason,
    ).toBe("Only an owner of this organization may connect it.");
    expect(
      decodeRefused(await action(Option.some(await personToken()), "connectors:startSignIn", { mount: "computeDigitalOcean", inputs: { region: "nyc2" } }))
        .reason,
    ).toContain("redirect back to Jive");
    expect(decodeRefused(await action(Option.some(await personToken()), "connectors:pollSignIn", { mount: "nope", requestId: "r" })).reason).toBe(
      "This connector sign-in is unavailable.",
    );
  });
});
