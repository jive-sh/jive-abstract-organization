import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Array, Option, Redacted, Schema } from "effect";
import { runAsAdmin } from "../src/deploy/convex-deployer";

const READY = "Convex functions ready";
const Config = Schema.Struct({ adminKey: Schema.String });

/**
 * A real Convex backend for one file's tests, local and anonymous, on ports of its own, with `app` pushed to it, the
 * folder of its Convex functions. A test names that folder itself, so that the audit knows which files it depends on.
 * `asAdmin` runs any function of the app, internal ones included, with the deployment's key.
 */
export const localBackend = (input: { readonly name: string; readonly app: string; readonly port: number; readonly prepare: () => Promise<void> }) => {
  setDefaultTimeout(180_000);
  const { name, app, port, prepare } = input;
  const directory = dirname(app);
  const home = resolve(directory, "../.home");
  const url = `http://127.0.0.1:${port}`;
  const running: Array<ReturnType<typeof Bun.spawn>> = [];
  const keys: Array<Redacted.Redacted<string>> = [];

  beforeAll(async () => {
    // A backend keeps its data between runs, so each run starts from none.
    rmSync(resolve(directory, ".convex"), { recursive: true, force: true });
    mkdirSync(resolve(home, "tmp"), { recursive: true });
    await prepare();
    // A log of this run's own: an earlier one's "ready" would start the tests before the backend.
    const log = resolve(home, `${name}-${Date.now()}.log`);
    writeFileSync(log, "");
    running.push(
      Bun.spawn(
        [
          resolve(directory, "../node_modules/.bin/convex"),
          "dev",
          "--local-cloud-port",
          String(port),
          "--local-site-port",
          String(port + 1),
          "--typecheck",
          "disable",
          "--tail-logs",
          "disable",
        ],
        {
          cwd: directory,
          stdout: Bun.file(log),
          stderr: Bun.file(log),
          env: {
            PATH: Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => ""),
            HOME: home,
            TMPDIR: resolve(home, "tmp"),
            CONVEX_TMPDIR: resolve(home, "tmp"),
            CONVEX_AGENT_MODE: "anonymous",
          },
        },
      ),
    );
    for (const _ of Array.range(1, 80)) {
      if ((await Bun.file(log).text()).includes(READY)) break;
      await Bun.sleep(2_000);
    }
    const said = await Bun.file(log).text();
    if (!said.includes(READY)) throw new Error(`the local backend isn't ready: ${said}`);
    const { adminKey } = Schema.decodeUnknownSync(Config)(await Bun.file(resolve(directory, ".convex/local/default/config.json")).json());
    keys.push(Redacted.make(adminKey));
  });
  afterAll(async () => {
    for (const backend of running) {
      backend.kill("SIGINT");
      await backend.exited;
    }
  });

  const asAdmin = (fn: string, args: Readonly<Record<string, unknown>> = {}): Promise<unknown> =>
    runAsAdmin({ url, key: Option.getOrThrow(Array.head(keys)) }, { maybeComponent: Option.none(), name: fn, args });
  return { url, site: `http://127.0.0.1:${port + 1}`, asAdmin };
};
