import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Option, pipe, Redacted, Result } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { runCommand } from "../src/deploy/command";

/** Every command a deploy runs, the ones that print or take a key included. */
const run = (input: { readonly script: string; readonly stdoutMayBeShown: boolean; readonly maybeStdin: Option.Option<Redacted.Redacted<string>> }) =>
  Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* runCommand({
          spawner,
          command: process.execPath,
          args: ["-e", input.script],
          cwd: import.meta.dir,
          env: { ONLY: "this" },
          stdoutMayBeShown: input.stdoutMayBeShown,
          maybeStdin: input.maybeStdin,
        });
      }),
      Effect.result,
      Effect.provide(BunServices.layer),
    ),
  );

describe("a command the deploy runs", () => {
  const failing = `console.log("key-on-stdout"); console.error("why it failed"); process.exit(3)`;

  test("that fails says why without its stdout, which may hold a key", async () => {
    const failure = String(Result.merge(await run({ script: failing, stdoutMayBeShown: false, maybeStdin: Option.none() })));
    expect(failure).toContain("exited with 3: why it failed");
    expect(failure.split("exited with 3:").slice(-1).join()).not.toContain("key-on-stdout");
  });

  test("that fails shows its stdout too where the caller says it may", async () => {
    const failure = String(Result.merge(await run({ script: failing, stdoutMayBeShown: true, maybeStdin: Option.none() })));
    expect(failure.split("exited with 3:").slice(-1).join()).toContain("key-on-stdout");
  });

  test("gets the environment it is given and none of the job's own", async () => {
    process.env["CONVEX_DEPLOY_KEY"] = "stray";
    try {
      const result = await run({
        script: `console.log(JSON.stringify([process.env.ONLY, "CONVEX_DEPLOY_KEY" in process.env]))`,
        stdoutMayBeShown: true,
        maybeStdin: Option.none(),
      });
      expect(result).toEqual(Result.succeed({ stdout: `["this",false]\n`, stderr: "" }));
    } finally {
      delete process.env["CONVEX_DEPLOY_KEY"];
    }
  });

  test("reads a secret from its stdin, and nothing when it is given none", async () => {
    const script = `console.log((await Bun.stdin.text()).length)`;
    expect(await run({ script, stdoutMayBeShown: false, maybeStdin: Option.some(Redacted.make("secret")) })).toEqual(
      Result.succeed({ stdout: "6\n", stderr: "" }),
    );
    expect(await run({ script, stdoutMayBeShown: false, maybeStdin: Option.none() })).toEqual(Result.succeed({ stdout: "0\n", stderr: "" }));
  });
});
