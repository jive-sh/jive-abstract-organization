import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Option, Schema } from "effect";
import { BuildPlan, PACKAGE_SCHEMA_FILE, PACKAGE_SCHEMA_REF, renderPackageSchema, UnifiedDeployPlan, type PipelineContext } from "jive-abstract-library";
import { PackageJsonSchema } from "../src/deploy/manifest";

/**
 * The real CLI's hooks, run as the shared pipeline runs them. The pipeline reads `build-plan`'s, legacy `get-config`'s,
 * and `deploy-plan`'s stdout and drops it when the hook fails, so stdout holds only a hook's contracted answer and
 * every log and failure is on stderr. Each hook runs with only `PATH` and a scratch `HOME` (no inherited `JIVE_*` or
 * CI variables), so outer `Build & Audit` CI legs never leak into child subprocesses and none reaches GitHub or Jive's
 * server unless explicitly configured.
 */
const scratch = resolve(import.meta.dir, "../.home/hook-output-test");
const withPlanManifest = resolve(scratch, "with-plan-manifest");
const withUrlManifest = resolve(scratch, "with-url-manifest");
const withLegacyManifest = resolve(scratch, "with-legacy-manifest");
const withLegacyNoPrManifest = resolve(scratch, "with-legacy-no-pr-manifest");
const withConnector = resolve(scratch, "with-connector");
const withoutOrganization = resolve(scratch, "without-organization");
const withoutManifest = resolve(scratch, "without-manifest");

// Several tests spawn multiple Bun CLI subprocesses sequentially.
setDefaultTimeout(30_000);

const LEGACY_CICD = {
  deploy: {
    verb: "Deploy to",
    branches: { main: ["Production"] },
    previews: false,
    sequentially: true,
  },
  runsOnPullRequests: true,
  runsOn: "ubuntu-latest",
  requiredSecrets: [],
};

const PLAN_SCRIPTS = {
  "jive:cicd:build:plan": "jive-organization cicd build-plan",
  "jive:cicd:build": "jive-organization cicd build",
  "jive:cicd:audit": "jive-organization cicd audit",
  "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
  "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
  "jive:cicd:deploy": "jive-organization cicd deploy",
};

const LEGACY_SCRIPTS = {
  "jive:cicd:get-config": "jive-organization cicd get-config",
  "jive:cicd:build": "jive-organization cicd build",
  "jive:cicd:audit": "jive-organization cicd audit",
  "jive:cicd:deploy:plan": "jive-organization cicd deploy-plan",
  "jive:cicd:upload-artifacts": "jive-organization cicd upload-artifacts",
  "jive:cicd:deploy": "jive-organization cicd deploy",
};

const basePackageFields = {
  $schema: "./package.schema.json",
  name: "acme-organization",
  version: "0.1.0",
  license: "MIT",
  private: true,
  type: "module",
};

const MAIN_COMMIT_CONTEXT: PipelineContext = {
  provider: "Github",
  repository: { owner: "acme-gh", name: "organization" },
  sourceBranch: "main",
  sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  event: { type: "COMMIT" },
};

const FEATURE_COMMIT_CONTEXT: PipelineContext = {
  ...MAIN_COMMIT_CONTEXT,
  sourceBranch: "verify/build-plan-aot",
};

const PULL_REQUEST_CONTEXT: PipelineContext = {
  ...MAIN_COMMIT_CONTEXT,
  sourceBranch: "feature/test",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

const decodeBuildPlan = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" });
const decodeUnifiedDeployPlan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" });

beforeAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  for (const directory of [
    withPlanManifest,
    withUrlManifest,
    withLegacyManifest,
    withLegacyNoPrManifest,
    withConnector,
    withoutOrganization,
    withoutManifest,
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(
    resolve(withPlanManifest, "package.json"),
    JSON.stringify({
      ...basePackageFields,
      scripts: PLAN_SCRIPTS,
      jive: { organization: { name: "acme" } },
    }),
  );
  writeFileSync(
    resolve(withUrlManifest, "package.json"),
    JSON.stringify({
      ...basePackageFields,
      scripts: PLAN_SCRIPTS,
      jive: { organization: { name: "acme", url: "https://manifest-acme.convex.cloud" } },
    }),
  );
  writeFileSync(
    resolve(withLegacyManifest, "package.json"),
    JSON.stringify({
      ...basePackageFields,
      scripts: LEGACY_SCRIPTS,
      jive: { cicd: LEGACY_CICD, organization: { name: "acme" } },
    }),
  );
  writeFileSync(
    resolve(withLegacyNoPrManifest, "package.json"),
    JSON.stringify({
      ...basePackageFields,
      scripts: PLAN_SCRIPTS,
      jive: {
        cicd: { ...LEGACY_CICD, runsOn: ["self-hosted", "linux"], runsOnPullRequests: false },
        organization: { name: "acme" },
      },
    }),
  );
  writeFileSync(
    resolve(withConnector, "package.json"),
    JSON.stringify({
      ...basePackageFields,
      scripts: PLAN_SCRIPTS,
      jive: { organization: { name: "acme", connect: [{ mount: "packageRegistryNpm", variable: "REGISTRY_TOKEN", reach: ["*"] }] } },
    }),
  );
  writeFileSync(resolve(withoutOrganization, "package.json"), JSON.stringify({ ...basePackageFields, scripts: PLAN_SCRIPTS, jive: {} }));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PATH = Option.getOrThrow(Option.fromUndefinedOr(process.env["PATH"]));

const runHook = async (input: { readonly hook: string; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) => {
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/entrypoints/jive-organization.ts"), "cicd", input.hook], {
    cwd: input.cwd,
    env: { PATH, HOME: scratch, ...input.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { stdout, stderr, exitCode: await child.exited };
};

const hooks = ["build-plan", "get-config", "build", "audit", "deploy-plan", "upload-artifacts", "deploy"].map((hook) => ({ hook }));

test.each(hooks)("$hook reports its failure on stderr and prints nothing on stdout", async ({ hook }) => {
  const result = await runHook({ hook, cwd: withoutManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(resolve(withoutManifest, "package.json"));
});

test("build-plan prints a strict BuildPlan with zero secrets for migrated manifests", async () => {
  for (const env of [{}, { JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT) }, { JIVE_PIPELINE_CONTEXT: JSON.stringify(PULL_REQUEST_CONTEXT) }]) {
    const result = await runHook({ hook: "build-plan", cwd: withPlanManifest, env });
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(decodeBuildPlan(result.stdout)).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  }
});

test("build-plan keeps build and assemble secret-free even when jive.organization.connect declares deploy variables", async () => {
  const result = await runHook({
    hook: "build-plan",
    cwd: withConnector,
    env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT) },
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(decodeBuildPlan(result.stdout)).toEqual({
    tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
    ordering: "parallel",
  });
});

test("build-plan honors legacy jive.cicd runsOn and runsOnPullRequests: false", async () => {
  const commitResult = await runHook({
    hook: "build-plan",
    cwd: withLegacyNoPrManifest,
    env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT) },
  });
  expect(commitResult.exitCode).toBe(0);
  expect(decodeBuildPlan(commitResult.stdout)).toEqual({
    tasks: [{ id: "base", runsOn: ["self-hosted", "linux"], requiredSecrets: [] }],
    ordering: "parallel",
  });

  const prResult = await runHook({
    hook: "build-plan",
    cwd: withLegacyNoPrManifest,
    env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(PULL_REQUEST_CONTEXT) },
  });
  expect(prResult.exitCode).toBe(0);
  expect(decodeBuildPlan(prResult.stdout)).toEqual({ tasks: [], ordering: "parallel" });
});

test("build-plan fails on stderr with empty stdout for invalid manifest or malformed JIVE_PIPELINE_CONTEXT", async () => {
  const invalidManifest = await runHook({ hook: "build-plan", cwd: withoutOrganization, env: {} });
  expect(invalidManifest.exitCode).not.toBe(0);
  expect(invalidManifest.stdout).toBe("");
  expect(invalidManifest.stderr).toContain("organization");

  const invalidContext = await runHook({ hook: "build-plan", cwd: withPlanManifest, env: { JIVE_PIPELINE_CONTEXT: "{not-json" } });
  expect(invalidContext.exitCode).not.toBe(0);
  expect(invalidContext.stdout).toBe("");
  expect(invalidContext.stderr).toContain("JIVE_PIPELINE_CONTEXT for build-plan is malformed");
});

test("unified deploy-plan returns empty tasks on non-deploying runs without contacting OIDC or Jive's server", async () => {
  for (const context of [FEATURE_COMMIT_CONTEXT, PULL_REQUEST_CONTEXT]) {
    const result = await runHook({
      hook: "deploy-plan",
      cwd: withPlanManifest,
      env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(context) },
    });
    expect(result.exitCode).toBe(0);
    expect(decodeUnifiedDeployPlan(result.stdout)).toEqual({ tasks: [], ordering: "sequential" });
    expect(result.stderr).toContain("Skipping deploy:");
  }
});

test("unified deploy-plan requires JIVE_PIPELINE_CONTEXT when JIVE_DEPLOY_ENVIRONMENT is unset", async () => {
  const result = await runHook({ hook: "deploy-plan", cwd: withPlanManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("JIVE_PIPELINE_CONTEXT is not set");
});

test("unified deploy-plan on a deploying run names its OIDC failure on stderr without repeating the bearer", async () => {
  const noToken = await runHook({
    hook: "deploy-plan",
    cwd: withPlanManifest,
    env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT) },
  });
  expect(noToken.exitCode).not.toBe(0);
  expect(noToken.stdout).toBe("");
  expect(noToken.stderr).toContain("the organization acme has no Convex server on Jive: GitHub Actions gave the job no ID token for https://api.jive.sh");

  const github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("refused", { status: 403 }) });
  const refused = await runHook({
    hook: "deploy-plan",
    cwd: withPlanManifest,
    env: {
      JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT),
      ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url.origin}/oidc`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
    },
  });
  await github.stop(true);
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("GitHub answered 403");
  expect(refused.stderr).not.toContain("request-secret");
});

test("legacy deploy-plan (JIVE_DEPLOY_ENVIRONMENT set) names its cause on stderr without repeating the bearer", async () => {
  const noToken = await runHook({ hook: "deploy-plan", cwd: withLegacyManifest, env: { JIVE_DEPLOY_ENVIRONMENT: "Production" } });
  expect(noToken.exitCode).not.toBe(0);
  expect(noToken.stdout).toBe("");
  expect(noToken.stderr).toContain("the organization acme has no Convex server on Jive: GitHub Actions gave the job no ID token for https://api.jive.sh");

  const github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("refused", { status: 403 }) });
  const refused = await runHook({
    hook: "deploy-plan",
    cwd: withLegacyManifest,
    env: {
      JIVE_DEPLOY_ENVIRONMENT: "Production",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url.origin}/oidc`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret",
    },
  });
  await github.stop(true);
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("GitHub answered 403");
  expect(refused.stderr).not.toContain("request-secret");
});

test("get-config fails cleanly on migrated manifests without jive.cicd and on invalid manifests", async () => {
  const missingCicd = await runHook({ hook: "get-config", cwd: withPlanManifest, env: {} });
  expect(missingCicd.exitCode).not.toBe(0);
  expect(missingCicd.stdout).toBe("");
  expect(missingCicd.stderr).toContain("jive.cicd is missing from package.json");
  expect(missingCicd.stderr).toContain("jive:cicd:build:plan");

  const invalid = await runHook({ hook: "get-config", cwd: withoutOrganization, env: {} });
  expect(invalid.exitCode).not.toBe(0);
  expect(invalid.stdout).toBe("");
  expect(invalid.stderr).toContain("organization");
});

test("unified deploy-plan resolves JIVE_ORGANIZATION_URL and jive.organization.url directly without OIDC or Jive's server", async () => {
  const fromEnv = await runHook({
    hook: "deploy-plan",
    cwd: withPlanManifest,
    env: {
      JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT),
      JIVE_ORGANIZATION_URL: "https://direct-acme.convex.cloud/",
    },
  });
  expect(fromEnv.exitCode).toBe(0);
  expect(decodeUnifiedDeployPlan(fromEnv.stdout)).toEqual({
    tasks: [
      { name: "Deploy to Production", environment: "Production", url: "https://direct-acme.convex.cloud", runsOn: "ubuntu-latest", requiredSecrets: [] },
    ],
    ordering: "sequential",
  });

  const fromManifest = await runHook({
    hook: "deploy-plan",
    cwd: withUrlManifest,
    env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(MAIN_COMMIT_CONTEXT) },
  });
  expect(fromManifest.exitCode).toBe(0);
  expect(decodeUnifiedDeployPlan(fromManifest.stdout)).toEqual({
    tasks: [
      { name: "Deploy to Production", environment: "Production", url: "https://manifest-acme.convex.cloud", runsOn: "ubuntu-latest", requiredSecrets: [] },
    ],
    ordering: "sequential",
  });
});

test("deploy fails fast on conflicting explicit keys or explicit keys in JIVE_KEYLESS_DEPLOY_ONLY mode", async () => {
  const conflicting = await runHook({
    hook: "deploy",
    cwd: withPlanManifest,
    env: {
      ...DEPLOY_JOB,
      CONVEX_DEPLOY_KEY: "prod:acme|key",
      CONVEX_SELF_HOSTED_ADMIN_KEY: "admin-key",
    },
  });
  expect(conflicting.exitCode).not.toBe(0);
  expect(conflicting.stdout).toBe("");
  expect(conflicting.stderr).toContain("Both CONVEX_DEPLOY_KEY and CONVEX_SELF_HOSTED_ADMIN_KEY are set");

  const forbidden = await runHook({
    hook: "deploy",
    cwd: withPlanManifest,
    env: {
      ...DEPLOY_JOB,
      JIVE_KEYLESS_DEPLOY_ONLY: "true",
      CONVEX_DEPLOY_KEY: "prod:acme|key",
    },
  });
  expect(forbidden.exitCode).not.toBe(0);
  expect(forbidden.stdout).toBe("");
  expect(forbidden.stderr).toContain("JIVE_KEYLESS_DEPLOY_ONLY forbids CONVEX_DEPLOY_KEY");
});

test("deploy's failure outside GitHub Actions is on stderr", async () => {
  const result = await runHook({ hook: "deploy", cwd: withPlanManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("GitHub Actions must identify the source repository");
});

/** What GitHub sets in a deploy job of acme's own repository. */
const DEPLOY_JOB = { GITHUB_REPOSITORY: "acme-gh/app", GITHUB_REPOSITORY_ID: "42", GITHUB_REPOSITORY_OWNER: "acme-gh", GITHUB_REPOSITORY_OWNER_ID: "1001" };

test.each([
  { missing: "GITHUB_REPOSITORY", said: "GitHub Actions must identify the source repository" },
  { missing: "GITHUB_REPOSITORY_ID", said: "GitHub Actions must identify the source repository" },
  { missing: "GITHUB_REPOSITORY_OWNER", said: "the deploy runs only in a GitHub Actions job, which names its repository's owner" },
  { missing: "GITHUB_REPOSITORY_OWNER_ID", said: "the deploy runs only in a GitHub Actions job, which names its repository's owner" },
])("a deploy without $missing stops before it asks for a server", async ({ missing, said }) => {
  const env = Object.fromEntries(Object.entries(DEPLOY_JOB).filter(([name]) => name !== missing));
  const result = await runHook({ hook: "deploy", cwd: withPlanManifest, env });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain(said);
});

const UNSET: ReadonlyArray<{ readonly given: string; readonly env: Readonly<Record<string, string>> }> = [
  { given: "no value", env: {} },
  { given: "an empty value", env: { REGISTRY_TOKEN: "" } },
];
test.each([...UNSET])("a deploy stops when a connector's variable has $given", async ({ env }) => {
  const result = await runHook({ hook: "deploy", cwd: withConnector, env: { ...DEPLOY_JOB, ...env } });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("the deploy job has no REGISTRY_TOKEN, which connects packageRegistryNpm");
});

test("an unknown hook's usage error is on stderr", async () => {
  const result = await runHook({ hook: "unknown", cwd: withPlanManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Unknown command 'unknown' for 'jive-organization cicd'.");
});

test("get-config prints only the jive block on stdout for legacy manifests with jive.cicd", async () => {
  const result = await runHook({ hook: "get-config", cwd: withLegacyManifest, env: {} });
  expect(result).toEqual({ stdout: `${JSON.stringify({ cicd: LEGACY_CICD, organization: { name: "acme" } })}\n`, stderr: "", exitCode: 0 });
});

test("get-config keeps stdout pure JSON in CI while emitting telemetry only on stderr", async () => {
  const result = await runHook({ hook: "get-config", cwd: withLegacyManifest, env: { GITHUB_ACTIONS: "true" } });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${JSON.stringify({ cicd: LEGACY_CICD, organization: { name: "acme" } })}\n`);
  expect(result.stderr).toContain("jive telemetry:");
});

test.each([{ hook: "build" }, { hook: "upload-artifacts" }])("$hook logs on stderr and prints nothing on stdout", async ({ hook }) => {
  const result = await runHook({ hook, cwd: withPlanManifest, env: {} });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Nothing to");
});

test("build writes package.schema.json, inserts $schema when absent, and rejects invalid manifests while keeping schema up to date", async () => {
  const noSchemaDir = resolve(scratch, "build-no-schema");
  mkdirSync(noSchemaDir, { recursive: true });
  const { $schema: _omit, ...withoutSchema } = basePackageFields;
  writeFileSync(resolve(noSchemaDir, "package.json"), JSON.stringify({ ...withoutSchema, scripts: PLAN_SCRIPTS, jive: { organization: { name: "acme" } } }));

  const built = await runHook({ hook: "build", cwd: noSchemaDir, env: {} });
  expect(built.exitCode).toBe(0);
  expect(built.stdout).toBe("");
  expect(existsSync(resolve(noSchemaDir, PACKAGE_SCHEMA_FILE))).toBe(true);
  expect(readFileSync(resolve(noSchemaDir, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
  expect(readFileSync(resolve(noSchemaDir, "package.json"), "utf8")).toContain(`"$schema": "${PACKAGE_SCHEMA_REF}"`);

  const invalidDir = resolve(scratch, "build-invalid-manifest");
  mkdirSync(invalidDir, { recursive: true });
  writeFileSync(resolve(invalidDir, "package.json"), JSON.stringify({ ...basePackageFields, scripts: PLAN_SCRIPTS, jive: { organization: { name: "" } } }));
  const failed = await runHook({ hook: "build", cwd: invalidDir, env: {} });
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stdout).toBe("");
  expect(failed.stderr).toContain("package.json does not match the abstract's schema");
  expect(readFileSync(resolve(invalidDir, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
});

test("build accepts JIVE_BUILD_TARGET=base and rejects platform and unknown targets", async () => {
  const baseResult = await runHook({ hook: "build", cwd: withPlanManifest, env: { JIVE_BUILD_TARGET: "base" } });
  expect(baseResult.exitCode).toBe(0);
  expect(baseResult.stdout).toBe("");
  expect(baseResult.stderr).toContain("Nothing to build");

  for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"]) {
    const unknownBuild = await runHook({ hook: "build", cwd: withPlanManifest, env: { JIVE_BUILD_TARGET: target } });
    expect(unknownBuild.exitCode).not.toBe(0);
    expect(unknownBuild.stdout).toBe("");
    expect(unknownBuild.stderr).toContain(`Unknown JIVE_BUILD_TARGET "${target}". Expected "base".`);
  }

  const unknownAudit = await runHook({ hook: "audit", cwd: withPlanManifest, env: { JIVE_BUILD_TARGET: "windows-x64" } });
  expect(unknownAudit.exitCode).not.toBe(0);
  expect(unknownAudit.stdout).toBe("");
  expect(unknownAudit.stderr).toContain('Unknown JIVE_BUILD_TARGET "windows-x64". Expected "base".');
});
