import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { maskCommands } from "../src/deploy/deployment-provisioner";

/** The real provisioner, with a stand-in `bun` on PATH in place of the jive CLI, in its own process so its whole output is read. */
const KEY = "prod:happy-otter-123|secret%value";
const directory = resolve(import.meta.dir, "../.home/secrets-test");

const provision = async (input: { readonly stdout: string; readonly exitCode: number; readonly inGitHubActions: boolean }) => {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, "bun"),
    `#!/bin/sh\ncase "$*" in *login*) exit 0;; esac\ncat <<'ANSWER'\n${input.stdout}\nANSWER\necho "stderr text" >&2\nexit ${input.exitCode}\n`,
  );
  chmodSync(resolve(directory, "bun"), 0o755);
  writeFileSync(
    resolve(directory, "run.ts"),
    `
import { BunServices } from "@effect/platform-bun"
import { Effect, pipe } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { JiveCliDeploymentProvisioner } from "${resolve(import.meta.dir, "../src/deploy/deployment-provisioner")}"
const exit = await Effect.runPromiseExit(pipe(Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const provisioner = new JiveCliDeploymentProvisioner({ spawner, cwd: "${directory}", env: { PATH: "${directory}:/usr/bin:/bin" }, inGitHubActions: ${input.inGitHubActions} })
  return yield* Effect.gen(() => provisioner.provision("acme"))
}), Effect.provide(BunServices.layer)))
console.log(exit._tag === "Success" ? "OK" : "FAILED " + String(exit.cause) + " " + JSON.stringify(exit.cause))
`,
  );
  const child = Bun.spawn([process.execPath, resolve(directory, "run.ts")], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  rmSync(directory, { recursive: true, force: true });
  return stdout + stderr;
};
const answer = JSON.stringify({ hosting: "managed", url: "https://happy-otter-123.convex.cloud", deployKey: KEY });

describe("the key in a public deploy log", () => {
  test("is masked before anything else is printed, in GitHub Actions", async () => {
    const output = await provision({ stdout: answer, exitCode: 0, inGitHubActions: true });
    expect(output.trim().split("\n")).toEqual(["::add-mask::prod:happy-otter-123|secret%25value", "OK"]);
  });

  test("is never printed outside GitHub Actions, where nothing would hide the line", async () => {
    expect((await provision({ stdout: answer, exitCode: 0, inGitHubActions: false })).trim()).toBe("OK");
  });

  test("is not in the error when the answer can't be read", async () => {
    const output = await provision({ stdout: JSON.stringify({ hosting: "managed", deployKey: KEY }), exitCode: 0, inGitHubActions: false });
    expect(output).toContain("FAILED");
    expect(output).toContain("its answer is not in the shape this deploy reads");
    expect(output).not.toContain("secret%value");
  });

  test("is not in the error when the CLI prints it and then fails; its stderr is", async () => {
    const output = await provision({ stdout: answer, exitCode: 3, inGitHubActions: false });
    expect(output).toContain("FAILED");
    expect(output).toContain("stderr text");
    expect(output).not.toContain("secret%value");
  });
});

describe("maskCommands", () => {
  test("splits bare CR, CRLF, and LF line breaks into separate mask commands", () => {
    expect(maskCommands({ secret: "first\rsecond", inGitHubActions: true })).toEqual(["::add-mask::first", "::add-mask::second"]);
    expect(maskCommands({ secret: "first\r\nsecond", inGitHubActions: true })).toEqual(["::add-mask::first", "::add-mask::second"]);
    expect(maskCommands({ secret: "first\nsecond", inGitHubActions: true })).toEqual(["::add-mask::first", "::add-mask::second"]);
    const mixed = maskCommands({ secret: "a%b\rc\r\nd\ne\r\r\n", inGitHubActions: true });
    expect(mixed).toEqual(["::add-mask::a%25b", "::add-mask::c", "::add-mask::d", "::add-mask::e"]);
  });

  test("emits zero raw CR or LF characters for line breaks and workflow-command injection inputs", () => {
    const inputs = [
      "first\rsecond",
      "first\r\nsecond",
      "first\nsecond",
      "secret\r::debug::injected",
      "secret\r\n::error::injected",
      "secret\n::stop-commands::end\r::add-mask::other",
      "\r\n\r",
    ];
    for (const secret of inputs) {
      const lines = maskCommands({ secret, inGitHubActions: true });
      for (const line of lines) {
        expect(line).toMatch(/^::add-mask::/);
        expect(line).not.toMatch(/[\r\n]/);
      }
    }
    const injected = maskCommands({ secret: "secret\r::debug::injected", inGitHubActions: true });
    expect(injected).toEqual(["::add-mask::secret", "::add-mask::::debug::injected"]);
  });

  test("emits nothing outside GitHub Actions", () => {
    expect(maskCommands({ secret: "first\rsecond\nthird", inGitHubActions: false })).toEqual([]);
  });
});
