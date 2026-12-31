import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Option, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { GENERATED_DIST_DIRECTORY, hasDeclarativeEntrypoint, resolveConvexDirectory } from "../build/build-organization";
import { runCommand } from "./command";

/** Path of the organization's local deploy test relative to its package root. */
export const LOCAL_DEPLOY_TEST_PATH = "test/deploy.local.ts";

const LOCAL_BACKEND_HOST = "127.0.0.1";
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_STOP_GRACE_MS = 10_000;
const BACKEND_STATE_ENTRIES = [".convex", ".env.local"] as const;

const LocalBackendConfigSchema = Schema.fromJsonString(
  Schema.Struct({
    adminKey: Schema.String,
    backendVersion: Schema.NonEmptyString,
    deploymentName: Schema.NonEmptyString,
    instanceSecret: Schema.NonEmptyString,
  }),
);
const decodeLocalBackendConfig = Schema.decodeUnknownOption(LocalBackendConfigSchema);

/** Ephemeral loopback ports allocated for a fresh local Convex backend. */
export interface LocalBackendPorts {
  readonly cloudPort: number;
  readonly sitePort: number;
}

/** Handle for a spawned local Convex backend process. */
export interface LocalBackendProcess {
  readonly exited: Promise<number>;
  readonly getExitCode: () => Option.Option<number>;
  readonly kill: (signal: "SIGTERM" | "SIGKILL") => void;
}

/** Arguments passed to spawn the local Convex backend binary on `127.0.0.1`. */
export interface SpawnBackendInput {
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly logPath: string;
}

/** Injectable system dependencies for running `test/deploy.local.ts` against a fresh local Convex backend. */
export interface LocalDeployTestDeps {
  readonly allocatePorts: () => Promise<LocalBackendPorts>;
  readonly spawnBackend: (input: SpawnBackendInput) => LocalBackendProcess;
  readonly fetchInstanceName: (url: string) => Promise<Option.Option<string>>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly readyTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly stopGraceMs: number;
  readonly resolveBinary: (home: string, backendVersion: string) => string;
}

/** Outcome of `runLocalDeployTest`. */
export interface LocalDeployTestResult {
  readonly ran: boolean;
  readonly maybeUrl: Option.Option<string>;
}

const listenEphemeral = (): Promise<Server> =>
  new Promise((resolveServer, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, LOCAL_BACKEND_HOST, () => resolveServer(server));
  });

const closeServer = (server: Server): Promise<void> =>
  new Promise((resolveClose, reject) => {
    server.close((error) => {
      const maybeError = Option.fromNullishOr(error);
      if (Option.isSome(maybeError)) reject(maybeError.value);
      else resolveClose();
    });
  });

const portOf = (server: Server): number => {
  const maybeAddress = Option.fromNullishOr(server.address());
  if (Option.isNone(maybeAddress) || typeof maybeAddress.value === "string") {
    throw new Error(`Could not determine ephemeral TCP port on ${LOCAL_BACKEND_HOST}`);
  }
  return maybeAddress.value.port;
};

/** Allocates two distinct free TCP ports bound to `127.0.0.1` for the local backend's cloud and site endpoints. */
export const allocateLocalBackendPorts = async (): Promise<LocalBackendPorts> => {
  const cloudServer = await listenEphemeral();
  try {
    const siteServer = await listenEphemeral();
    try {
      return { cloudPort: portOf(cloudServer), sitePort: portOf(siteServer) };
    } finally {
      await closeServer(siteServer);
    }
  } finally {
    await closeServer(cloudServer);
  }
};

const defaultSpawnBackend = (input: SpawnBackendInput): LocalBackendProcess => {
  const child = Bun.spawn([...input.command], {
    cwd: input.cwd,
    env: { ...input.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(input.logPath),
  });
  return {
    exited: child.exited,
    getExitCode: () => Option.fromNullishOr(child.exitCode),
    kill: (signal) => {
      child.kill(signal);
    },
  };
};

const defaultFetchInstanceName = async (url: string): Promise<Option.Option<string>> => {
  try {
    const response = await fetch(`${url}/instance_name`, { signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return Option.none();
    return Option.some(await response.text());
  } catch {
    return Option.none();
  }
};

const defaultResolveBinary = (home: string, backendVersion: string): string =>
  resolve(home, ".cache", "convex", "binaries", backendVersion, process.platform === "win32" ? "convex-local-backend.exe" : "convex-local-backend");

/** Default production dependencies for `runLocalDeployTest`. */
export const DEFAULT_LOCAL_DEPLOY_TEST_DEPS: LocalDeployTestDeps = {
  allocatePorts: allocateLocalBackendPorts,
  spawnBackend: defaultSpawnBackend,
  fetchInstanceName: defaultFetchInstanceName,
  sleep: (ms) => Bun.sleep(ms),
  readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  stopGraceMs: DEFAULT_STOP_GRACE_MS,
  resolveBinary: defaultResolveBinary,
};

interface SavedBackendState {
  readonly convexDir: string;
  readonly backupDir: string;
  readonly savedEntries: ReadonlyArray<string>;
}

const prepareCleanBackendState = (convexDir: string, scratchDir: string): SavedBackendState => {
  const backupDir = join(scratchDir, "backup");
  const savedEntries: Array<string> = [];
  for (const entry of BACKEND_STATE_ENTRIES) {
    const target = resolve(convexDir, entry);
    if (existsSync(target)) {
      mkdirSync(backupDir, { recursive: true });
      cpSync(target, join(backupDir, entry), { recursive: true, verbatimSymlinks: true });
      savedEntries.push(entry);
      rmSync(target, { recursive: true, force: true });
    }
  }
  return { convexDir, backupDir, savedEntries };
};

const restoreBackendState = (saved: SavedBackendState): void => {
  for (const entry of BACKEND_STATE_ENTRIES) {
    rmSync(resolve(saved.convexDir, entry), { recursive: true, force: true });
  }
  for (const entry of saved.savedEntries) {
    const backup = join(saved.backupDir, entry);
    if (existsSync(backup)) {
      cpSync(backup, resolve(saved.convexDir, entry), { recursive: true, verbatimSymlinks: true });
    }
  }
};

const readLogTail = (logPath: string): string => {
  if (!existsSync(logPath)) return "";
  const text = readFileSync(logPath, "utf8").trim();
  return text.length > 4_000 ? text.slice(-4_000) : text;
};

const waitForExitWithTimeout = async (exited: Promise<number>, timeoutMs: number): Promise<boolean> => {
  let maybeTimer = Option.none<ReturnType<typeof setTimeout>>();
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        maybeTimer = Option.some(setTimeout(() => resolveTimeout(false), timeoutMs));
      }),
    ]);
  } finally {
    if (Option.isSome(maybeTimer)) clearTimeout(maybeTimer.value);
  }
};

const stopLocalBackend = async (backend: LocalBackendProcess, stopGraceMs: number): Promise<void> => {
  if (Option.isSome(backend.getExitCode())) return;
  try {
    backend.kill("SIGTERM");
  } catch {
    return;
  }
  const exitedCleanly = await waitForExitWithTimeout(backend.exited, stopGraceMs);
  if (!exitedCleanly && Option.isNone(backend.getExitCode())) {
    try {
      backend.kill("SIGKILL");
    } catch {
      return;
    }
    await backend.exited;
  }
};

const waitForLocalBackendReady = async (input: {
  readonly backend: LocalBackendProcess;
  readonly url: string;
  readonly deploymentName: string;
  readonly logPath: string;
  readonly deps: Pick<LocalDeployTestDeps, "fetchInstanceName" | "sleep" | "readyTimeoutMs" | "pollIntervalMs">;
}): Promise<void> => {
  const deadline = Date.now() + input.deps.readyTimeoutMs;
  while (Date.now() < deadline) {
    const maybeExit = input.backend.getExitCode();
    if (Option.isSome(maybeExit)) {
      const log = readLogTail(input.logPath);
      throw new Error(`Local Convex backend exited with code ${maybeExit.value} before becoming ready at ${input.url}${log !== "" ? `:\n${log}` : ""}`);
    }
    const maybeInstanceName = await input.deps.fetchInstanceName(input.url);
    if (Option.contains(maybeInstanceName, input.deploymentName)) return;
    await input.deps.sleep(input.deps.pollIntervalMs);
  }
  const log = readLogTail(input.logPath);
  throw new Error(`Local Convex backend did not become ready at ${input.url} within ${input.deps.readyTimeoutMs}ms${log !== "" ? `:\n${log}` : ""}`);
};

/**
 * When `test/deploy.local.ts` exists in `input.root`, provisions a fresh anonymous local Convex backend bound strictly
 * to `127.0.0.1` on ephemeral ports, runs `bun test ./test/deploy.local.ts` against it, stops the backend cleanly even
 * on failure or interruption, and restores any pre-existing `.convex`/`.env.local` state.
 */
export const runLocalDeployTest = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly deps: LocalDeployTestDeps;
}): Effect.Effect<LocalDeployTestResult, Error> =>
  Effect.gen(function* () {
    const deployTestPath = resolve(input.root, LOCAL_DEPLOY_TEST_PATH);
    if (!existsSync(deployTestPath)) {
      return { ran: false, maybeUrl: Option.none() };
    }
    const declarative = hasDeclarativeEntrypoint(input.root);
    const convexDir = declarative ? resolve(input.root, GENERATED_DIST_DIRECTORY) : resolveConvexDirectory(input.root);
    const convexJsonPath = resolve(convexDir, "convex.json");
    if (!existsSync(convexJsonPath)) {
      const message = declarative
        ? "dist/convex.json is missing: run `bun run jive:cicd:build` first"
        : "convex.json is missing: cannot start a local Convex backend for test/deploy.local.ts";
      return yield* Effect.fail(new Error(message));
    }
    const convexCli = resolve(input.root, "node_modules", ".bin", "convex");
    if (!existsSync(convexCli)) {
      return yield* Effect.fail(new Error(`Convex CLI is missing at ${convexCli}: install dependencies before running audit`));
    }
    const ports = yield* Effect.tryPromise({
      try: () => input.deps.allocatePorts(),
      catch: (cause) => new Error(`Could not allocate local ports on ${LOCAL_BACKEND_HOST}: ${cause instanceof Error ? cause.message : String(cause)}`),
    });
    const url = `http://${LOCAL_BACKEND_HOST}:${ports.cloudPort}`;

    yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          const scratchDir = mkdtempSync(join(tmpdir(), "jive-local-deploy-test-"));
          const savedState = prepareCleanBackendState(convexDir, scratchDir);
          return { scratchDir, savedState };
        },
        catch: (cause) => new Error(`Could not prepare local Convex backend workspace: ${cause instanceof Error ? cause.message : String(cause)}`),
      }),
      ({ scratchDir }) =>
        Effect.gen(function* () {
          const rawHome = Option.getOrElse(Option.fromUndefinedOr(input.env["HOME"]), () => "");
          const home = rawHome.trim() !== "" ? rawHome : join(scratchDir, "home");
          mkdirSync(home, { recursive: true });
          const tmpDir = join(scratchDir, "tmp");
          mkdirSync(tmpDir, { recursive: true });
          const pathVar = Option.getOrElse(Option.fromUndefinedOr(input.env["PATH"]), () => "");
          const cleanEnv: Readonly<Record<string, string>> = { PATH: pathVar, HOME: home, TMPDIR: tmpDir };
          const convexSetupEnv: Readonly<Record<string, string>> = { ...cleanEnv, CONVEX_TMPDIR: tmpDir, CONVEX_AGENT_MODE: "anonymous" };
          const backendEnv: Readonly<Record<string, string>> = { ...convexSetupEnv, DATABASE_UDF_USER_TIMEOUT_SECONDS: "10" };

          yield* runCommand({
            spawner: input.spawner,
            command: convexCli,
            args: ["dev", "--once", "--skip-push", "--local-cloud-port", String(ports.cloudPort), "--local-site-port", String(ports.sitePort)],
            cwd: convexDir,
            env: convexSetupEnv,
            stdoutMayBeShown: true,
            maybeStdin: Option.none(),
          }).pipe(Effect.mapError((cause) => new Error(`Failed to provision local Convex backend: ${cause.message}`)));

          const stateDir = resolve(convexDir, ".convex", "local", "default");
          const configPath = resolve(stateDir, "config.json");
          if (!existsSync(configPath)) {
            return yield* Effect.fail(new Error(`Local Convex backend configuration was not written to ${configPath}`));
          }
          const maybeConfig = decodeLocalBackendConfig(readFileSync(configPath, "utf8"));
          if (Option.isNone(maybeConfig)) {
            return yield* Effect.fail(new Error(`Could not parse local Convex backend configuration at ${configPath}`));
          }
          const config = maybeConfig.value;
          const binaryPath = input.deps.resolveBinary(home, config.backendVersion);
          if (!existsSync(binaryPath)) {
            return yield* Effect.fail(new Error(`Local Convex backend binary was not found at ${binaryPath}`));
          }

          const logPath = join(scratchDir, "convex-local-backend.log");
          writeFileSync(logPath, "");

          yield* Effect.acquireUseRelease(
            Effect.try({
              try: () =>
                input.deps.spawnBackend({
                  command: [
                    binaryPath,
                    "--interface",
                    LOCAL_BACKEND_HOST,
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
                  cwd: convexDir,
                  env: backendEnv,
                  logPath,
                }),
              catch: (cause) => new Error(`Failed to start local Convex backend: ${cause instanceof Error ? cause.message : String(cause)}`),
            }),
            (backend) =>
              Effect.gen(function* () {
                yield* Effect.tryPromise({
                  try: () => waitForLocalBackendReady({ backend, url, deploymentName: config.deploymentName, logPath, deps: input.deps }),
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                });
                yield* Effect.logInfo(`Running ${LOCAL_DEPLOY_TEST_PATH} against fresh local Convex backend at ${url}`);
                yield* runCommand({
                  spawner: input.spawner,
                  command: "bun",
                  args: ["test", `./${LOCAL_DEPLOY_TEST_PATH}`],
                  cwd: input.root,
                  env: cleanEnv,
                  stdoutMayBeShown: true,
                  maybeStdin: Option.none(),
                }).pipe(Effect.mapError((cause) => new Error(`Local deploy test (${LOCAL_DEPLOY_TEST_PATH}) failed:\n${cause.message}`)));
                yield* Effect.logInfo(`Local deploy test (${LOCAL_DEPLOY_TEST_PATH}) passed`);
              }),
            (backend) => Effect.promise(() => stopLocalBackend(backend, input.deps.stopGraceMs)),
          );
        }),
      ({ scratchDir, savedState }) =>
        Effect.sync(() => {
          try {
            restoreBackendState(savedState);
          } finally {
            rmSync(scratchDir, { recursive: true, force: true });
          }
        }),
    );

    return { ran: true, maybeUrl: Option.some(url) };
  });
