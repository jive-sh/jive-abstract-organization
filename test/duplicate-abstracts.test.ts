import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import {
  findDuplicateAbstracts,
  findDuplicateAbstractsInBunLock,
  findDuplicateAbstractsInNodeModules,
  formatDuplicateAbstractFindings,
  isJiveAbstractPackage,
} from "../src/deploy/duplicate-abstracts";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "duplicate-abstracts-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const makeOrgDir = (prefix: string): string => mkdtempSync(join(scratch, prefix));

const writePackageJson = (dir: string, manifest: Readonly<Record<string, unknown>>): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(manifest)}\n`);
};

describe("isJiveAbstractPackage", () => {
  test("matches Jive abstract packages and excludes platform binaries and non-abstracts", () => {
    expect(isJiveAbstractPackage("jive-abstract-connector")).toBe(true);
    expect(isJiveAbstractPackage("jive-abstract-organization")).toBe(true);
    expect(isJiveAbstractPackage("jive-abstract-library")).toBe(true);
    expect(isJiveAbstractPackage("jive-abstract-backend-convex")).toBe(true);
    expect(isJiveAbstractPackage("jive-abstract-resource-provider")).toBe(true);
    expect(isJiveAbstractPackage("@jive-sh/abstract-connector")).toBe(true);
    expect(isJiveAbstractPackage("@jive-sh/jive-abstract-organization")).toBe(true);

    expect(isJiveAbstractPackage("jive-abstract-connector-darwin-arm64")).toBe(false);
    expect(isJiveAbstractPackage("jive-abstract-library-linux-x64")).toBe(false);
    expect(isJiveAbstractPackage("jive-abstract-organization-windows-x64")).toBe(false);
    expect(isJiveAbstractPackage("@jive-sh/abstract-connector-linux-arm64")).toBe(false);

    expect(isJiveAbstractPackage("jive-connector-convex")).toBe(false);
    expect(isJiveAbstractPackage("jive-resource-provider-git-host")).toBe(false);
    expect(isJiveAbstractPackage("@jive-sh/workflow-platform")).toBe(false);
    expect(isJiveAbstractPackage("effect")).toBe(false);
    expect(isJiveAbstractPackage("ws")).toBe(false);
  });
});

describe("findDuplicateAbstractsInBunLock", () => {
  test("passes when each Jive abstract appears once (ignoring platform binaries and JSONC comments/trailing commas)", () => {
    const lockfile = `{
      // Bun text lockfile with trailing commas
      "lockfileVersion": 2,
      "workspaces": {
        "": {
          "name": "acme-org",
          "dependencies": {
            "jive-abstract-organization": "0.98.0",
          },
        },
      },
      "packages": {
        /* Top-level abstracts */
        "jive-abstract-organization": ["jive-abstract-organization@0.98.0", "", {}, "sha512-org"],
        "jive-abstract-connector": ["jive-abstract-connector@0.32.0", "", {}, "sha512-conn"],
        "jive-abstract-connector-darwin-arm64": ["jive-abstract-connector@0.32.0-latest-darwin-arm64", "", { "os": "darwin", "cpu": "arm64" }, "sha512-bin1"],
        "jive-abstract-connector-linux-x64": ["jive-abstract-connector@0.32.0-latest-linux-x64", "", { "os": "linux", "cpu": "x64" }, "sha512-bin2"],
        "jive-connector-convex": ["jive-connector-convex@0.7.0", "", {}, "sha512-c"],
      },
    }`;
    const result = findDuplicateAbstractsInBunLock(lockfile);
    if (Result.isFailure(result)) throw result.failure;
    expect(result.success).toEqual([]);
  });

  test("fails with actionable finding when a Jive abstract has nested duplicate copies", () => {
    const lockfile = `{
      "lockfileVersion": 2,
      "packages": {
        "jive-abstract-connector": ["jive-abstract-connector@0.32.0", "", {}, "sha512-root"],
        "jive-connector-convex/jive-abstract-connector": ["jive-abstract-connector@0.28.0", "", {}, "sha512-convex"],
        "jive-connector-github/jive-abstract-connector": ["jive-abstract-connector@0.27.0", "", {}, "sha512-github"],
        "jive-connector-convex/jive-abstract-connector/jive-abstract-connector-linux-x64": ["jive-abstract-connector@0.28.0-latest-linux-x64", "", { "os": "linux", "cpu": "x64" }, "sha512-bin"],
      },
    }`;
    const result = findDuplicateAbstractsInBunLock(lockfile);
    if (Result.isFailure(result)) throw result.failure;
    expect(result.success).toEqual([
      {
        packageName: "jive-abstract-connector",
        copies: [
          { version: "0.32.0", parents: [], path: "jive-abstract-connector", source: "bun.lock" },
          { version: "0.28.0", parents: ["jive-connector-convex"], path: "jive-connector-convex/jive-abstract-connector", source: "bun.lock" },
          { version: "0.27.0", parents: ["jive-connector-github"], path: "jive-connector-github/jive-abstract-connector", source: "bun.lock" },
        ],
      },
    ]);

    const message = formatDuplicateAbstractFindings(result.success);
    expect(message).toContain("jive-abstract-connector (3 copies: 0.27.0, 0.28.0, 0.32.0)");
    expect(message).toContain("0.32.0 (top-level in bun.lock)");
    expect(message).toContain("0.28.0 (nested under jive-connector-convex in bun.lock)");
    expect(message).toContain("0.27.0 (nested under jive-connector-github in bun.lock)");
  });

  test("detects deeply nested duplicates and scoped @jive-sh/abstract-* duplicates", () => {
    const lockfile = `{
      "lockfileVersion": 2,
      "packages": {
        "@jive-sh/abstract-connector": ["@jive-sh/abstract-connector@1.2.0", "", {}, "sha512-s1"],
        "@jive-sh/connector-foo/@jive-sh/abstract-connector": ["@jive-sh/abstract-connector@1.1.0", "", {}, "sha512-s2"],
        "jive-abstract-library": ["jive-abstract-library@0.35.0", "", {}, "sha512-l1"],
        "jive-connector-convex/jive-abstract-connector/jive-abstract-library": ["jive-abstract-library@0.32.0", "", {}, "sha512-l2"],
      },
    }`;
    const result = findDuplicateAbstractsInBunLock(lockfile);
    if (Result.isFailure(result)) throw result.failure;
    expect(result.success).toEqual([
      {
        packageName: "@jive-sh/abstract-connector",
        copies: [
          { version: "1.2.0", parents: [], path: "@jive-sh/abstract-connector", source: "bun.lock" },
          { version: "1.1.0", parents: ["@jive-sh/connector-foo"], path: "@jive-sh/connector-foo/@jive-sh/abstract-connector", source: "bun.lock" },
        ],
      },
      {
        packageName: "jive-abstract-library",
        copies: [
          { version: "0.35.0", parents: [], path: "jive-abstract-library", source: "bun.lock" },
          {
            version: "0.32.0",
            parents: ["jive-connector-convex", "jive-abstract-connector"],
            path: "jive-connector-convex/jive-abstract-connector/jive-abstract-library",
            source: "bun.lock",
          },
        ],
      },
    ]);

    const message = formatDuplicateAbstractFindings(result.success);
    expect(message).toContain("@jive-sh/abstract-connector");
    expect(message).toContain("nested under @jive-sh/connector-foo");
    expect(message).toContain("nested under jive-connector-convex > jive-abstract-connector");
  });

  test("ignores duplicate non-abstract packages", () => {
    const lockfile = `{
      "lockfileVersion": 2,
      "packages": {
        "ws": ["ws@8.21.0", "", {}, "sha512-w1"],
        "@effect/platform-node-shared/ws": ["ws@8.23.1", "", {}, "sha512-w2"],
        "effect": ["effect@4.1.7", "", {}, "sha512-e1"],
        "jive-connector-digitalocean/effect": ["effect@4.2.0", "", {}, "sha512-e2"],
        "jive-resource-provider-compute": ["jive-resource-provider-compute@0.4.0", "", {}, "sha512-r1"],
        "jive-connector-digitalocean/jive-resource-provider-compute": ["jive-resource-provider-compute@0.2.1", "", {}, "sha512-r2"],
      },
    }`;
    const result = findDuplicateAbstractsInBunLock(lockfile);
    if (Result.isFailure(result)) throw result.failure;
    expect(result.success).toEqual([]);
  });

  test("returns a failure on malformed bun.lock or invalid packages field", () => {
    const badJson = findDuplicateAbstractsInBunLock("{ invalid");
    expect(Result.isFailure(badJson)).toBe(true);

    const badPackages = findDuplicateAbstractsInBunLock('{"lockfileVersion": 2, "packages": []}');
    expect(Result.isFailure(badPackages)).toBe(true);
    if (Result.isFailure(badPackages)) {
      expect(badPackages.failure.message).toContain('"packages" must be an object');
    }
  });
});

describe("findDuplicateAbstractsInNodeModules", () => {
  test("passes when node_modules has a single copy of each Jive abstract and ignores non-abstract duplicates", () => {
    const orgDir = makeOrgDir("nm-single-");
    writePackageJson(join(orgDir, "node_modules/jive-abstract-connector"), { name: "jive-abstract-connector", version: "0.32.0" });
    writePackageJson(join(orgDir, "node_modules/jive-abstract-connector-linux-x64"), {
      name: "jive-abstract-connector",
      version: "0.32.0-latest-linux-x64",
      os: ["linux"],
      cpu: ["x64"],
    });
    writePackageJson(join(orgDir, "node_modules/ws"), { name: "ws", version: "8.21.0" });
    writePackageJson(join(orgDir, "node_modules/jive-connector-convex"), { name: "jive-connector-convex", version: "0.7.0" });
    writePackageJson(join(orgDir, "node_modules/jive-connector-convex/node_modules/ws"), { name: "ws", version: "8.23.1" });

    expect(findDuplicateAbstractsInNodeModules(orgDir)).toEqual([]);
  });

  test("detects nested duplicate Jive abstracts in hoisted node_modules", () => {
    const orgDir = makeOrgDir("nm-nested-");
    writePackageJson(join(orgDir, "node_modules/jive-abstract-connector"), { name: "jive-abstract-connector", version: "0.32.0" });
    writePackageJson(join(orgDir, "node_modules/jive-connector-convex"), { name: "jive-connector-convex", version: "0.7.0" });
    writePackageJson(join(orgDir, "node_modules/jive-connector-convex/node_modules/jive-abstract-connector"), {
      name: "jive-abstract-connector",
      version: "0.28.0",
    });

    const findings = findDuplicateAbstractsInNodeModules(orgDir);
    expect(findings).toEqual([
      {
        packageName: "jive-abstract-connector",
        copies: [
          { version: "0.32.0", parents: [], path: "node_modules/jive-abstract-connector", source: "node_modules" },
          {
            version: "0.28.0",
            parents: ["jive-connector-convex"],
            path: "node_modules/jive-connector-convex/node_modules/jive-abstract-connector",
            source: "node_modules",
          },
        ],
      },
    ]);
  });

  test("handles Bun isolated .bun store for both single shared copy and duplicate versions", () => {
    const singleDir = makeOrgDir("nm-bun-single-");
    const sharedAbstract = join(singleDir, "node_modules/.bun/jive-abstract-connector@0.32.0/node_modules/jive-abstract-connector");
    writePackageJson(sharedAbstract, { name: "jive-abstract-connector", version: "0.32.0" });
    const connectorStore = join(singleDir, "node_modules/.bun/jive-connector-convex@0.7.0/node_modules");
    writePackageJson(join(connectorStore, "jive-connector-convex"), { name: "jive-connector-convex", version: "0.7.0" });
    symlinkSync(sharedAbstract, join(singleDir, "node_modules/jive-abstract-connector"));
    symlinkSync(sharedAbstract, join(connectorStore, "jive-abstract-connector"));
    expect(findDuplicateAbstractsInNodeModules(singleDir)).toEqual([]);

    const dupDir = makeOrgDir("nm-bun-dup-");
    const rootAbstract = join(dupDir, "node_modules/.bun/jive-abstract-connector@0.32.0/node_modules/jive-abstract-connector");
    const oldAbstract = join(dupDir, "node_modules/.bun/jive-abstract-connector@0.28.0/node_modules/jive-abstract-connector");
    writePackageJson(rootAbstract, { name: "jive-abstract-connector", version: "0.32.0" });
    writePackageJson(oldAbstract, { name: "jive-abstract-connector", version: "0.28.0" });
    const dupConnectorStore = join(dupDir, "node_modules/.bun/jive-connector-convex@0.7.0/node_modules");
    writePackageJson(join(dupConnectorStore, "jive-connector-convex"), { name: "jive-connector-convex", version: "0.7.0" });
    symlinkSync(rootAbstract, join(dupDir, "node_modules/jive-abstract-connector"));
    symlinkSync(oldAbstract, join(dupConnectorStore, "jive-abstract-connector"));

    const findings = findDuplicateAbstractsInNodeModules(dupDir);
    expect(findings).toEqual([
      {
        packageName: "jive-abstract-connector",
        copies: [
          { version: "0.32.0", parents: [], path: "node_modules/jive-abstract-connector", source: "node_modules" },
          {
            version: "0.28.0",
            parents: ["jive-connector-convex"],
            path: "node_modules/.bun/jive-connector-convex@0.7.0/node_modules/jive-abstract-connector",
            source: "node_modules",
          },
        ],
      },
    ]);
  });

  test("ignores symlinks that point outside rootDir/node_modules", () => {
    const externalDir = makeOrgDir("nm-external-");
    writePackageJson(join(externalDir, "jive-connector-convex"), { name: "jive-connector-convex", version: "0.7.0" });
    writePackageJson(join(externalDir, "jive-connector-convex/node_modules/jive-abstract-connector"), {
      name: "jive-abstract-connector",
      version: "0.28.0",
    });

    const orgDir = makeOrgDir("nm-symlinked-");
    writePackageJson(join(orgDir, "node_modules/jive-abstract-connector"), { name: "jive-abstract-connector", version: "0.32.0" });
    symlinkSync(join(externalDir, "jive-connector-convex"), join(orgDir, "node_modules/jive-connector-convex"));

    expect(findDuplicateAbstractsInNodeModules(orgDir)).toEqual([]);
  });
});

describe("findDuplicateAbstracts", () => {
  test("reports bun.lock duplicates without double-reporting node_modules, and still catches node_modules-only duplicates", () => {
    const orgDir = makeOrgDir("combined-");
    writeFileSync(
      join(orgDir, "bun.lock"),
      `{
        "lockfileVersion": 2,
        "packages": {
          "jive-abstract-connector": ["jive-abstract-connector@0.32.0", "", {}, "sha512-1"],
          "jive-connector-convex/jive-abstract-connector": ["jive-abstract-connector@0.28.0", "", {}, "sha512-2"],
          "jive-abstract-library": ["jive-abstract-library@0.35.0", "", {}, "sha512-3"],
        },
      }`,
    );
    writePackageJson(join(orgDir, "node_modules/jive-abstract-connector"), { name: "jive-abstract-connector", version: "0.32.0" });
    writePackageJson(join(orgDir, "node_modules/jive-connector-convex/node_modules/jive-abstract-connector"), {
      name: "jive-abstract-connector",
      version: "0.28.0",
    });
    writePackageJson(join(orgDir, "node_modules/jive-abstract-library"), { name: "jive-abstract-library", version: "0.35.0" });
    writePackageJson(join(orgDir, "node_modules/jive-abstract-backend-convex/node_modules/jive-abstract-library"), {
      name: "jive-abstract-library",
      version: "0.32.0",
    });

    const result = findDuplicateAbstracts(orgDir);
    if (Result.isFailure(result)) throw result.failure;
    expect(result.success.map((finding) => finding.packageName)).toEqual(["jive-abstract-connector", "jive-abstract-library"]);
    expect(result.success.map((finding) => `${finding.packageName}:${finding.copies.map((copy) => copy.source).join(",")}`)).toEqual([
      "jive-abstract-connector:bun.lock,bun.lock",
      "jive-abstract-library:node_modules,node_modules",
    ]);
  });
});
