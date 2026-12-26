import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { CONVEX_CONFIG_FILE, INSTALLED_FILE, workflowKind } from "../app/dependencies/kinds";
import { readSourceArchive } from "../app/dependencies/source-archive";
import { appendToArray, boundNamesOf, identifierOf, withDependency, withImport } from "../app/dependencies/source-edits";
import { TEMPLATE_FILES } from "./connector-versions";
import { Repository, SERVER, useDependencyServer } from "./dependency-server";

/** The pieces adding a package is made of: reading a repository's archive, and the edits of its files. */
useDependencyServer();

describe("a repository's archive", () => {
  test("as git makes it says which commit it is, and holds the files that are asked for and every path", () => {
    const repository = new Repository(SERVER.files);
    const read = Result.getOrThrow(readSourceArchive({ archive: repository.archive(repository.head()), wanted: ["package.json", "gone.json"] }));
    expect(read).toEqual({
      commit: repository.head(),
      files: { "package.json": TEMPLATE_FILES["package.json"] },
      paths: expect.arrayContaining(Object.keys(SERVER.files)),
    });
    expect(read.paths).toHaveLength(Object.keys(SERVER.files).length);
  });

  test("is refused without git's commit id, and with two folders at its top", () => {
    const repository = new Repository(SERVER.files);
    const { folder } = repository;
    const unnamed = Buffer.from(Bun.gunzipSync(repository.archive(repository.head())))
      .toString("latin1")
      .replace(repository.head(), "z".repeat(40));
    expect(readSourceArchive({ archive: Bun.gzipSync(Buffer.from(unnamed, "latin1")), wanted: [] })).toEqual(
      Result.fail("the repository's archive doesn't say which commit it is"),
    );
    const packed = (...command: ReadonlyArray<string>) =>
      readSourceArchive({ archive: new Uint8Array(Bun.spawnSync([...command], { cwd: folder }).stdout), wanted: [] });
    expect(packed("tar", "czf", "-", "README.md")).toEqual(Result.fail("the repository's archive doesn't say which commit it is"));
    expect(packed("git", "archive", "--format=tar.gz", "HEAD")).toEqual(Result.fail("the repository's archive isn't one folder"));
  });
});

describe("a list", () => {
  test.each([
    { name: "an empty list", source: "export const workflows: X = []\n", entry: "...a", expected: "export const workflows: X = [...a]\n" },
    { name: "a one-line list", source: "export const workflows: X = [...a]\n", entry: "...b", expected: "export const workflows: X = [...a, ...b]\n" },
    {
      name: "a list over lines without a trailing comma",
      source: "export const workflows = [\n  1\n]\n",
      entry: "2",
      expected: "export const workflows = [\n  1,\n  2,\n]\n",
    },
    {
      name: "a list with a comment holding a bracket",
      source: "export const workflows = [\n  1, // ]\n]\n",
      entry: "2",
      expected: "export const workflows = [\n  1, // ],\n  2,\n]\n",
    },
  ])("gets its entry last: $name", ({ source, entry, expected }) => {
    expect(appendToArray({ source, file: "f.ts", anchor: "export const workflows", entry })).toEqual(Result.succeed(expected));
  });

  test("that isn't there, or is there twice, is refused rather than guessed", () => {
    for (const source of ["const x = 1\n", "export const c = []\nexport const c = []\n"]) {
      expect(appendToArray({ source, file: "f.ts", anchor: "export const c", entry: "1" })).toEqual(
        Result.fail("f.ts doesn't have exactly one export const c"),
      );
    }
  });
});

test("an import is added after the last one, once", () => {
  expect(withImport({ source: `import a from "a"\n\nx()\n`, file: "f.ts", line: `import b from "b"` })).toEqual(
    Result.succeed(`import a from "a"\nimport b from "b"\n\nx()\n`),
  );
  expect(withImport({ source: `import a from "a"\n`, file: "f.ts", line: `import a from "a"` })).toEqual(Result.fail(`f.ts already has import a from "a"`));
});

test("package.json keeps its indentation and its dependencies in name order", () => {
  const pinned = withDependency({ manifest: `{\n    "dependencies": {\n        "b": "1"\n    }\n}\n`, name: "a", version: "2" });
  expect(pinned).toEqual(Result.succeed(`{\n    "dependencies": {\n        "a": "2",\n        "b": "1"\n    }\n}\n`));
});

test("a workflow package's name becomes the identifier installed.ts imports its workflows as", () => {
  expect(identifierOf({ name: "jive-agentic-workflow-skill-refinement", prefix: workflowKind.prefix })).toBe("skillRefinement");
});

describe("the names a file binds", () => {
  test("in an organization's installed.ts and convex.config.ts, as the template writes them", () => {
    const namesIn = (file: typeof INSTALLED_FILE | typeof CONVEX_CONFIG_FILE) => boundNamesOf({ source: TEMPLATE_FILES[file], file });
    expect(namesIn(INSTALLED_FILE)).toEqual(Result.succeed(["githubIdentity", "InstalledConnector", "workflowNames", "connectors"]));
    expect(namesIn(CONVEX_CONFIG_FILE)).toEqual(
      Result.succeed([
        "defineApp",
        "workflowPlatform",
        "github",
        "githubManifest",
        "connectorAppEnv",
        "installConnectors",
        "installWorkflows",
        "connectors",
        "workflowNames",
        "components",
        "app",
      ]),
    );
  });

  test.each([
    {
      name: "every form of import on one line",
      source: `import a from "a"\nimport b, { c as d, type e } from "b"\nimport * as f from "f"\nimport type { g } from "g"\nimport type h from "h"\nimport "side-effect"\n`,
      names: ["a", "b", "d", "e", "f", "g", "h"],
    },
    {
      name: "declarations at the start of a line, and none inside a block or a re-export",
      source: `export const a = 1\nfunction b() {\n  const inner = 2\n}\nexport { c } from "./c"\nclass D {}\n`,
      names: ["a", "b", "D"],
    },
    { name: "no import inside a comment", source: `/**\n * import x from "y"\n */\nimport z from "z"\n`, names: ["z"] },
  ])("are $name", ({ source, names }) => {
    expect(boundNamesOf({ source, file: "f.ts" })).toEqual(Result.succeed(names));
  });
});
