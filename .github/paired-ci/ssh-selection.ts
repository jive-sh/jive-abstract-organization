import { BunFileSystem } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { ChildProcessSpawner } from "effect/process";
import { OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import * as path from "node:path";
import { installedCommandPath, SIGNING_COMMAND_NAME, SSH_COMMAND_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { GITHUB_SSH } from "@/modules/git/github-remote";
import { OrganizationConfig } from "@/modules/git/organization-config";
import { parseRepositoryName } from "@/modules/github/repository-name";
import type { OrganizationUse } from "@/modules/signing-agent/organization-protocol";
import { sshString } from "@/modules/signing-agent/protocol";
import { sshInvocation, sshKeygenInvocation } from "./command-line";
import { runOrganizationWrapper, type OrganizationAgent } from "./organization-agent";
import { signingRoute, transportRoute } from "./organization-invocation";
import { cases, home, organizations } from "./ssh-selection.json";

const layer = e.Layer.mergeAll(
  BunFileSystem.layer, OSPlatformImpl.Layer, e.Logger.layer([]), e.Stdio.layerTest({}),
  e.Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(() => e.Effect.die("Unexpected child"))),
);
const accountId = "member-1";
const generation = 3;
const git = {
  connectionId: "github:work", immutableId: "123", ownerImmutableId: "45",
  gitIdentity: { name: "Ada", email: "ada@example.com" },
};

for (const vector of cases) {
  test(vector.name, () => e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const real = yield* OSPlatform;
    const homeDirectory = yield* fs.makeTempDirectoryScoped();
    const paths = jiveHomePaths(homeDirectory);
    const local = (arg: string) => arg.startsWith(home + "/") ? homeDirectory + arg.slice(home.length) : arg;
    const keys = Object.entries(organizations).map(([organization, key], index) => ({
      organization, organizationId: key.id, publicKeyFile: local(key.publicKeyFile),
      publicKey: "ssh-ed25519 " + Buffer.from([
        ...sshString(new TextEncoder().encode("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(index + 1)),
      ]).toString("base64"),
    }));
    yield* fs.makeDirectory(paths.sshDirectory, { recursive: true });
    for (const key of keys) yield* fs.writeFileString(key.publicKeyFile, key.publicKey + "\n");

    const repository = "repository" in vector ? vector.repository : undefined;
    const denied = "denied" in vector ? vector.denied : undefined;
    const executable = path.join(homeDirectory, "bin", "jive");
    const children: SpawnProcessInput[] = [];
    const platform = OSPlatformImpl.mockLayer({
      *getHomeDirectory() { return homeDirectory; },
      *getCurrentDirectory() { return homeDirectory; },
      *getExecutablePath() { return executable; },
      *spawnProcess(input) {
        if (input.command === "git") {
          expect(repository).toBeDefined();
          expect(input.cwd).toBe(homeDirectory);
          return yield* real.spawnProcess({ ...input, env: {
            HOME: homeDirectory, PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: path.dirname(homeDirectory), GIT_ALLOW_PROTOCOL: "",
          } });
        }
        children.push(input);
        return { exitCode: 7, stdout: "", stderr: "" };
      },
    });
    if (repository) {
      const config = new OrganizationConfig(yield* e.Effect.provide(OSPlatform, platform), { directory: homeDirectory });
      const { organization, organizationId, publicKeyFile } = keys.find(row => row.organization === repository.organization)!;
      const url = GITHUB_SSH + repository.name;
      yield* config.run(["init", "--template=", "."]);
      yield* config.run(["remote", "add", "origin", url]);
      yield* config.bind({
        sshProgram: installedCommandPath(executable, SSH_COMMAND_NAME),
        binding: {
          ...git, organization, organizationId, publicKeyFile, accountId, transport: { url },
          repository: yield* e.Effect.fromResult(parseRepositoryName(repository.name)),
        },
      });
    }

    const reads: string[] = [];
    const uses: OrganizationUse[] = [];
    const socketPath = path.join(paths.jiveHome, "a-fixture", "s");
    const agent: OrganizationAgent = {
      *currentKey(organization) {
        reads.push(organization);
        const key = keys.find(row => row.organization === organization);
        if (!key) return yield* e.Effect.fail("Refused" as const);
        return { _tag: "OrganizationAgentKey", organization, organizationId: key.organizationId, publicKey: key.publicKey, accountId, generation };
      },
      *open(request) {
        expect(request.generation).toBe(generation);
        uses.push(request.use);
        if (request.use._tag === denied) return yield* e.Effect.fail("Refused" as const);
        return { _tag: "OrganizationAgentOpened", socketPath };
      },
    };
    const [command, ...args] = vector.argv.map(local);
    const selection = { homeDirectory, inherited: vector.env };
    const expected = vector.expect;
    expect([SSH_COMMAND_NAME, SIGNING_COMMAND_NAME]).toContain(command!);
    const route = command === SSH_COMMAND_NAME
      ? transportRoute({ ...sshInvocation(args), ...selection })
      : signingRoute({ ...sshKeygenInvocation(args), ...selection });
    const result = yield* e.Effect.provide(runOrganizationWrapper({ ...selection, route, maybeAgent: e.Option.some(agent) }), platform);

    if (expected.use === "Refused") {
      expect(expected).toMatchObject({ fallback: false });
      expect(result).toEqual(e.Option.some(255));
      expect(children).toEqual([]);
      if (denied) {
        expect(uses).toHaveLength(1);
        expect(denied).toBe(uses[0]!._tag);
        expect(reads).toEqual([uses[0]!.organization]);
      } else {
        expect(uses).toEqual([]);
        expect(reads.length).toBeLessThanOrEqual(1);
        expect(keys.some(key => reads.includes(key.organization))).toBe(false);
      }
      return;
    }
    if (expected.use === "Probe" || expected.use === "PassThrough") {
      expect(expected).toMatchObject({ authentication: false });
      expect(reads).toEqual([]);
      expect(uses).toEqual([]);
      if (expected.use === "PassThrough") {
        const verification = sshKeygenInvocation(args);
        expect(verification.signing).toBe(false);
        expect(verification.options.find(option => option.letter === "f")?.value).toEqual(e.Option.some("allowed_signers"));
        expect(args).toEqual(vector.argv.slice(1));
        expect(route._tag).toBe("Legacy");
        expect(result).toEqual(e.Option.none());
        expect(children).toEqual([]);
      } else {
        expect(route._tag).toBe("Probe");
        expect(result).toEqual(e.Option.some(7));
        expect(children).toHaveLength(1);
        expect(children[0]!.command).toBe("ssh");
        expect(children[0]!.args).toContain("-G");
        expect(children[0]!.args).toContain("IdentityAgent=none");
        expect(children[0]!.args).toContain("IdentityFile=none");
      }
      return;
    }

    expect(result).toEqual(e.Option.some(7));
    expect(uses).toHaveLength(1);
    expect(children).toHaveLength(1);
    const use = uses[0]!;
    const child = children[0]!;
    const key = keys.find(row => row.organization === use.organization)!;
    expect(expected.use).toBe(route._tag);
    expect(reads).toEqual([key.organization]);
    expect(use).toMatchObject({ accountId, organizationId: key.organizationId, publicKeyFile: key.publicKeyFile });
    expect(child.env?.["SSH_AUTH_SOCK"]).toBe(socketPath);
    if (repository) expect(use).toMatchObject({ ...git, organization: repository.organization, url: GITHUB_SSH + repository.name });
    if (route._tag === "Ssh" || route._tag === "GitTransport") {
      expect(child.command).toBe("/usr/bin/ssh");
      expect(child.args?.slice(-route.args.length)).toEqual([...route.args]);
      const end = route.args.indexOf("--");
      expect(end).toBeGreaterThanOrEqual(0);
      expect({ ...use, use: use._tag, options: route.args.slice(0, end), command: route.args.slice(end + 2) }).toMatchObject(expected);
    } else {
      expect(child.command).toBe("/usr/bin/ssh-keygen");
      expect(child.args).toContain(key.publicKeyFile);
      expect({ ...use, use: use._tag, file: child.args?.at(-1) }).toMatchObject(expected);
    }
  }), e.Effect.scoped, e.Effect.provide(layer))), 30_000);
}
