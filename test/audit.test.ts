import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, pipe, Record, Schema } from "effect";
import { encodeTemplate, renderTemplate, type TemplateFile } from "jive-abstract-abstraction";
import {
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  currentEnvironment,
  PACKAGE_SCHEMA_FILE,
  PACKAGE_SCHEMA_REF,
  renderPackageSchema,
} from "jive-abstract-library";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../package.json";
import { PackageJsonSchema } from "../src/deploy/manifest";

/**
 * The audit of an organization, as its pipeline runs it, on one that `jive create organization` writes: as it is, then
 * with one mistake at a time, each of which must fail it.
 */
// Each audit type-checks and lints, which takes up to a minute on a busy machine.
setDefaultTimeout(300_000);

const checkout = resolve(import.meta.dir, "..");
/** Outside this repository, whose .gitignore and node_modules folder would hide a package in it from the linter. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "created-organization-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** The template's names are replaced by longer ones: a line one of them makes too long fails the format check. */
const NAMES = { name: "a-rather-long-organization-package", organization: "a-rather-long-organization-name" };
const created = join(scratch, "created");

const ISOLATED_CI_ENV_VARS = new Set([
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
]);

/** This process's environment without a Convex credential or outer CI/telemetry/JIVE_* vars. */
const env = {
  ...Record.filter(currentEnvironment(), (_value, name) => !name.startsWith("CONVEX_") && !name.startsWith("JIVE_") && !ISOLATED_CI_ENV_VARS.has(name)),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
};
const run = async (command: ReadonlyArray<string>, cwd: string, extraEnv: Readonly<Record<string, string>> = {}) => {
  const child = Bun.spawn([...command], { cwd, env: { ...env, ...extraEnv }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, output: `${stdout}${stderr}` };
};
const cliEntrypoint = join(checkout, "src/entrypoints/jive-organization.ts");
const build = (organization: string, extraEnv: Readonly<Record<string, string>> = {}) =>
  run([process.execPath, cliEntrypoint, "cicd", "build"], organization, extraEnv);
const audit = (organization: string, extraEnv: Readonly<Record<string, string>> = {}, extraArgs: ReadonlyArray<string> = []) =>
  run([process.execPath, cliEntrypoint, "cicd", "audit", ...extraArgs], organization, extraEnv);

const readFiles = async (directory: string): Promise<ReadonlyArray<TemplateFile>> => {
  const paths = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: directory, dot: true }));
  return await Promise.all(
    paths.filter((path) => !path.includes("node_modules/")).map(async (path) => ({ path, contents: await Bun.file(join(directory, path)).text() })),
  );
};
/** Installs what a new organization depends on: what this checkout has, and the checkout itself as npm would have it. */
const install = async (organization: string) => {
  const installed = join(checkout, "node_modules");
  mkdirSync(join(organization, "node_modules"));
  for (const name of readdirSync(installed).filter((each) => each !== manifest.name))
    symlinkSync(join(installed, name), join(organization, "node_modules", name));
  const abstract = join(organization, "node_modules", manifest.name);
  for (const path of ["app", "src", "tsconfig.package.json"]) {
    mkdirSync(abstract, { recursive: true });
    symlinkSync(join(checkout, path), join(abstract, path));
  }
  await Bun.write(
    join(abstract, "package.json"),
    JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      type: "module",
      exports: { ".": "./src/index.ts", "./app/*": "./app/*", "./tsconfig.package.json": "./tsconfig.package.json" },
    }),
  );
};

beforeAll(async () => {
  const { files } = encodeTemplate({ files: await readFiles(join(checkout, "src/template")), replacements: manifest.jive.abstract.replacements });
  for (const { path, contents } of await Effect.runPromise(pipe(renderTemplate({ files, inputs: NAMES }), Effect.provide(BunFileSystem.layer))))
    await Bun.write(join(created, path), contents);
  await install(created);
  const built = await build(created);
  expect({ exitCode: built.exitCode, output: built.exitCode === 0 ? "" : built.output }).toEqual({ exitCode: 0, output: "" });
  expect(await run(["git", "init", "--quiet", "-b", "main", "."], created)).toEqual({ exitCode: 0, output: "" });
  expect((await run(["git", "add", "--all"], created)).exitCode).toBe(0);
});

test("a new organization passes, with every file of it read by every check", async () => {
  const { exitCode, output } = await audit(created);
  expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
  expect(output).toContain("--noEmit -p tsconfig.json");
  // Its deploy test needs a server on this machine, so it has a name `bun test` doesn't find.
  expect(output).toContain("Nothing to test: the package has no test file");
  expect(output).toContain("Running test/deploy.local.ts against fresh local Convex backend at http://127.0.0.1:");
  expect(output).toContain("Local deploy test (test/deploy.local.ts) passed");
  expect(existsSync(join(created, "dist/.convex"))).toBe(false);
  expect(existsSync(join(created, "dist/.env.local"))).toBe(false);
  const files = [...new Bun.Glob("{src,test}/**/*.ts").scanSync(created)].length;
  expect(output).toContain(`0 problem(s) in ${files} files`);
  expect(output).not.toContain("leave out");
  expect(output).not.toContain("The type check doesn't read");
});

describe("an organization fails", () => {
  const MISTAKES = [
    {
      name: "a null",
      file: "src/banner.ts",
      text: "export const banner = null;\n",
      says: ["null is banned", "src/banner.ts:1:23"],
      check: "bun lint",
    },
    {
      name: "a value that can be undefined, used as it comes",
      file: "src/banner.ts",
      text: `export const banner = [new Map([["a", 1]]).get("a")];\n`,
      says: ["Option.fromUndefinedOr", "src/banner.ts:1:24"],
      check: "type-aware rules",
    },
    {
      name: "a file that isn't formatted",
      file: "src/banner.ts",
      text: "export const banner   = 'Hello'\n",
      says: ["src/banner.ts\n"],
      check: "bun fmt",
    },
    {
      name: "a type error in a test",
      file: "test/banner.ts",
      text: "export const banner: string = 1;\n",
      says: ["test/banner.ts(1,14): error TS2322"],
      check: "tsc",
    },
    {
      name: "a failing test",
      file: "test/banner.test.ts",
      text: `import { expect, test } from "bun:test";\n\ntest("fails", () => {\n  expect(1).toBe(2);\n});\n`,
      says: ["(fail) fails"],
      check: "bun test",
    },
  ];
  test.each(MISTAKES)("on $name, and on nothing else", async ({ file, text, says, check }) => {
    const organization = mkdtempSync(join(scratch, "mistake-"));
    cpSync(created, organization, { recursive: true, verbatimSymlinks: true });
    await Bun.write(join(organization, file), text);
    await run(["git", "add", "--all"], organization);
    const { exitCode, output } = await audit(organization);
    expect(exitCode).toBe(1);
    for (const each of says) expect(output).toContain(each);
    expect(output.split("\n").filter((line) => line.startsWith("✗"))).toEqual([expect.stringContaining(`✗ ${check}`), "✗ jive-library cicd audit exited 1"]);
    expect(output).toContain("jive-library cicd audit exited 1");
  });
});

test("the template extends this package's tsconfig and depends on what the audit needs", async () => {
  expect(JSON.parse(await Bun.file(join(checkout, "src/template/tsconfig.json")).text())).toEqual({
    extends: "jive-abstract-organization/tsconfig.package.json",
  });
  expect(manifest.jive.library.copy).toContain("tsconfig.package.json");
  expect(Schema.is(Schema.Struct({ "jive-abstract-library": Schema.String }))(manifest.dependencies)).toBe(true);
});

test("build writes Draft-07 package.schema.json and audit rejects missing, stale, or mismatched schema declarations", async () => {
  const schemaPath = join(created, PACKAGE_SCHEMA_FILE);
  expect(existsSync(schemaPath)).toBe(true);
  expect(readFileSync(schemaPath, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

  const missingSchema = mkdtempSync(join(scratch, "schema-missing-"));
  cpSync(created, missingSchema, { recursive: true, verbatimSymlinks: true });
  rmSync(join(missingSchema, PACKAGE_SCHEMA_FILE));
  const missingResult = await audit(missingSchema);
  expect(missingResult.exitCode).toBe(1);
  expect(missingResult.output).toContain(`${PACKAGE_SCHEMA_FILE} is missing`);
  expect(missingResult.output).toContain("bun run jive:cicd:build");
  expect(missingResult.output).toContain("bun run dev");

  writeFileSync(join(missingSchema, PACKAGE_SCHEMA_FILE), '{"$schema":"http://json-schema.org/draft-07/schema#"}\n');
  const staleResult = await audit(missingSchema);
  expect(staleResult.exitCode).toBe(1);
  expect(staleResult.output).toContain(`${PACKAGE_SCHEMA_FILE} is out of date`);

  writeFileSync(join(missingSchema, PACKAGE_SCHEMA_FILE), renderPackageSchema(PackageJsonSchema));
  const originalPackageJson = readFileSync(join(missingSchema, "package.json"), "utf8");
  writeFileSync(join(missingSchema, "package.json"), originalPackageJson.replace(PACKAGE_SCHEMA_REF, "./other.schema.json"));
  const wrongRefResult = await audit(missingSchema);
  expect(wrongRefResult.exitCode).toBe(1);
  expect(wrongRefResult.output).toContain(`package.json must declare "$schema": "${PACKAGE_SCHEMA_REF}"`);
});

test("audit does not re-run buildOrganization and fails cleanly when dist/convex/tsconfig.json is missing", async () => {
  const unbuilt = mkdtempSync(join(scratch, "unbuilt-"));
  cpSync(created, unbuilt, { recursive: true, verbatimSymlinks: true });
  rmSync(join(unbuilt, "dist"), { recursive: true, force: true });
  const result = await audit(unbuilt);
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("dist/convex/tsconfig.json is missing: run `bun run jive:cicd:build` first");
  expect(existsSync(join(unbuilt, "dist/convex/tsconfig.json"))).toBe(false);
});

test("audit validates exported organizationDefinition and rejects mismatched organization names or missing exports", async () => {
  const wrongName = mkdtempSync(join(scratch, "orgdef-wrong-name-"));
  cpSync(created, wrongName, { recursive: true, verbatimSymlinks: true });
  await Bun.write(
    join(wrongName, "src/index.ts"),
    [
      `import { createOrganization, ORGANIZATION_DEFAULTS } from "jive-abstract-organization";`,
      ``,
      `export const organizationDefinition = createOrganization({`,
      `  ...ORGANIZATION_DEFAULTS,`,
      `  name: "wrong-org-name",`,
      `});`,
      ``,
      `export default organizationDefinition;`,
      ``,
    ].join("\n"),
  );
  await run(["git", "add", "--all"], wrongName);
  const wrongResult = await audit(wrongName);
  expect(wrongResult.exitCode).not.toBe(0);
  expect(wrongResult.output).toContain("wrong-org-name");

  const missingExport = mkdtempSync(join(scratch, "orgdef-missing-"));
  cpSync(created, missingExport, { recursive: true, verbatimSymlinks: true });
  await Bun.write(join(missingExport, "src/index.ts"), `export const somethingElse = 1;\n`);
  await run(["git", "add", "--all"], missingExport);
  const missingResult = await audit(missingExport);
  expect(missingResult.exitCode).not.toBe(0);
  expect(missingResult.output).toContain("must export");
});

test("audit skips organization domain phases on README-only edits against origin/main and runs them with --all", async () => {
  const scoped = mkdtempSync(join(scratch, "scoped-"));
  cpSync(created, scoped, { recursive: true, verbatimSymlinks: true });
  const git = (args: ReadonlyArray<string>) =>
    run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], scoped);
  expect((await git(["commit", "--quiet", "-m", "initial"])).exitCode).toBe(0);
  expect((await git(["update-ref", "refs/remotes/origin/main", "HEAD"])).exitCode).toBe(0);

  writeFileSync(join(scoped, "README.md"), `${readFileSync(join(scoped, "README.md"), "utf8")}\n`);
  const skipped = await audit(scoped);
  expect({ exitCode: skipped.exitCode, output: skipped.exitCode === 0 ? "" : skipped.output }).toEqual({ exitCode: 0, output: "" });
  expect(skipped.output).toContain('Skipping lint extension "convex-scans": no matching affected files');
  expect(skipped.output).toContain('Skipping audit phase "duplicate-abstracts": no matching changed files');
  expect(skipped.output).toContain('Skipping audit phase "generated-convex-typecheck": no matching affected files');
  expect(skipped.output).toContain('Skipping audit phase "organization-definition": no matching affected files');
  expect(skipped.output).toContain('Skipping audit phase "local-deploy-test": no matching affected files');

  const forced = await audit(scoped, {}, ["--all"]);
  expect({ exitCode: forced.exitCode, output: forced.exitCode === 0 ? "" : forced.output }).toEqual({ exitCode: 0, output: "" });
  expect(forced.output).not.toContain('Skipping audit phase "duplicate-abstracts"');
  expect(forced.output).not.toContain('Skipping audit phase "organization-definition"');
  expect(forced.output).not.toContain('Skipping audit phase "generated-convex-typecheck"');
  expect(forced.output).not.toContain('Skipping audit phase "local-deploy-test"');
  expect(forced.output).toContain("Local deploy test (test/deploy.local.ts) passed");
  expect(forced.output).toContain("Running Convex query scan rules");
});

const isReachable = async (targetUrl: string): Promise<boolean> => {
  try {
    await fetch(targetUrl, { signal: AbortSignal.timeout(1_000) });
    return true;
  } catch {
    return false;
  }
};

test("audit stops the local Convex backend and cleans up state when test/deploy.local.ts fails", async () => {
  const failingDeploy = mkdtempSync(join(scratch, "failing-deploy-"));
  cpSync(created, failingDeploy, { recursive: true, verbatimSymlinks: true });
  const recordedUrlFile = join(scratch, "recorded-backend-url.txt");
  await Bun.write(
    join(failingDeploy, "test/deploy.local.ts"),
    [
      'import { expect, test } from "bun:test";',
      'import { writeFileSync } from "node:fs";',
      'import { url } from "./harness";',
      "",
      'test("records backend url and fails", async () => {',
      `  writeFileSync(${JSON.stringify(recordedUrlFile)}, url);`,
      "  const response = await fetch(`${url}/instance_name`);",
      "  expect(response.ok).toBe(true);",
      '  expect("deploy-failed").toBe("ok");',
      "});",
      "",
    ].join("\n"),
  );
  await run(["git", "add", "--all"], failingDeploy);
  const result = await audit(failingDeploy);
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("Local deploy test (test/deploy.local.ts) failed");
  const recordedUrl = readFileSync(recordedUrlFile, "utf8").trim();
  expect(recordedUrl.startsWith("http://127.0.0.1:")).toBe(true);
  expect(await isReachable(`${recordedUrl}/instance_name`)).toBe(false);
  expect(existsSync(join(failingDeploy, "dist/.convex"))).toBe(false);
  expect(existsSync(join(failingDeploy, "dist/.env.local"))).toBe(false);
});

test("audit passes with a single copy of each Jive abstract in bun.lock and fails when a nested duplicate abstract is present", async () => {
  const org = mkdtempSync(join(scratch, "dup-abstracts-"));
  cpSync(created, org, { recursive: true, verbatimSymlinks: true });
  const git = (args: ReadonlyArray<string>) =>
    run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], org);

  const singleLock = `{
    "lockfileVersion": 2,
    "packages": {
      "jive-abstract-organization": ["jive-abstract-organization@0.98.0", "", {}, "sha512-org"],
      "jive-abstract-connector": ["jive-abstract-connector@0.32.0", "", {}, "sha512-conn"],
      "jive-abstract-connector-linux-x64": ["jive-abstract-connector@0.32.0-latest-linux-x64", "", { "os": "linux", "cpu": "x64" }, "sha512-bin"],
      "ws": ["ws@8.21.0", "", {}, "sha512-ws1"],
      "@effect/platform-node-shared/ws": ["ws@8.23.1", "", {}, "sha512-ws2"],
    },
  }\n`;
  writeFileSync(join(org, "bun.lock"), singleLock);
  expect((await git(["add", "--all"])).exitCode).toBe(0);
  expect((await git(["commit", "--quiet", "-m", "initial"])).exitCode).toBe(0);
  expect((await git(["update-ref", "refs/remotes/origin/main", "HEAD"])).exitCode).toBe(0);

  const passing = await audit(org, {}, ["--all"]);
  expect({ exitCode: passing.exitCode, output: passing.exitCode === 0 ? "" : passing.output }).toEqual({ exitCode: 0, output: "" });

  const duplicateLock = `{
    "lockfileVersion": 2,
    "packages": {
      "jive-abstract-organization": ["jive-abstract-organization@0.98.0", "", {}, "sha512-org"],
      "jive-abstract-connector": ["jive-abstract-connector@0.32.0", "", {}, "sha512-conn"],
      "jive-connector-convex/jive-abstract-connector": ["jive-abstract-connector@0.28.0", "", {}, "sha512-nested"],
    },
  }\n`;
  writeFileSync(join(org, "bun.lock"), duplicateLock);

  const failing = await audit(org);
  expect(failing.exitCode).toBe(1);
  expect(failing.output).toContain("jive-abstract-connector");
  expect(failing.output).toContain("0.32.0 (top-level in bun.lock)");
  expect(failing.output).toContain("0.28.0 (nested under jive-connector-convex in bun.lock)");
});

test("dev writes package.schema.json matching cicd build byte-for-byte", async () => {
  const devOrg = mkdtempSync(join(scratch, "dev-"));
  cpSync(created, devOrg, { recursive: true, verbatimSymlinks: true });
  const schemaPath = join(devOrg, PACKAGE_SCHEMA_FILE);
  const builtSchema = readFileSync(schemaPath, "utf8");
  rmSync(schemaPath);

  const dev = Bun.spawn([process.execPath, cliEntrypoint, "dev"], { cwd: devOrg, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  try {
    const deadline = Date.now() + 15_000;
    while (!existsSync(schemaPath) && Date.now() < deadline) {
      await Bun.sleep(50);
    }
  } finally {
    dev.kill();
    await dev.exited;
  }
  expect(existsSync(schemaPath)).toBe(true);
  expect(readFileSync(schemaPath, "utf8")).toBe(builtSchema);
  expect(await new Response(dev.stderr).text()).toContain(`Watching ${devOrg} (package.json)`);
});

test("audit handles JIVE_BUILD_TARGET=base cleanly and rejects platform and unknown targets", async () => {
  const baseResult = await audit(created, { JIVE_BUILD_TARGET: "base" });
  expect({ exitCode: baseResult.exitCode, output: baseResult.exitCode === 0 ? "" : baseResult.output }).toEqual({ exitCode: 0, output: "" });

  for (const target of ["darwin-arm64", "linux-x64", "windows-x64"]) {
    const unknownResult = await audit(created, { JIVE_BUILD_TARGET: target });
    expect(unknownResult.exitCode).not.toBe(0);
    expect(unknownResult.output).toContain(`Unknown JIVE_BUILD_TARGET "${target}". Expected "base".`);
  }
});
