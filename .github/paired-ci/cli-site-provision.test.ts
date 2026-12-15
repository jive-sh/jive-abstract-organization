import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host";
import { BadPreconditionsError, UsageError } from "@/errors";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { OperatorRequest, type OperatorReply } from "@/modules/jive-server/operator-protocol";
import { ProvisioningImpl } from "@/modules/provisioning/impl";
import { ModulesLayer } from "@/modules/runtime";
import { installedJive } from "@/program";
import { installedResourceProviders, type ResourceIndex } from "./resource-directory";
import type { ResourceCall } from "./resource-protocol";

const name = "acme";
const target = "static-site-host.docs";
const binding = {
  provider: "static-site-host", name: "docs", type: "site", instance: "team/handbook", connection: "github:second",
};
const enabled = [{ provider: binding.provider, resourceType: binding.type }];
const index = {
  organization: name, bindings: [binding], groups: { categories: [{ kind: binding.provider, connectors: [{
    mount: "github", resourceTypes: [binding.type], connections: [
      { connectionId: "github:first", enabled }, { connectionId: binding.connection, enabled },
    ],
  }] }] },
} satisfies ResourceIndex;
const selection = "a".repeat(64);
const lookup = { _tag: "ResourceIndex", name } satisfies OperatorRequest;
const request = { _tag: "Provision", binding, input: {} } satisfies ResourceCall;
const call = { _tag: "CallResource", name, binding: selection, request } satisfies OperatorRequest;
const probes = [
  { _tag: "CommandSupport", name, binding: selection, command: "Operation" },
  { _tag: "CommandSupport", name, binding: selection, command: "Provision" },
] satisfies OperatorRequest[];
const ready = { status: "ready", resource: { id: binding.instance } } as const;
const wire = e.Schema.fromJsonString(OperatorRequest);
const encode = e.Schema.encodeSync(wire);
const decode = e.Schema.decodeUnknownSync(wire, { onExcessProperty: "error" });

// Keep the installed command tree and directory. Only the member view and daemon replies are simulated.
function run({
  words, complete = false, indexReply = { _tag: "ResourceIndex", binding: selection, value: index },
  provisionSupport = { _tag: "CommandSupport", command: "Provision" },
  callReply = { _tag: "CallResource", value: ready },
}: {
  readonly words: ReadonlyArray<string>;
  readonly complete?: boolean;
  readonly indexReply?: Extract<OperatorReply, { _tag: "ResourceIndex" | "Failure" }>;
  readonly provisionSupport?: Extract<OperatorReply, { _tag: "CommandSupport" | "Failure" }>;
  readonly callReply?: Extract<OperatorReply, { _tag: "CallResource" | "Failure" }>;
}) {
  const args = [...(complete ? ["--compgen"] : []), "org", name, "resource", ...words];
  const requests: OperatorRequest[] = [];
  let memberReads = 0;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sink = (lines: string[]) => e.Sink.forEach((chunk: string | Uint8Array) =>
    e.Effect.sync(() => { lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)); }));
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const cli = yield* installedJive;
    const result = yield* e.Effect.result(Cli.run(cli, { version: "0.0.0-test" }));
    expect(stderr.join("")).toBe("");
    return { result, requests, memberReads, stdout: stdout.join("") };
  }), e.Effect.provide(DaemonClientImpl.mockLayer({
    *memberOrganizations() {
      memberReads++;
      return [{ name, codeRepositories: [] }];
    },
    *operate(operation): EffectGen<OperatorReply> {
      requests.push(operation);
      expect(decode(encode(operation))).toStrictEqual(operation);
      switch (operation._tag) {
        case "ResourceIndex": return indexReply;
        case "CommandSupport": return operation.command === "Provision"
          ? provisionSupport : { _tag: "CommandSupport", command: operation.command };
        case "CallResource": return callReply;
        default: return yield* e.Effect.die("Unexpected organization operation");
      }
    },
  })), e.Effect.provide(ProvisioningImpl.mockLayer({})), e.Effect.provide(ModulesLayer),
  e.Effect.provide(OSPlatformImpl.mockLayer({})),
  e.Effect.provide(e.Stdio.layerTest({
    args: e.Effect.succeed(args), stdout: () => sink(stdout), stderr: () => sink(stderr),
  })), e.Effect.provide(BunServices.layer)));
}

test("the installed static site provider declares repeatable provisioning of one site with administer access", () => {
  expect(installedResourceProviders.find(provider => provider.kind === binding.provider)).toBe(staticSiteHost);
  const site = staticSiteHost.resourceTypes.site;
  const { provision } = site.operations;
  expect(provision.args).toEqual({});
  expect(provision.requires).toBe("administer");
  expect(provision.idempotent).toBe(true);
  expect(provision).not.toHaveProperty("authorizeAt");
  expect(provision.returns).toMatchObject({ kind: "object", isOptional: "required" });
  expect(Object.keys(provision.returns.fields).sort()).toEqual(["resource", "status"]);
  expect(provision.returns.fields.status).toMatchObject({ kind: "literal", value: "ready", isOptional: "required" });
  expect(provision.returns.fields.resource).toBe(site.resource);
});

test("offline help lists provision and explains its empty input without looking up the site", async () => {
  const choices = await run({ words: [target, "--help"] });
  const help = await run({ words: [target, "provision", "--help"] });
  for (const answer of [choices, help]) {
    expect(answer.result).toEqual(e.Result.succeed(undefined));
    expect(answer.memberReads).toBe(0);
    expect(answer.requests).toEqual([]);
  }
  expect(choices.stdout).toEndWith("Choices:\n  create\n  get\n  provision\n  remove\n  update\n");
  expect(help.stdout).toStartWith("Usage: jive org acme resource static-site-host.docs provision [flags]");
  expect(help.stdout).toContain("No input is required. Omit the flag or use --input '{}'.");
});

test("Tab completes the registered site and probes Provision separately from ordinary operations", async () => {
  const sites = await run({ words: ["static-site-host."], complete: true });
  expect(sites.result).toEqual(e.Result.succeed(undefined));
  expect(sites.stdout).toBe(target + "\n");
  expect(sites.requests).toEqual([lookup]);
  const choices = await run({ words: [target, ""], complete: true });
  expect(choices.result).toEqual(e.Result.succeed(undefined));
  expect(choices.stdout).toBe("create\nget\nprovision\nremove\nupdate\n");
  expect(choices.requests).toEqual([lookup, ...probes]);
});

test.each([
  { reason: "unsupported", reply: { _tag: "Failure", reason: "unsupported" } },
  { reason: "unavailable", reply: { _tag: "Failure", reason: "unavailable" } },
  { reason: "only Operation confirmed", reply: { _tag: "CommandSupport", command: "Operation" } },
] as const)("Tab omits provision when support is $reason", async ({ reply }) => {
  const answer = await run({ words: [target, ""], complete: true, provisionSupport: reply });
  expect(answer.result).toEqual(e.Result.succeed(undefined));
  expect(answer.stdout).toBe("create\nget\nremove\nupdate\n");
  expect(answer.requests).toEqual([lookup, ...probes]);
});

test.each([
  { input: "omitted", words: [target, "provision"] },
  { input: "empty", words: [target, "provision", "--input", "{}"] },
])("with input $input the CLI sends one bound Provision and prints only the ready site ID", async ({ words }) => {
  const answer = await run({ words });
  expect(answer.result).toEqual(e.Result.succeed(undefined));
  expect(answer.requests).toStrictEqual([lookup, call]);
  expect(answer.stdout).toBe('{"status":"ready","resource":{"id":"team/handbook"}}\n');
});

function rejection({ result, stdout }: Awaited<ReturnType<typeof run>>) {
  expect(stdout).toBe("");
  if (!e.Result.isFailure(result) || !(result.failure instanceof BadPreconditionsError)) {
    return expect.unreachable("Expected a named resource refusal");
  }
  return result.failure.cause;
}

test.each([
  { fault: "grant refusal", reason: "refused", cause: "could not confirm" },
  { fault: "unsupported deployment", reason: "unsupported", cause: "does not support" },
  { fault: "unverifiable result", reason: "unavailable", cause: "could not confirm" },
] as const)("no retry or create fallback after $fault", async ({ reason, cause }) => {
  const answer = await run({ words: [target, "provision"], callReply: { _tag: "Failure", reason } });
  expect(rejection(answer)).toContain(cause);
  expect(answer.requests).toStrictEqual([lookup, call]);
});

test.each([
  { reason: "unsupported deployment", reply: { _tag: "Failure", reason: "unsupported" }, cause: "does not support" },
  { reason: "unverifiable deployment", reply: { _tag: "Failure", reason: "unavailable" }, cause: "could not confirm" },
  { reason: "no explicit binding", reply: {
    _tag: "ResourceIndex", binding: selection, value: { ...index, bindings: [] },
  }, cause: "could not confirm" },
  { reason: "wildcard instance", reply: {
    _tag: "ResourceIndex", binding: selection, value: { ...index, bindings: [{ ...binding, instance: "team/*" }] },
  }, cause: "could not confirm" },
] as const)("the CLI stops before dispatch on lookup with $reason", async ({ reply, cause }) => {
  const answer = await run({ words: [target, "provision"], indexReply: reply });
  expect(rejection(answer)).toContain(cause);
  expect(answer.requests).toEqual([lookup]);
});

test.each([
  { field: "caller", input: { caller: { holder: "account:other" } }, reserved: true },
  { field: "connection", input: { connection: "github:first" }, reserved: true },
  { field: "id", input: { id: "team/other" }, reserved: true },
  { field: "spec", input: { spec: { repository: { owner: "team", name: "handbook" } } }, reserved: false },
  { field: "domain", input: { domain: "other.invalid" }, reserved: false },
  { field: "archiveUrl", input: { archiveUrl: "https://private.invalid/site" }, reserved: false },
])("provision rejects injected $field without dispatch", async ({ input, reserved }) => {
  const answer = await run({ words: [target, "provision", "--input", JSON.stringify(input)] });
  expect(e.Result.isFailure(answer.result) && answer.result.failure).toBeInstanceOf(UsageError);
  expect(answer.stdout).toBe("");
  expect(answer.requests).toEqual(reserved ? [] : [lookup]);
});

test.each([
  { operation: "publish", input: { archiveUrl: "https://private.invalid/site", message: "update" } },
  { operation: "publication", input: { revision: "private-revision" } },
])("the CLI withholds $operation even with valid provider arguments", async ({ operation, input }) => {
  const help = await run({ words: [target, operation, "--help"] });
  expect(help.stdout).toContain("does not support that operation");
  expect(help.requests).toEqual([]);
  const answer = await run({ words: [target, operation, "--input", JSON.stringify(input)] });
  expect(rejection(answer)).toBe("This resource operation is unavailable.");
  expect(answer.requests).toEqual([lookup]);
});

test.each([
  { reason: "missing ID", value: { status: "ready" } },
  { reason: "different site", value: { status: "ready", resource: { id: "team/other" } } },
  { reason: "unredacted site", value: { status: "ready", resource: {
    id: binding.instance, url: "https://private.invalid/site", domain: null, revision: "private-revision",
  } } },
] as const)("the CLI withholds a ready result with $reason and never retries", async ({ value }) => {
  const answer = await run({ words: [target, "provision"], callReply: { _tag: "CallResource", value } });
  expect(rejection(answer)).toContain("could not confirm");
  expect(JSON.stringify(answer.result)).not.toContain("private");
  expect(answer.requests).toEqual([lookup, call]);
});
