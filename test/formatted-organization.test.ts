import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Option, Record, Result, Schema } from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONVEX_CONFIG_FILE, INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE, findKind, type PublishedPackage, type SourceFiles } from "../app/dependencies/kinds";
import { appendToArray, appendToObject, boundNamesOf, withImport } from "../app/dependencies/source-edits";
import { organizationFiles } from "./connector-versions";

/**
 * What Add connector and Add workflow write into an organization formatted with jive-abstract-library's settings, whose
 * pipeline refuses a commit that isn't: checked by the real formatter, on every package Jive's public index listed on
 * 2026-12-26 (`published-packages.json`) and on names made long.
 */
setDefaultTimeout(60_000);
const library = join(import.meta.dir, "../node_modules/jive-abstract-library");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "formatted-organization-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Formats files, or with `--check` says which aren't formatted. */
const format = async (files: SourceFiles, ...flags: ReadonlyArray<string>) => {
  const folder = mkdtempSync(join(scratch, "files-"));
  for (const [path, text] of Object.entries(files)) await Bun.write(join(folder, path), text);
  const run = Bun.spawnSync(
    [join(library, "bin/jive-library"), `--config=${join(library, "bunfig.toml")}`, "fmt", "--no-script", "--no-config", "--no-editorconfig", ...flags, "."],
    {
      cwd: folder,
      env: { ...currentEnvironment(), BUN_BE_BUN: "1" },
    },
  );
  const read = (path: string) => readFileSync(join(folder, path), "utf8");
  return { exitCode: run.exitCode, said: `${run.stdout.toString()}${run.stderr.toString()}`, files: Record.map(files, (_text, path) => read(path)) };
};
const expectFormatted = async (files: SourceFiles) => {
  const { exitCode, said, files: checked } = await format(files, "--check");
  expect({ said: exitCode === 0 ? "" : said, files: exitCode === 0 ? {} : checked }).toEqual({ said: "", files: {} });
};

const Published = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    version: Schema.String,
    dependencies: Schema.Record(Schema.String, Schema.String),
    jive: Schema.Unknown,
    exports: Schema.Unknown,
  }),
);
const PUBLISHED: ReadonlyArray<PublishedPackage> = Schema.decodeUnknownSync(Schema.fromJsonString(Published))(
  readFileSync(join(import.meta.dir, "published-packages.json"), "utf8"),
).map(({ jive, exports, ...published }) => ({ ...published, maybeJive: Option.some(jive), maybeExports: Option.some(exports) }));
const install = (files: SourceFiles, published: PublishedPackage) =>
  Result.flatMap(
    Result.fromOption(findKind(published.name), () => "no kind"),
    (kind) => kind.install({ files, published }),
  );
const ADDABLE = PUBLISHED.filter((published) => Result.isSuccess(install(EMPTIED(), published)));
/** The template's own files, which installs GitHub's connector and no workflow. */
function template(): SourceFiles {
  return Object.fromEntries(
    [INSTALLED_FILE, CONVEX_CONFIG_FILE, INSTALLED_WORKFLOWS_FILE].map((path) => [path, readFileSync(join(import.meta.dir, "../src/template", path), "utf8")]),
  );
}
/** The template's files with nothing installed, as an owner may leave them, and not laid out yet. */
function EMPTIED(): SourceFiles {
  const files = template();
  const without = (path: string, ...lines: ReadonlyArray<RegExp>) =>
    lines.reduce((text, line) => text.replace(line, ""), Option.getOrThrow(Record.get(files, path)));
  return {
    ...files,
    [INSTALLED_FILE]: without(INSTALLED_FILE, /import \{ githubIdentity \}.*\n/, / *\{ mount: "github".*\n/),
    [CONVEX_CONFIG_FILE]: without(CONVEX_CONFIG_FILE, /import github from.*\n/, /import githubManifest from.*\n/, / *github: \{ component.*\n/),
  };
}

test("the packages that can be added are the connectors of the redesign and every workflow", () => {
  expect(ADDABLE.map(({ name }) => name)).toEqual([
    ...["command-doc-maintenance", "comment-answering", "compute-check", "skill-refinement"].map((name) => `jive-agentic-workflow-${name}`),
    ...["cloudflare", "convex", "digitalocean", "github", "jira", "maple", "npm", "typesafe"].map((name) => `jive-connector-${name}`),
  ]);
});

/** A package whose names are as long as `length` letters, so that every line written of it is too. */
const long = (kind: "connector" | "agentic-workflow", length: number): PublishedPackage => {
  const word = "x".repeat(length);
  const connector = {
    identity: `${word}Identity`,
    component: `${word}Component`,
    environment: ["REQUIRE_ACCOUNT_ACTIVATION", "NPM_REGISTRY_URL", "WORKER_REPORT_URL"],
  };
  return {
    name: `jive-${kind}-${word}`,
    version: "1.0.0",
    dependencies: { "jive-abstract-connector": "1", "jive-resource-provider-x": "1" },
    maybeJive: Option.some({ connector }),
    maybeExports: Option.some({ "./workflow-names": "./x.js" }),
  };
};
const LONG = [10, 25, 40, 60, 90].flatMap((length) => [long("connector", length), long("agentic-workflow", length)]);

describe.each([
  { name: "the template", unformatted: template() },
  { name: "the template with nothing installed", unformatted: EMPTIED() },
  { name: "jive-sh/organization", unformatted: organizationFiles("jive-sh") },
])("$name, formatted", ({ unformatted }) => {
  const formatted: { files: SourceFiles } = { files: {} };
  beforeAll(async () => {
    formatted.files = (await format(unformatted)).files;
  });

  test.each([...ADDABLE, ...LONG].map((published) => ({ name: published.name, published })))("stays formatted with $name added", async ({ published }) => {
    const { files } = formatted;
    const { name } = published;
    const added = install(files, published);
    if (Result.isFailure(added)) {
      expect(added.failure).toMatch(new RegExp(`^src/convex/.* already (?:has|imports|lists) `));
      return;
    }
    expect(Object.values(added.success).every((text) => text.includes(`from "${name}`))).toBe(true);
    await expectFormatted({ ...files, ...added.success });
  });

  test("stays formatted with every package added, one after another", async () => {
    let { files } = formatted;
    for (const published of [...ADDABLE, ...LONG]) files = { ...files, ...Result.getOrElse(install(files, published), () => ({})) };
    await expectFormatted(files);
  });
});

test("the formatter refuses a line as it comes for a file that isn't formatted", async () => {
  expect((await format({ "f.ts": `import a from "a";\nimport b from "b"\n` }, "--check")).exitCode).toBe(1);
});

describe("a list that `bun fmt` breaks", () => {
  const imports = `import a from "a";\n`;
  const CASES: ReadonlyArray<{ readonly name: string; readonly source: string; readonly entry: string }> = [
    { name: "one object on a line", source: `export const list: ReadonlyArray<One> = [{ a: 1, b: 2 }];`, entry: "{ a: 3, b: 4 }" },
    { name: "one object of one name on a line", source: `export const list: ReadonlyArray<One> = [{ a: 1 }];`, entry: "{ a: 3 }" },
    { name: "a line that just fits", source: `export const list = [${"x".repeat(60)}, ${"y".repeat(60)}];`, entry: "z".repeat(13) },
    { name: "a line that is one too long", source: `export const list = [${"x".repeat(60)}, ${"y".repeat(60)}];`, entry: "z".repeat(14) },
    { name: "text that holds brackets and commas", source: `export const list = ["[a, {", "${"b".repeat(100)}"];`, entry: `"${"c".repeat(50)}"` },
  ];
  test.each([...CASES])("is broken the same way here: $name", async ({ source, entry }) => {
    const added = Result.getOrThrow(appendToArray({ source: `${imports}${source}\n`, file: "f.ts", anchor: "export const list", entry }));
    await expectFormatted({ "f.ts": added });
  });

  test("is broken from the outside in, and only where it has to be", async () => {
    for (const length of [10, 30, 50, 70]) {
      const word = "x".repeat(length);
      const source = `${imports}install({ app, installed: connectors, components: { a: { component: a, env: {} } } });\n`;
      const added = Result.getOrThrow(
        appendToObject({ source, file: "f.ts", anchor: "components:", entry: `${word}: { component: ${word}, env: { A: app.env.A, B: "true" } }` }),
      );
      await expectFormatted({ "f.ts": added });
    }
  });

  test("is left as it comes in a file that isn't formatted", () => {
    const wide = "x".repeat(200);
    expect(appendToArray({ source: `import a from "a"\nexport const list = [a]\n`, file: "f.ts", anchor: "export const list", entry: wide })).toEqual(
      Result.succeed(`import a from "a"\nexport const list = [a, ${wide}]\n`),
    );
    expect(appendToArray({ source: `export const list = [a];\n`, file: "f.ts", anchor: "export const list", entry: wide })).toEqual(
      Result.succeed(`export const list = [a, ${wide}];\n`),
    );
  });
});

describe("the imports of a formatted file", () => {
  const broken = `import a from "a";\nimport {\n  b as c,\n  type d,\n} from "b";\nimport e, {\n  f,\n} from "e";\nconst g = 1;\n`;

  test("are read over the lines a long one is broken into", () => {
    expect(boundNamesOf({ source: broken, file: "f.ts" })).toEqual(Result.succeed(["a", "c", "d", "e", "f", "g"]));
  });

  test.each([{ line: "import {" }, { line: `import { b c } from "b"` }, { line: "import b" }, { line: `import a from "a" // why` }])(
    "are refused where one can't be read: $line",
    ({ line }) => {
      expect(boundNamesOf({ source: `${line}\nimport z from "z"\n`, file: "f.ts" })).toEqual(
        Result.fail(`f.ts has an import this can't read, in the form the template writes them: ${line}`),
      );
    },
  );

  test("are added to with a semicolon, once", async () => {
    const line = `import b from "b"`;
    const added = Result.getOrThrow(withImport({ source: `import a from "a";\n\nrun(a);\n`, file: "f.ts", line }));
    expect(added).toBe(`import a from "a";\nimport b from "b";\n\nrun(a);\n`);
    expect(withImport({ source: added, file: "f.ts", line })).toEqual(Result.fail(`f.ts already has ${line}`));
    await expectFormatted({ "f.ts": added });
  });
});
