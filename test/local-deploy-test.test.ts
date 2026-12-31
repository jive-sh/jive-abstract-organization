import { BunServices } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Option, pipe } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDeployTestAuditPhase } from "../src/deploy/audit-organization";
import {
  allocateLocalBackendPorts,
  DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
  LOCAL_DEPLOY_TEST_PATH,
  runLocalDeployTest,
  type LocalBackendProcess,
  type LocalDeployTestDeps,
  type SpawnBackendInput,
} from "../src/deploy/local-deploy-test";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "local-deploy-test-unit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const pathEnv = (): string => Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => "");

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

const makeFakeBackend = (input: { readonly respondToSigterm: boolean; readonly maybeInitialExitCode: Option.Option<number> }) => {
  const { promise: exited, resolve: resolveExited } = Promise.withResolvers<number>();
  let maybeExitCode = input.maybeInitialExitCode;
  if (Option.isSome(maybeExitCode)) resolveExited(maybeExitCode.value);
  const signals: Array<"SIGTERM" | "SIGKILL"> = [];
  const processHandle: LocalBackendProcess = {
    exited,
    getExitCode: () => maybeExitCode,
    kill: (signal) => {
      signals.push(signal);
      if (Option.isSome(maybeExitCode)) return;
      if (signal === "SIGTERM" && !input.respondToSigterm) return;
      const exitCode = signal === "SIGTERM" ? 0 : 137;
      maybeExitCode = Option.some(exitCode);
      resolveExited(exitCode);
    },
  };
  return { processHandle, signals };
};

const writeFakeConvexCli = (root: string, options: { readonly failSetup: boolean }) => {
  const binDir = join(root, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const script = options.failSetup
    ? ["#!/usr/bin/env bun", 'process.stderr.write("setup boom\\n");', "process.exit(1);"].join("\n")
    : [
        "#!/usr/bin/env bun",
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "",
        "const args = process.argv.slice(2);",
        'if (process.env["CONVEX_AGENT_MODE"] !== "anonymous") {',
        '  process.stderr.write("expected CONVEX_AGENT_MODE=anonymous\\n");',
        "  process.exit(2);",
        "}",
        'if ("CONVEX_DEPLOY_KEY" in process.env || "CONVEX_SELF_HOSTED_URL" in process.env) {',
        '  process.stderr.write("stray CONVEX_* variable leaked into setup\\n");',
        "  process.exit(3);",
        "}",
        'const cloudIndex = args.indexOf("--local-cloud-port");',
        'const siteIndex = args.indexOf("--local-site-port");',
        'const cloudPort = cloudIndex >= 0 ? args[cloudIndex + 1] : "";',
        'const sitePort = siteIndex >= 0 ? args[siteIndex + 1] : "";',
        'const stateDir = join(process.cwd(), ".convex", "local", "default");',
        "mkdirSync(stateDir, { recursive: true });",
        "writeFileSync(",
        '  join(stateDir, "config.json"),',
        "  JSON.stringify({",
        '    adminKey: "test-admin-key",',
        '    backendVersion: "0.0.1-test",',
        '    deploymentName: "anonymous-test",',
        '    instanceSecret: "test-instance-secret",',
        "  }),",
        ");",
        "writeFileSync(",
        '  join(process.cwd(), ".env.local"),',
        "  `CONVEX_DEPLOYMENT=anonymous:anonymous-test\\nCONVEX_URL=http://127.0.0.1:${cloudPort}\\nCONVEX_SITE_URL=http://127.0.0.1:${sitePort}\\n`,",
        ");",
        'const home = process.env["HOME"] ?? "";',
        'const cacheDir = join(home, ".cache", "convex", "binaries", "0.0.1-test");',
        "mkdirSync(cacheDir, { recursive: true });",
        'const binaryName = process.platform === "win32" ? "convex-local-backend.exe" : "convex-local-backend";',
        'writeFileSync(join(cacheDir, binaryName), "#!/bin/sh\\n");',
      ].join("\n");
  writeFileSync(join(binDir, "convex"), script, { mode: 0o755 });
};

const createOrgFixture = (input: { readonly prefix: string; readonly deployTestBody: string; readonly failSetup: boolean }) => {
  const root = mkdtempSync(join(scratch, input.prefix));
  const home = join(root, ".test-home");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, "src", "index.ts"), "export default {};\n");
  writeFileSync(join(root, "dist", "convex.json"), '{"functions":"convex"}\n');
  writeFileSync(join(root, LOCAL_DEPLOY_TEST_PATH), input.deployTestBody);
  writeFakeConvexCli(root, { failSetup: input.failSetup });
  return { root, home };
};

const flagValue = (command: ReadonlyArray<string>, flag: string): Option.Option<string> => {
  const index = command.indexOf(flag);
  return index >= 0 ? Option.fromUndefinedOr(command[index + 1]) : Option.none();
};

describe("allocateLocalBackendPorts", () => {
  test("allocates two distinct ephemeral ports on 127.0.0.1", async () => {
    const ports = await allocateLocalBackendPorts();
    expect(ports.cloudPort).toBeGreaterThan(0);
    expect(ports.sitePort).toBeGreaterThan(0);
    expect(ports.cloudPort).not.toBe(ports.sitePort);
  });
});

describe("runLocalDeployTest", () => {
  test("skips cleanly when test/deploy.local.ts is absent", async () => {
    const root = mkdtempSync(join(scratch, "no-deploy-test-"));
    let allocated = false;
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => {
        allocated = true;
        return { cloudPort: 41001, sitePort: 41002 };
      },
    };
    const result = await runWithSpawner((spawner) => runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: root }, deps }));
    expect(result).toEqual({ ran: false, maybeUrl: Option.none() });
    expect(allocated).toBe(false);
  });

  test("fails fast without starting a backend when dist/convex.json is missing for a declarative organization", async () => {
    const root = mkdtempSync(join(scratch, "missing-dist-"));
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export default {};\n");
    writeFileSync(join(root, LOCAL_DEPLOY_TEST_PATH), 'import { test } from "bun:test";\ntest("noop", () => {});\n');
    let allocated = false;
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => {
        allocated = true;
        return { cloudPort: 41001, sitePort: 41002 };
      },
    };
    const error = await runWithSpawner((spawner) => Effect.flip(runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: root }, deps })));
    expect(error.message).toContain("dist/convex.json is missing: run `bun run jive:cicd:build` first");
    expect(allocated).toBe(false);
  });

  test("fails fast when a legacy organization has no convex.json", async () => {
    const root = mkdtempSync(join(scratch, "missing-convex-json-"));
    mkdirSync(join(root, "test"), { recursive: true });
    writeFileSync(join(root, LOCAL_DEPLOY_TEST_PATH), 'import { test } from "bun:test";\ntest("noop", () => {});\n');
    const deps = DEFAULT_LOCAL_DEPLOY_TEST_DEPS;
    const error = await runWithSpawner((spawner) => Effect.flip(runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: root }, deps })));
    expect(error.message).toContain("convex.json is missing");
  });

  test("starts a fresh local backend on 127.0.0.1, runs test/deploy.local.ts, stops the backend, and restores pre-existing state", async () => {
    const { root, home } = createOrgFixture({
      prefix: "happy-path-",
      failSetup: false,
      deployTestBody: [
        'import { expect, test } from "bun:test";',
        'import { readFileSync } from "node:fs";',
        'import { fileURLToPath } from "node:url";',
        "",
        'test("sees fresh local backend env without pre-existing state", () => {',
        '  const envText = readFileSync(fileURLToPath(new URL("../dist/.env.local", import.meta.url)), "utf8");',
        '  expect(envText).toContain("CONVEX_DEPLOYMENT=anonymous:anonymous-test");',
        '  expect(envText).toContain("CONVEX_URL=http://127.0.0.1:41210");',
        '  expect(envText).not.toContain("PREEXISTING=1");',
        '  expect("CONVEX_DEPLOY_KEY" in process.env).toBe(false);',
        "});",
        "",
      ].join("\n"),
    });
    writeFileSync(join(root, "dist", ".env.local"), "PREEXISTING=1\n");
    mkdirSync(join(root, "dist", ".convex"), { recursive: true });
    writeFileSync(join(root, "dist", ".convex", "sentinel"), "keep-me");

    const spawned: Array<SpawnBackendInput> = [];
    const fakeBackend = makeFakeBackend({ respondToSigterm: true, maybeInitialExitCode: Option.none() });
    let pollAttempts = 0;
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => ({ cloudPort: 41210, sitePort: 41211 }),
      spawnBackend: (input) => {
        spawned.push(input);
        return fakeBackend.processHandle;
      },
      fetchInstanceName: async (url) => {
        expect(url).toBe("http://127.0.0.1:41210");
        pollAttempts += 1;
        return pollAttempts >= 2 ? Option.some("anonymous-test") : Option.none();
      },
      sleep: async () => {},
      readyTimeoutMs: 5_000,
      pollIntervalMs: 1,
      stopGraceMs: 50,
    };

    const result = await runWithSpawner((spawner) =>
      runLocalDeployTest({
        spawner,
        root,
        env: { PATH: pathEnv(), HOME: home, CONVEX_DEPLOY_KEY: "prod:should-not-leak|secret", CONVEX_SELF_HOSTED_URL: "https://evil.example" },
        deps,
      }),
    );

    expect(result).toEqual({ ran: true, maybeUrl: Option.some("http://127.0.0.1:41210") });
    expect(pollAttempts).toBe(2);
    expect(spawned.length).toBe(1);
    const launch = Option.getOrThrow(Option.fromUndefinedOr(spawned[0]));
    expect(flagValue(launch.command, "--interface")).toEqual(Option.some("127.0.0.1"));
    expect(flagValue(launch.command, "--port")).toEqual(Option.some("41210"));
    expect(flagValue(launch.command, "--site-proxy-port")).toEqual(Option.some("41211"));
    expect(flagValue(launch.command, "--instance-name")).toEqual(Option.some("anonymous-test"));
    expect(flagValue(launch.command, "--instance-secret")).toEqual(Option.some("test-instance-secret"));
    expect(launch.command).toContain("--disable-beacon");
    expect(Option.fromUndefinedOr(launch.env["DATABASE_UDF_USER_TIMEOUT_SECONDS"])).toEqual(Option.some("10"));
    expect(Option.fromUndefinedOr(launch.env["CONVEX_AGENT_MODE"])).toEqual(Option.some("anonymous"));
    expect("CONVEX_DEPLOY_KEY" in launch.env).toBe(false);
    expect(fakeBackend.signals).toEqual(["SIGTERM"]);
    expect(readFileSync(join(root, "dist", ".env.local"), "utf8")).toBe("PREEXISTING=1\n");
    expect(readFileSync(join(root, "dist", ".convex", "sentinel"), "utf8")).toBe("keep-me");
  });

  test("stops the backend and cleans up temporary state even when test/deploy.local.ts fails", async () => {
    const { root, home } = createOrgFixture({
      prefix: "failing-test-",
      failSetup: false,
      deployTestBody: ['import { expect, test } from "bun:test";', "", 'test("fails deploy check", () => {', "  expect(1).toBe(2);", "});", ""].join("\n"),
    });
    const fakeBackend = makeFakeBackend({ respondToSigterm: true, maybeInitialExitCode: Option.none() });
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => ({ cloudPort: 41220, sitePort: 41221 }),
      spawnBackend: () => fakeBackend.processHandle,
      fetchInstanceName: async () => Option.some("anonymous-test"),
      sleep: async () => {},
      readyTimeoutMs: 5_000,
      pollIntervalMs: 1,
      stopGraceMs: 50,
    };

    const error = await runWithSpawner((spawner) => Effect.flip(runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: home }, deps })));
    expect(error.message).toContain(`Local deploy test (${LOCAL_DEPLOY_TEST_PATH}) failed`);
    expect(error.message).toContain("(fail) fails deploy check");
    expect(fakeBackend.signals).toEqual(["SIGTERM"]);
    expect(existsSync(join(root, "dist", ".convex"))).toBe(false);
    expect(existsSync(join(root, "dist", ".env.local"))).toBe(false);
  });

  test("fails immediately with diagnostic log when backend exits before becoming ready and still cleans up", async () => {
    const { root, home } = createOrgFixture({
      prefix: "early-exit-",
      failSetup: false,
      deployTestBody: 'import { test } from "bun:test";\ntest("never reached", () => {});\n',
    });
    const fakeBackend = makeFakeBackend({ respondToSigterm: true, maybeInitialExitCode: Option.some(17) });
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => ({ cloudPort: 41230, sitePort: 41231 }),
      spawnBackend: (input) => {
        writeFileSync(input.logPath, "address already in use\n");
        return fakeBackend.processHandle;
      },
      fetchInstanceName: async () => Option.none(),
      sleep: async () => {},
      readyTimeoutMs: 5_000,
      pollIntervalMs: 1,
      stopGraceMs: 50,
    };

    const error = await runWithSpawner((spawner) => Effect.flip(runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: home }, deps })));
    expect(error.message).toContain("exited with code 17 before becoming ready");
    expect(error.message).toContain("address already in use");
    expect(fakeBackend.signals).toEqual([]);
    expect(existsSync(join(root, "dist", ".convex"))).toBe(false);
    expect(existsSync(join(root, "dist", ".env.local"))).toBe(false);
  });

  test("escalates from SIGTERM to SIGKILL on teardown when backend ignores SIGTERM after readiness timeout", async () => {
    const { root, home } = createOrgFixture({
      prefix: "sigkill-fallback-",
      failSetup: false,
      deployTestBody: 'import { test } from "bun:test";\ntest("never reached", () => {});\n',
    });
    const fakeBackend = makeFakeBackend({ respondToSigterm: false, maybeInitialExitCode: Option.none() });
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => ({ cloudPort: 41240, sitePort: 41241 }),
      spawnBackend: (input) => {
        writeFileSync(input.logPath, "still booting\n");
        return fakeBackend.processHandle;
      },
      fetchInstanceName: async () => Option.none(),
      sleep: (ms) => Bun.sleep(ms),
      readyTimeoutMs: 40,
      pollIntervalMs: 10,
      stopGraceMs: 25,
    };

    const error = await runWithSpawner((spawner) => Effect.flip(runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: home }, deps })));
    expect(error.message).toContain("did not become ready at http://127.0.0.1:41240");
    expect(error.message).toContain("still booting");
    expect(fakeBackend.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(join(root, "dist", ".convex"))).toBe(false);
    expect(existsSync(join(root, "dist", ".env.local"))).toBe(false);
  });

  test("restores pre-existing state when convex provisioning fails before spawning backend", async () => {
    const { root, home } = createOrgFixture({
      prefix: "setup-failure-",
      failSetup: true,
      deployTestBody: 'import { test } from "bun:test";\ntest("never reached", () => {});\n',
    });
    writeFileSync(join(root, "dist", ".env.local"), "ORIGINAL=true\n");
    let spawned = false;
    const deps: LocalDeployTestDeps = {
      ...DEFAULT_LOCAL_DEPLOY_TEST_DEPS,
      allocatePorts: async () => ({ cloudPort: 41250, sitePort: 41251 }),
      spawnBackend: () => {
        spawned = true;
        return makeFakeBackend({ respondToSigterm: true, maybeInitialExitCode: Option.none() }).processHandle;
      },
    };

    const error = await runWithSpawner((spawner) => Effect.flip(runLocalDeployTest({ spawner, root, env: { PATH: pathEnv(), HOME: home }, deps })));
    expect(error.message).toContain("Failed to provision local Convex backend");
    expect(error.message).toContain("setup boom");
    expect(spawned).toBe(false);
    expect(readFileSync(join(root, "dist", ".env.local"), "utf8")).toBe("ORIGINAL=true\n");
  });
});

describe("localDeployTestAuditPhase", () => {
  test("declares expected id, timing step, and affected-file trigger", () => {
    expect(localDeployTestAuditPhase.id).toBe("local-deploy-test");
    expect(localDeployTestAuditPhase.timingStep).toBe("audit:local-deploy-test");
    expect(localDeployTestAuditPhase.trigger._tag).toBe("OnAffectedFiles");
    if (localDeployTestAuditPhase.trigger._tag !== "OnAffectedFiles") return;
    const match = localDeployTestAuditPhase.trigger.match;
    for (const relevant of ["test/deploy.local.ts", "package.json", "src/index.ts", "src/extensions/workers.ts", "convex.json", "convex/workflows.ts"]) {
      expect(match(relevant)).toBe(true);
    }
    for (const unrelated of ["README.md", "renovate.json", "test/teams.test.ts", "src/helper.test.ts"]) {
      expect(match(unrelated)).toBe(false);
    }
  });
});
