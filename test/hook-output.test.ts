import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Option } from "effect";

/**
 * The real CLI's hooks, run as the shared pipeline runs them. The pipeline reads `get-config`'s and `deploy-plan`'s stdout
 * and drops it when the hook fails, so stdout holds only a hook's contracted answer and every log and failure is on
 * stderr. Each hook runs with only `PATH` and a scratch `HOME`, so none reaches GitHub or Jive's server.
 */
const scratch = resolve(import.meta.dir, "../.home/hook-output-test");
const withManifest = resolve(scratch, "with-manifest");
const withConnector = resolve(scratch, "with-connector");
const withoutOrganization = resolve(scratch, "without-organization");
const withoutManifest = resolve(scratch, "without-manifest");

beforeAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  for (const directory of [withManifest, withConnector, withoutOrganization, withoutManifest]) mkdirSync(directory, { recursive: true });
  writeFileSync(resolve(withManifest, "package.json"), JSON.stringify({ jive: { organization: { name: "acme" } } }));
  writeFileSync(
    resolve(withConnector, "package.json"),
    JSON.stringify({ jive: { organization: { name: "acme", connect: [{ mount: "packageRegistryNpm", variable: "REGISTRY_TOKEN", reach: ["*"] }] } } }),
  );
  writeFileSync(resolve(withoutOrganization, "package.json"), JSON.stringify({ jive: {} }));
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

const hooks = ["get-config", "build", "audit", "deploy-plan", "upload-artifacts", "deploy"].map((hook) => ({ hook }));

test.each(hooks)("$hook reports its failure on stderr and prints nothing on stdout", async ({ hook }) => {
  const result = await runHook({ hook, cwd: withoutManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(resolve(withoutManifest, "package.json"));
});

test("deploy-plan's failure names its cause on stderr: outside GitHub Actions there is no ID token", async () => {
  const result = await runHook({ hook: "deploy-plan", cwd: withManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("the organization acme has no Convex server on Jive: GitHub Actions gave the job no ID token for https://api.jive.sh");
});

test("deploy-plan's failure on stderr never repeats the bearer that asks GitHub for the ID token", async () => {
  const github = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("refused", { status: 403 }) });
  const result = await runHook({
    hook: "deploy-plan",
    cwd: withManifest,
    env: { ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url.origin}/oidc`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret" },
  });
  await github.stop(true);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("GitHub answered 403");
  expect(result.stderr).not.toContain("request-secret");
});

test("get-config's failure on an invalid manifest is on stderr", async () => {
  const result = await runHook({ hook: "get-config", cwd: withoutOrganization, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("organization");
});

test("deploy's failure outside GitHub Actions is on stderr", async () => {
  const result = await runHook({ hook: "deploy", cwd: withManifest, env: {} });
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
  const result = await runHook({ hook: "deploy", cwd: withManifest, env });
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
  const result = await runHook({ hook: "unknown", cwd: withManifest, env: {} });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("usage: jive-organization cicd");
});

test("get-config prints only the jive block on stdout", async () => {
  const result = await runHook({ hook: "get-config", cwd: withManifest, env: {} });
  expect(result).toEqual({ stdout: `${JSON.stringify({ organization: { name: "acme" } })}\n`, stderr: "", exitCode: 0 });
});

test("get-config keeps stdout pure JSON in CI while emitting telemetry only on stderr", async () => {
  const result = await runHook({ hook: "get-config", cwd: withManifest, env: { GITHUB_ACTIONS: "true" } });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(`${JSON.stringify({ organization: { name: "acme" } })}\n`);
  expect(result.stderr).toContain("jive telemetry:");
});

test.each([{ hook: "build" }, { hook: "upload-artifacts" }])("$hook logs on stderr and prints nothing on stdout", async ({ hook }) => {
  const result = await runHook({ hook, cwd: withManifest, env: {} });
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Nothing to");
});
