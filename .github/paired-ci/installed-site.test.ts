import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { OSPlatform } from "jive-abstract-library";
import { strict as assert } from "node:assert";
import * as path from "node:path";
import { installedCommandPath, TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { OperatorFixture } from "@/modules/jive-server/operator-fixture";
import { ResourceIndex } from "@/modules/organizations/resource-directory";
import { DaemonLayer } from "@/modules/runtime";
import { platformWithHome } from "@/test-platform";
import { openSite } from "../../../organization/test/site-backend";

// The CLI test preload redirects process.env.HOME. The private Bun and jive share the original home.
const home = path.dirname(process.execPath);
const org = ["org", "acme"];
const target = ["resource", "static-site-host.docs"];
const provision = [...target, "provision"];
const instance = "team/handbook";
const ready = { status: "ready", resource: { id: instance } };
const refusal = "ERROR: Jive could not confirm the resource and its connection for this sign-in.\n" +
  "ERROR: Fix: Check your organization membership, resource binding and current access\n";
const indexPath = "namedResources:index";
const callPath = "namedResources:call";
const readIndex = e.Schema.decodeUnknownOption(e.Schema.Struct({
  status: e.Schema.Literal("ok"), value: ResourceIndex,
}), { onExcessProperty: "error" });
const probe = (operation: "Index" | "Provision") => ({
  path: operation === "Index" ? indexPath : callPath,
  request: { _tag: "Support", operation }, value: { status: "supported", version: 1, operation },
});

interface Dispatch {
  readonly path: string;
  readonly request: e.Schema.JsonObject;
  readonly value: unknown;
}

function siteTransport(site: Awaited<ReturnType<typeof openSite>>) {
  const fixture = new OperatorFixture();
  fixture.role = "member";
  // Keep the HTTP validation and synthetic core identity, but disable every canned tenant reply.
  fixture.fault = "missing";
  const dispatched: Dispatch[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(async (...args: Parameters<typeof globalThis.fetch>) => {
    const next = fixture.calls.length;
    const response = await fixture.fetch(...args);
    if (fixture.violations.length) return Response.error();
    const call = fixture.calls[next];
    const method = fixture.history.at(-1);
    if (!call && (method === "organizations:list" || method === "organizations:accessToken" ||
        method === "organizations:currentMember")) return response;
    if (!call || (call.path !== indexPath && call.path !== callPath)) {
      fixture.violations.push("Unexpected organization request");
      return Response.error();
    }
    const value = await site.dispatch(call.path, call.request);
    dispatched.push({ ...call, value });
    return Response.json({ status: "success", value });
  }, { preconnect() {} });
  return { fixture, dispatched, fetch };
}

test("the installed CLI provisions one GitHub Pages site only while the member has administer access", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const pair = process.env["PAIR"];
    assert(process.platform === "linux" && process.env["CI"] === "true" && pair && path.isAbsolute(pair) &&
      process.cwd() === path.join(pair, "cli") && path.dirname(home) === pair && process.execPath === path.join(home, "bun"),
      "Expected the private paired CLI installation");
    const paths = jiveHomePaths(home);
    const fs = yield* e.FileSystem.FileSystem;
    expect(yield* fs.exists(paths.jiveHome)).toBe(false);
    const os = yield* OSPlatform;
    const spawn = (words: readonly string[]) => os.spawnProcess({
      command: installedCommandPath(process.execPath, TOOL_NAME), args: [...org, ...words], cwd: home,
      env: { HOME: home, TMPDIR: home, CI: "true", PATH: home, NO_COLOR: "1" }, timeoutMs: 15_000,
    });
    // Usage errors include this offline help. Compare the entire diagnostic without logging either stream.
    const help = yield* spawn(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.startsWith("Usage: jive org acme ") && help.stderr === "").toBe(true);

    const site = yield* e.Effect.acquireRelease(
      e.Effect.tryPromise({ try: openSite, catch: () => "Could not open the site fixture" }),
      backend => e.Effect.orDie(e.Effect.tryPromise({
        try: async () => backend.close(), catch: () => "Could not close the site fixture",
      })),
    );
    const { fixture, dispatched, fetch } = siteTransport(site);
    const sessions = yield* modules.session;
    yield* e.Effect.acquireRelease(e.Effect.gen(() => sessions.adopt(fixture.session)),
      () => e.Effect.orDie(e.Effect.gen(() => sessions.forget())));
    yield* e.pipe(serveExtensionDaemon(paths.daemonSocket), e.Effect.provideService(FetchHttpClient.Fetch, fetch));

    const run = function* ({ words, exitCode, stdout = "", stderr = "", action }: {
      readonly words: readonly string[]; readonly exitCode: number; readonly stdout?: string; readonly stderr?: string;
      readonly action: "none" | "index" | "refused" | "ready";
    }) {
      const start = dispatched.length;
      const result = yield* spawn(words);
      expect(fixture.violations.length).toBe(0);
      expect(dispatched.length).toBe(fixture.calls.length);
      expect(result.exitCode).toBe(exitCode);
      expect(result.stdout === stdout).toBe(true);
      expect(result.stderr === stderr).toBe(true);
      const calls = dispatched.slice(start);
      if (action === "none") return expect(calls.length).toBe(0);
      const index = readIndex(calls[1]?.value);
      assert(e.Option.isSome(index), "Expected a member resource index");
      const { organization, bindings } = index.value.value;
      const [binding] = bindings;
      assert(organization === "acme" && bindings.length === 1 && binding?.provider === "static-site-host" &&
        binding.name === "docs" && binding.type === "site" && binding.instance === instance &&
        binding.connection.startsWith("github:"), "Expected the explicit GitHub site binding");
      const lookup = [probe("Index"), { path: indexPath, request: { _tag: "Index" }, value: index.value }];
      if (action === "index") return expect(e.Equal.equals(calls, lookup)).toBe(true);
      // The daemon rechecks the selection before dispatch and after a successful result.
      const expected = [
        ...lookup, ...lookup, probe("Provision"),
        { path: callPath, request: { _tag: "Provision", binding, input: {} },
          value: action === "ready" ? { status: "ok", value: ready } : { status: "refused" } },
        ...(action === "ready" ? lookup : []),
      ];
      expect(e.Equal.equals(calls, expected)).toBe(true);
    };
    const denied = { words: provision, exitCode: 1, stderr: refusal, action: "refused" } as const;
    const success = { exitCode: 0, stdout: JSON.stringify(ready) + "\n", action: "ready" } as const;
    const setGrant = (enabled: boolean) => e.Effect.tryPromise({
      try: () => site.setGrant(enabled), catch: () => "Could not replace the fixture grant",
    });
    const repo = "/repos/" + instance;
    const get = "GET " + repo + "/pages";
    const created = [get, "GET " + repo, "POST " + repo + "/pages", get];
    const replayed = [...created, get];

    yield* run(denied);
    expect(site.history().length).toBe(0);
    yield* setGrant(true);
    yield* run({ ...success, words: provision });
    expect(e.Equal.equals(site.history(), created)).toBe(true);
    yield* run({ ...success, words: [...provision, "--input", "{}"] });
    expect(e.Equal.equals(site.history(), replayed)).toBe(true);

    yield* run({
      words: [...provision, "--input", "{"], exitCode: 2, action: "none",
      stderr: help.stdout + "ERROR: Give --input a JSON object without caller, connection or identity overrides.\n",
    });
    yield* run({
      words: [...provision, "--input", '{"domain":"private.invalid"}'], exitCode: 2, action: "index",
      stderr: help.stdout + "ERROR: The input does not match the provider's arguments for this operation.\n",
    });
    for (const { operation, input } of [
      { operation: "publish", input: { archiveUrl: "http://127.0.0.1/private", message: "private" } },
      { operation: "publication", input: { revision: "private-revision" } },
    ]) {
      yield* run({
        words: [...target, operation, "--input", JSON.stringify(input)], exitCode: 1, action: "index",
        stderr: "ERROR: This resource operation is unavailable.\n",
      });
    }
    expect(e.Equal.equals(site.history(), replayed)).toBe(true);
    yield* setGrant(false);
    yield* run(denied);
    expect(e.Equal.equals(site.history(), replayed)).toBe(true);
  }), e.Effect.scoped, e.Effect.provide(DaemonLayer), e.Effect.provide(platformWithHome(home)),
  e.Effect.provide(BunServices.layer), e.Effect.provideService(e.References.MinimumLogLevel, "None"))));
