import { Data, Effect, Option, pipe, Redacted, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class CommandFailed extends Data.TaggedError("CommandFailed")<{
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;
}> {
  override get message() {
    return `${this.command} exited with ${this.exitCode}: ${this.output}`;
  }
}

/** What a finished command printed. */
export interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs one command to its end, with exactly the environment given (nothing is inherited, so no stray `CONVEX_*`
 * variable reaches a CLI), and fails with its stderr when it exits non-zero. Its stdout is in that failure only when the
 * caller says it may be shown: the jive CLI's holds a key. A secret the command needs goes in on its stdin
 * (`maybeStdin`), never in its arguments, which a failure repeats.
 */
export const runCommand = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdoutMayBeShown: boolean;
  readonly maybeStdin: Option.Option<Redacted.Redacted<string>>;
}) =>
  pipe(
    Effect.gen(function* () {
      const stdin = pipe(
        input.maybeStdin,
        Option.match({
          onNone: () => "ignore" as const,
          onSome: (secret) => Stream.make(new TextEncoder().encode(Redacted.value(secret))),
        }),
      );
      const handle = yield* ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: { ...input.env }, extendEnv: false, stdin });
      const { stdout, stderr } = yield* Effect.all(
        { stdout: pipe(handle.stdout, Stream.decodeText(), Stream.mkString), stderr: pipe(handle.stderr, Stream.decodeText(), Stream.mkString) },
        { concurrency: 2 },
      );
      const exitCode = yield* handle.exitCode;
      if (exitCode !== 0) {
        return yield* Effect.fail(
          new CommandFailed({ command: [input.command, ...input.args].join(" "), exitCode, output: input.stdoutMayBeShown ? `${stderr}${stdout}` : stderr }),
        );
      }
      const result: CommandResult = { stdout, stderr };
      return result;
    }),
    Effect.scoped,
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
  );
