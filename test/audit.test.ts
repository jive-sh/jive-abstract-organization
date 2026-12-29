import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, pipe, Record, Schema } from "effect";
import { encodeTemplate, renderTemplate, type TemplateFile } from "jive-abstract-abstraction";
import { CI_STEP_TIMINGS_ENV, CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV, currentEnvironment } from "jive-abstract-library";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../package.json";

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
const audit = (organization: string, extraEnv: Readonly<Record<string, string>> = {}) =>
  run([process.execPath, join(checkout, "src/entrypoints/jive-organization.ts"), "cicd", "audit"], organization, extraEnv);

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
  expect(await run(["git", "init", "--quiet", "."], created)).toEqual({ exitCode: 0, output: "" });
  expect((await run(["git", "add", "--all"], created)).exitCode).toBe(0);
});

test("a new organization passes, with every file of it read by every check", async () => {
  const { exitCode, output } = await audit(created);
  expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
  expect(output).toContain("--noEmit -p tsconfig.json");
  // Its deploy test needs a server on this machine, so it has a name `bun test` doesn't find.
  expect(output).toContain("Nothing to test: the package has no test file");
  const files = [...new Bun.Glob("{src,test}/**/*.ts").scanSync(created)].length;
  expect(output).toContain(`0 problem(s) in ${files} files`);
  expect(output).not.toContain("leave out");
  expect(output).not.toContain("The type check doesn't read");
});

describe("an organization fails", () => {
  const MISTAKES = [
    {
      name: "a null",
      file: "src/convex/banner.ts",
      text: "export const banner = null;\n",
      says: ["null is banned", "src/convex/banner.ts:1:23"],
      check: "bun lint",
    },
    {
      name: "a value that can be undefined, used as it comes",
      file: "src/convex/banner.ts",
      text: `export const banner = [new Map([["a", 1]]).get("a")];\n`,
      says: ["Option.fromUndefinedOr", "src/convex/banner.ts:1:24"],
      check: "type-aware rules",
    },
    {
      name: "a file that isn't formatted",
      file: "src/convex/banner.ts",
      text: "export const banner   = 'Hello'\n",
      says: ["src/convex/banner.ts\n"],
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
    expect(output.split("\n").filter((line) => line.startsWith("✗"))).toEqual([expect.stringContaining(`✗ ${check}`)]);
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

test("audit validates exported organizationDefinition and rejects mismatched organization names or missing exports", async () => {
  const wrongName = mkdtempSync(join(scratch, "orgdef-wrong-name-"));
  cpSync(created, wrongName, { recursive: true, verbatimSymlinks: true });
  await Bun.write(
    join(wrongName, "src/convex/organizationDefinition.ts"),
    [
      `import { createOrganization, ORGANIZATION_DEFAULTS } from "jive-abstract-organization/app/index.js";`,
      ``,
      `export const organizationDefinition = createOrganization({`,
      `  ...ORGANIZATION_DEFAULTS,`,
      `  name: "wrong-org-name",`,
      `});`,
      ``,
    ].join("\n"),
  );
  await run(["git", "add", "--all"], wrongName);
  const wrongResult = await audit(wrongName);
  expect(wrongResult.exitCode).not.toBe(0);
  expect(wrongResult.output).toContain("wrong-org-name");

  const missingExport = mkdtempSync(join(scratch, "orgdef-missing-"));
  await Bun.write(
    join(missingExport, "package.json"),
    JSON.stringify({ name: NAMES.name, type: "module", jive: { organization: { name: NAMES.organization } } }),
  );
  await Bun.write(join(missingExport, "tsconfig.json"), JSON.stringify({ extends: "jive-abstract-organization/tsconfig.package.json" }));
  await Bun.write(join(missingExport, "renovate.json"), await Bun.file(join(checkout, "src/template/renovate.json")).text());
  await Bun.write(join(missingExport, "src/convex/organizationDefinition.ts"), `export const somethingElse = 1;\n`);
  await install(missingExport);
  expect(await run(["git", "init", "--quiet", "."], missingExport)).toEqual({ exitCode: 0, output: "" });
  expect((await run(["git", "add", "--all"], missingExport)).exitCode).toBe(0);
  const missingResult = await audit(missingExport);
  expect(missingResult.exitCode).not.toBe(0);
  expect(missingResult.output).toContain("must export `organizationDefinition`");
});

test("audit handles JIVE_BUILD_TARGET=base cleanly and rejects unknown targets", async () => {
  const baseResult = await audit(created, { JIVE_BUILD_TARGET: "base" });
  expect({ exitCode: baseResult.exitCode, output: baseResult.exitCode === 0 ? "" : baseResult.output }).toEqual({ exitCode: 0, output: "" });

  const unknownResult = await audit(created, { JIVE_BUILD_TARGET: "darwin-arm64" });
  expect(unknownResult.exitCode).not.toBe(0);
  expect(unknownResult.output).toContain('Unknown JIVE_BUILD_TARGET "darwin-arm64". Expected "base".');
});
