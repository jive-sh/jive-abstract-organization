import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

/** The real provisioner, with a stand-in `bun` on PATH in place of the jive CLI, in its own process so its whole output is read. */
const KEY = "prod:happy-otter-123|secret%value";
const directory = resolve(import.meta.dir, "../.home/secrets-test");

const provision = async (input: { readonly stdout: string; readonly exitCode: number; readonly inGitHubActions: boolean }) => {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, "bun"),
    [
      "#!/bin/sh",
      'case "$*" in',
      '  *"org acme issue backend-host.server deploy --instance acme"*) ;;',
      '  *) echo "unexpected cli args: $*" >&2; exit 2;;',
      "esac",
      `cat <<'ANSWER'\n${input.stdout}\nANSWER`,
      'echo "stderr text" >&2',
      `exit ${input.exitCode}`,
      "",
    ].join("\n"),
  );
  chmodSync(resolve(directory, "bun"), 0o755);
  writeFileSync(
    resolve(directory, "run.ts"),
    `
import { BunServices } from "@effect/platform-bun"
import { Effect, Option, pipe } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { JiveOrgDeploymentProvisioner } from "${resolve(import.meta.dir, "../src/deploy/deployment-provisioner")}"
const exit = await Effect.runPromiseExit(pipe(Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const provisioner = new JiveOrgDeploymentProvisioner({
    spawner,
    cwd: "${directory}",
    env: { PATH: "${directory}:/usr/bin:/bin" },
    maybeUrl: Option.some("https://happy-otter-123.convex.cloud"),
    maybeSelfHostedAdminKey: Option.none(),
    maybeDeployKey: Option.none(),
    maybeJiveBin: Option.none(),
    inGitHubActions: ${input.inGitHubActions},
  })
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
const answer = JSON.stringify({ status: "issued", variables: { CONVEX_DEPLOY_KEY: KEY } });

describe("the key in a public deploy log", () => {
  test("is masked before anything else is printed, in GitHub Actions", async () => {
    const output = await provision({ stdout: answer, exitCode: 0, inGitHubActions: true });
    expect(output.trim().split("\n")).toEqual(["::add-mask::prod:happy-otter-123|secret%25value", "OK"]);
  });

  test("is never printed outside GitHub Actions, where nothing would hide the line", async () => {
    expect((await provision({ stdout: answer, exitCode: 0, inGitHubActions: false })).trim()).toBe("OK");
  });

  test("is not in the error when the answer can't be read", async () => {
    const output = await provision({ stdout: JSON.stringify({ status: "issued", variables: { WRONG: KEY } }), exitCode: 0, inGitHubActions: false });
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
