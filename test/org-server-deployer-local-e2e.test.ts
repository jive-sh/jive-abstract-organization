import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Effect, Option, pipe, Record, Redacted, Result, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../package.json";
import { runCommand } from "../src/deploy/command";
import { DEPLOY_SETUP_DEFAULTS, runAsAdmin } from "../src/deploy/convex-deployer";
import type { IGitHubActionsIdTokens } from "../src/deploy/github-actions-id-token";
import { allocateLocalBackendPorts, DEFAULT_LOCAL_DEPLOY_TEST_DEPS, type LocalBackendProcess } from "../src/deploy/local-deploy-test";
import { ORG_SERVER_DEPLOYER_DEFAULTS, ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, OrgServerDeployer } from "../src/deploy/org-server-deployer";
import { GITHUB_OWNER_ID_VARIABLE, ORGANIZATION_DEPLOY_KEY_VARIABLE, organizationAudience } from "../src/shared/organization-ci";
import { SOURCE_REPOSITORY_ID_VARIABLE } from "../src/shared/source-repository";
import { GITHUB_ACTIONS_ISSUER } from "./github-pipeline";

// Spawns a real anonymous convex-local-backend and runs Convex CLI offline bundling + loopback deploy2.
setDefaultTimeout(240_000);

const E2E_ORG = "e2e-org";
const E2E_OWNER_ID = "1001";
const E2E_REPO_ID = "42";
const E2E_REPO = "jive-sh/e2e-org";
const KID = "key-org-e2e";
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };

const LocalConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    adminKey: Schema.NonEmptyString,
    backendVersion: Schema.NonEmptyString,
    deploymentName: Schema.NonEmptyString,
    instanceSecret: Schema.NonEmptyString,
  }),
);
const EnvSnapshotSchema = Schema.Struct({
  hasDeployKey: Schema.Boolean,
  hasConnectionKey: Schema.Boolean,
  ownerLogin: Schema.String,
  sourceRepository: Schema.String,
});

const decodeLocalConfig = Schema.decodeUnknownSync(LocalConfigSchema);
const decodeEnvSnapshot = Schema.decodeUnknownSync(EnvSnapshotSchema);

const checkout = resolve(import.meta.dir, "..");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "org-keyless-deploy-e2e-")));
const appDir = join(scratch, "org");
const convexDir = join(appDir, "convex");
const convexCli = resolve(appDir, "node_modules", ".bin", "convex");

const encodeBase64Url = (text: string): string => Buffer.from(text).toString("base64url");

const signJwt = async (privateKey: CryptoKey, claims: Readonly<Record<string, unknown>>): Promise<string> => {
  const header = { alg: "RS256", kid: KID, typ: "JWT" };
  const unsigned = `${encodeBase64Url(JSON.stringify(header))}.${encodeBase64Url(JSON.stringify(claims))}`;
  const sig = Buffer.from(await crypto.subtle.sign(RSA.name, privateKey, new TextEncoder().encode(unsigned))).toString("base64url");
  return `${unsigned}.${sig}`;
};

const makeDeployClaims = (overrides: Readonly<Record<string, unknown>> = {}): Readonly<Record<string, unknown>> => {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: GITHUB_ACTIONS_ISSUER,
    sub: `repo:${E2E_REPO}:environment:Production`,
    aud: organizationAudience(E2E_ORG),
    repository_id: E2E_REPO_ID,
    repository_owner_id: E2E_OWNER_ID,
    repository: E2E_REPO,
    workflow_ref: `${E2E_REPO}/.github/workflows/pipeline.yml@refs/heads/main`,
    job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
    ref: "refs/heads/main",
    event_name: "push",
    runner_environment: "github-hosted",
    environment: "Production",
    iat: now - 15,
    exp: now + 300,
    ...overrides,
  };
};

const renderVersionModule = (version: string): string =>
  [
    'import { internalQueryGeneric, queryGeneric } from "convex/server";',
    'import { Option } from "effect";',
    "",
    'const readEnv = (name: string): string => Option.getOrElse(Option.fromUndefinedOr(process.env[name]), () => "");',
    "",
    "export const get = queryGeneric({",
    "  args: {},",
    `  handler: async () => ${JSON.stringify(version)},`,
    "});",
    "",
    "export const envSnapshot = internalQueryGeneric({",
    "  args: {},",
    "  handler: async () => ({",
    '    hasDeployKey: readEnv("ORGANIZATION_DEPLOY_KEY").length > 0,',
    '    hasConnectionKey: readEnv("CONNECTION_KEY").startsWith("1:"),',
    '    ownerLogin: readEnv("ORGANIZATION_GITHUB_OWNER_LOGIN"),',
    '    sourceRepository: readEnv("ORGANIZATION_SOURCE_REPOSITORY"),',
    "  }),",
    "});",
    "",
  ].join("\n");

const installNodeModules = async (targetDir: string): Promise<void> => {
  const installed = join(checkout, "node_modules");
  mkdirSync(join(targetDir, "node_modules"), { recursive: true });
  for (const entry of readdirSync(installed).filter((name) => name !== manifest.name)) {
    symlinkSync(join(installed, entry), join(targetDir, "node_modules", entry));
  }
  const abstractDir = join(targetDir, "node_modules", manifest.name);
  mkdirSync(abstractDir, { recursive: true });
  for (const entry of ["app", "src", "tsconfig.package.json"]) {
    symlinkSync(join(checkout, entry), join(abstractDir, entry));
  }
  await Bun.write(
    join(abstractDir, "package.json"),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      type: "module",
      exports: { ".": "./src/index.ts", "./app/*": "./app/*", "./tsconfig.package.json": "./tsconfig.package.json" },
    }),
  );
};

const writeFixtureApp = (jwksUrl: string): void => {
  mkdirSync(convexDir, { recursive: true });
  const fixtureManifest = { name: "e2e-org-fixture", private: true, type: "module", dependencies: { convex: "*" } };
  writeFileSync(join(appDir, "package.json"), `${JSON.stringify(fixtureManifest)}\n`);
  writeFileSync(join(appDir, "convex.json"), `${JSON.stringify({ functions: "convex" })}\n`);
  writeFileSync(
    join(convexDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        strict: true,
        moduleResolution: "Bundler",
        skipLibCheck: true,
        allowSyntheticDefaultImports: true,
        target: "ESNext",
        lib: ["ES2024", "dom"],
        module: "ESNext",
        isolatedModules: true,
        noEmit: true,
      },
      include: ["./**/*"],
      exclude: ["./_generated"],
    }),
  );
  writeFileSync(join(convexDir, "schema.ts"), 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n');
  writeFileSync(join(convexDir, "version.ts"), renderVersionModule("v1"));
  writeFileSync(
    join(convexDir, "connectors.ts"),
    [
      'import { internalActionGeneric, internalQueryGeneric } from "convex/server";',
      "",
      "export const serverEnvironment = internalActionGeneric({ args: {}, handler: async () => [] });",
      'export const configurePasskeySigners = internalActionGeneric({ args: {}, handler: async () => ({ status: "ok" }) });',
      'export const pendingConvexSelfConnectionTarget = internalQueryGeneric({ args: {}, handler: async () => ({ status: "notInstalled" }) });',
      "export const reconcileDeclaredResources = internalActionGeneric({",
      "  args: {},",
      "  handler: async () => ({ applied: 0, alreadyEnabled: 0, skipped: 0, warnings: [] }),",
      "});",
      "export const readback = internalActionGeneric({ args: {}, handler: async () => [] });",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(convexDir, "ciDeployNode.ts"),
    [
      '"use node";',
      'import { ciDeployPushFunctions } from "jive-abstract-organization/app/ci-deploy/node.js";',
      "",
      "export const { push } = ciDeployPushFunctions();",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(convexDir, "ciDeploy.ts"),
    [
      'import { Option } from "effect";',
      'import { ciDeployFunctions } from "jive-abstract-organization/app/index.js";',
      "",
      "export const { finalize } = ciDeployFunctions({",
      `  organization: ${JSON.stringify(E2E_ORG)},`,
      "  connectors: [],",
      "  workflows: [],",
      "  hasKeys: false,",
      "  hasTeams: false,",
      "  hasWorkflows: false,",
      "  hasObservability: false,",
      "  maybeComputeLauncher: Option.none(),",
      "});",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(convexDir, "http.ts"),
    [
      'import { httpRouter } from "convex/server";',
      'import { Option } from "effect";',
      'import { githubIdentity } from "jive-connector-github";',
      'import { CI_HTTP_DEFAULTS, ciDeployHttpOperations, installCiHttp } from "jive-abstract-organization/app/index.js";',
      "",
      "const http = httpRouter();",
      "installCiHttp(http, {",
      "  ...CI_HTTP_DEFAULTS,",
      `  organization: ${JSON.stringify(E2E_ORG)},`,
      '  installed: [{ mount: "github", identity: githubIdentity, requestedResources: true, modelGroups: false, movesFrom: [] }],',
      "  operations: ciDeployHttpOperations(),",
      `  maybePipelineJwks: Option.some(${JSON.stringify(jwksUrl)}),`,
      "});",
      "export default http;",
      "",
    ].join("\n"),
  );
};

const runWithSpawner = <A, E>(make: (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* make(spawner);
      }),
      Effect.provide(BunServices.layer),
    ),
  );

const baseProcessEnv = (): { readonly PATH: string; readonly HOME: string } => {
  const pathVar = Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => "");
  const rawHome = Option.getOrElse(Option.fromUndefinedOr(process.env["HOME"]), () => "");
  const home = rawHome.trim() !== "" ? rawHome : join(scratch, "home");
  mkdirSync(home, { recursive: true });
  return { PATH: pathVar, HOME: home };
};

const windowsExtraEnv = (): Readonly<Record<string, string>> =>
  Record.getSomes({
    SYSTEMROOT: Option.fromUndefinedOr(process.env["SYSTEMROOT"]),
    COMSPEC: Option.fromUndefinedOr(process.env["COMSPEC"]),
    USERPROFILE: Option.fromUndefinedOr(process.env["USERPROFILE"]),
    APPDATA: Option.fromUndefinedOr(process.env["APPDATA"]),
    LOCALAPPDATA: Option.fromUndefinedOr(process.env["LOCALAPPDATA"]),
  });

const stopBackendProcess = async (backend: LocalBackendProcess): Promise<void> => {
  if (Option.isSome(backend.getExitCode())) return;
  try {
    backend.kill("SIGTERM");
  } catch {
    return;
  }
  let maybeTimer = Option.none<ReturnType<typeof setTimeout>>();
  const exitedCleanly = await Promise.race([
    backend.exited.then(() => true),
    new Promise<boolean>((resolveTimeout) => {
      maybeTimer = Option.some(setTimeout(() => resolveTimeout(false), 10_000));
    }),
  ]).finally(() => {
    if (Option.isSome(maybeTimer)) clearTimeout(maybeTimer.value);
  });
  if (!exitedCleanly && Option.isNone(backend.getExitCode())) {
    try {
      backend.kill("SIGKILL");
    } catch {
      return;
    }
    await backend.exited;
  }
};

describe("OrgServerDeployer keyless deploy E2E against real convex-local-backend", () => {
  let maybeJwksServer = Option.none<ReturnType<typeof Bun.serve>>();
  let maybeBackend = Option.none<LocalBackendProcess>();
  let maybeOwnPrivateKey = Option.none<CryptoKey>();
  let maybeForgedPrivateKey = Option.none<CryptoKey>();
  let cloudUrl = "";
  let siteUrl = "";
  let bootstrapAdminKey = "";

  beforeAll(async () => {
    const [ownPair, forgedPair] = await Promise.all([
      crypto.subtle.generateKey(RSA, true, ["sign", "verify"]),
      crypto.subtle.generateKey(RSA, true, ["sign", "verify"]),
    ]);
    maybeOwnPrivateKey = Option.some(ownPair.privateKey);
    maybeForgedPrivateKey = Option.some(forgedPair.privateKey);
    const publicJwk = { ...(await crypto.subtle.exportKey("jwk", ownPair.publicKey)), kid: KID, alg: "RS256", use: "sig" };

    const jwksServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ keys: [publicJwk] }),
    });
    maybeJwksServer = Option.some(jwksServer);
    const jwksUrl = `${jwksServer.url.origin}/jwks.json`;

    await installNodeModules(appDir);
    writeFixtureApp(jwksUrl);

    const ports = await allocateLocalBackendPorts();
    cloudUrl = `http://127.0.0.1:${ports.cloudPort}`;
    siteUrl = `http://127.0.0.1:${ports.sitePort}`;

    const base = baseProcessEnv();
    const tmpDir = join(scratch, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    const setupEnv: Readonly<Record<string, string>> = {
      ...base,
      ...windowsExtraEnv(),
      TMPDIR: tmpDir,
      CONVEX_TMPDIR: tmpDir,
      CONVEX_AGENT_MODE: "anonymous",
    };

    await runWithSpawner((spawner) =>
      runCommand({
        spawner,
        command: convexCli,
        args: ["dev", "--once", "--skip-push", "--local-cloud-port", String(ports.cloudPort), "--local-site-port", String(ports.sitePort)],
        cwd: appDir,
        env: setupEnv,
        stdoutMayBeShown: true,
        maybeStdin: Option.none(),
      }),
    );

    const stateDir = resolve(appDir, ".convex", "local", "default");
    const config = decodeLocalConfig(readFileSync(resolve(stateDir, "config.json"), "utf8"));
    bootstrapAdminKey = config.adminKey;
    const binaryPath = DEFAULT_LOCAL_DEPLOY_TEST_DEPS.resolveBinary(base.HOME, config.backendVersion);
    if (!existsSync(binaryPath)) {
      throw new Error(`convex-local-backend binary missing at ${binaryPath}`);
    }

    const logPath = join(scratch, "convex-local-backend.log");
    writeFileSync(logPath, "");
    const backend = DEFAULT_LOCAL_DEPLOY_TEST_DEPS.spawnBackend({
      command: [
        binaryPath,
        "--interface",
        "127.0.0.1",
        "--port",
        String(ports.cloudPort),
        "--site-proxy-port",
        String(ports.sitePort),
        "--instance-name",
        config.deploymentName,
        "--instance-secret",
        config.instanceSecret,
        "--disable-beacon",
        "--local-storage",
        resolve(stateDir, "convex_local_storage"),
        resolve(stateDir, "convex_local_backend.sqlite3"),
      ],
      cwd: appDir,
      env: { ...setupEnv, DATABASE_UDF_USER_TIMEOUT_SECONDS: "10" },
      logPath,
    });
    maybeBackend = Option.some(backend);

    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (Option.isSome(backend.getExitCode())) {
        throw new Error(`convex-local-backend exited early:\n${readFileSync(logPath, "utf8")}`);
      }
      const maybeName = await DEFAULT_LOCAL_DEPLOY_TEST_DEPS.fetchInstanceName(cloudUrl);
      if (Option.contains(maybeName, config.deploymentName)) {
        ready = true;
        break;
      }
      await Bun.sleep(250);
    }
    if (!ready) {
      throw new Error(`convex-local-backend did not become ready at ${cloudUrl}:\n${readFileSync(logPath, "utf8")}`);
    }

    // One-time initial bootstrap (simulating organizations:create): push v1 and seal server-local trust boundary env vars.
    await runWithSpawner((spawner) =>
      runCommand({
        spawner,
        command: convexCli,
        args: ["deploy", "--yes", "--url", cloudUrl, "--admin-key", bootstrapAdminKey, "--typecheck", "disable", "--codegen", "disable"],
        cwd: appDir,
        env: { ...base, ...windowsExtraEnv(), CONVEX_DEPLOYMENT: "" },
        stdoutMayBeShown: true,
        maybeStdin: Option.none(),
      }),
    );

    const envRes = await fetch(`${cloudUrl}/api/update_environment_variables`, {
      method: "POST",
      headers: {
        "Authorization": `Convex ${bootstrapAdminKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        changes: [
          { name: ORGANIZATION_DEPLOY_KEY_VARIABLE, value: bootstrapAdminKey },
          { name: GITHUB_OWNER_ID_VARIABLE, value: E2E_OWNER_ID },
          { name: SOURCE_REPOSITORY_ID_VARIABLE, value: E2E_REPO_ID },
        ],
      }),
      redirect: "error",
    });
    if (!envRes.ok) {
      throw new Error(`Bootstrap env update failed with HTTP ${envRes.status}: ${await envRes.text()}`);
    }
  });

  afterAll(async () => {
    if (Option.isSome(maybeBackend)) {
      await stopBackendProcess(maybeBackend.value);
    }
    if (Option.isSome(maybeJwksServer)) {
      await maybeJwksServer.value.stop(true);
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  const makeDeployer = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"], token: string) => {
    const idTokens: IGitHubActionsIdTokens = {
      *idToken() {
        return Redacted.make(token);
      },
    };
    return new OrgServerDeployer({
      ...ORG_SERVER_DEPLOYER_DEFAULTS,
      spawner,
      convex: convexCli,
      cwd: appDir,
      base: baseProcessEnv(),
      idTokens,
      maybeHttpOrigin: Option.some(siteUrl),
    });
  };

  test("refuses forged tokens, sibling repositories, and non-default branches, then completes a full keyless deploy from v1 to v2", async () => {
    const ownKey = Option.getOrThrow(maybeOwnPrivateKey);
    const forgedKey = Option.getOrThrow(maybeForgedPrivateKey);
    const client = new ConvexHttpClient(cloudUrl);
    const versionRef = makeFunctionReference<"query">("version:get");

    expect(await client.query(versionRef, {})).toBe("v1");

    const setup = { ...DEPLOY_SETUP_DEFAULTS, organization: E2E_ORG, githubOwner: { id: E2E_OWNER_ID, login: "jive-sh" } };

    // 1. Forged JWT (signed with untrusted RSA key) is refused (401).
    const forgedToken = await signJwt(forgedKey, makeDeployClaims());
    const forgedOutcome = await runWithSpawner((spawner) =>
      Effect.result(Effect.gen(() => makeDeployer(spawner, forgedToken).deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: cloudUrl, setup }))),
    );
    expect(Result.isFailure(forgedOutcome)).toBe(true);
    const forgedErr = Result.isFailure(forgedOutcome) ? forgedOutcome.failure.message : "";
    expect(forgedErr).toContain("HTTP 401");
    expect(forgedErr).not.toContain(forgedToken);

    // 2. Unauthorized sibling repository (different repository_id) is refused (403).
    const siblingToken = await signJwt(
      ownKey,
      makeDeployClaims({
        sub: "repo:jive-sh/sibling:environment:Production",
        repository_id: "99",
        repository: "jive-sh/sibling",
        workflow_ref: "jive-sh/sibling/.github/workflows/pipeline.yml@refs/heads/main",
      }),
    );
    const siblingOutcome = await runWithSpawner((spawner) =>
      Effect.result(Effect.gen(() => makeDeployer(spawner, siblingToken).deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: cloudUrl, setup }))),
    );
    expect(Result.isFailure(siblingOutcome)).toBe(true);
    expect(Result.isFailure(siblingOutcome) ? siblingOutcome.failure.message : "").toContain("HTTP 403");

    // 3. Non-default branch (refs/heads/feature) is refused (403).
    const branchToken = await signJwt(ownKey, makeDeployClaims({ ref: "refs/heads/feature" }));
    const branchOutcome = await runWithSpawner((spawner) =>
      Effect.result(Effect.gen(() => makeDeployer(spawner, branchToken).deploy({ ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS, url: cloudUrl, setup }))),
    );
    expect(Result.isFailure(branchOutcome)).toBe(true);
    expect(Result.isFailure(branchOutcome) ? branchOutcome.failure.message : "").toContain("HTTP 403");

    // Update fixture code from v1 to v2 before running keyless deploys (OrgServerDeployer receives NO adminKey or deployKey).
    writeFileSync(join(convexDir, "version.ts"), renderVersionModule("v2"));
    const validToken = await signJwt(ownKey, makeDeployClaims());

    // 4. Dry-run validates the offline bundle on the server without committing v2.
    const dryRunResult = await runWithSpawner((spawner) =>
      Effect.gen(() =>
        makeDeployer(spawner, validToken).deploy({
          url: cloudUrl,
          setup,
          dryRun: true,
          maybeMessage: Option.none(),
        }),
      ),
    );
    expect(dryRunResult.push.status).toBe("pushed");
    expect(dryRunResult.push.dryRun).toBe(true);
    expect(dryRunResult.maybeFinalize).toEqual(Option.none());
    expect(await client.query(versionRef, {})).toBe("v1");

    // 5. Full keyless deploy: offline bundle -> upload-url -> storage -> /ci/deploy/push ("use node") -> /ci/deploy/finalize.
    const deployed = await runWithSpawner((spawner) =>
      Effect.gen(() =>
        makeDeployer(spawner, validToken).deploy({
          ...ORG_SERVER_DEPLOY_REQUEST_DEFAULTS,
          url: cloudUrl,
          setup,
          maybeMessage: Option.some("keyless e2e v2"),
        }),
      ),
    );

    expect(deployed.push.status).toBe("pushed");
    expect(deployed.push.dryRun).toBe(false);
    expect(deployed.push.changedComponents).toBeGreaterThanOrEqual(1);
    expect(deployed.maybeFinalize).toEqual(
      Option.some({
        status: "finalized",
        warnings: [],
        readback: { connectors: 0, workflows: 0, computeLauncher: false },
      }),
    );

    // Confirm the live Convex deployment now serves v2 and finalized its server-side environment without leaking the deploy key.
    expect(await client.query(versionRef, {})).toBe("v2");
    const envSnapshot = decodeEnvSnapshot(
      await runAsAdmin({ url: cloudUrl, key: Redacted.make(bootstrapAdminKey) }, { maybeComponent: Option.none(), name: "version:envSnapshot", args: {} }),
    );
    expect(envSnapshot).toEqual({
      hasDeployKey: true,
      hasConnectionKey: true,
      ownerLogin: "jive-sh",
      sourceRepository: E2E_REPO,
    });
  });
});
