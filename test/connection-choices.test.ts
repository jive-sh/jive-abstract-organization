import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import { GITHUB_OWNER_ID, JOBS, member, ORGANIZATION, STRANGERS } from "./callers";
import { alias, chosenDefault, DATADOG, MAPLE, NO_ROWS, refusal, SERVER, start, type Server } from "./connector-server";

/** The connection an owner chooses for a provider: the organization's default, and what a repository or a workflow is bound to. */
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
});

const PROD = "observabilityMaple:m-1";
const MAIN = "observabilityDatadog:dd-1";
const chosen = (provider: string, connectionId: string, organization = ORGANIZATION) => ({ organization, provider, connectionId });
const scope = { scopeKind: "repository", scopeId: "42", provider: "observability" };
const bound = (connectionId: string, more: object = {}) => ({ organization: ORGANIZATION, ...scope, connectionId, ...more });
const NAMED: Server = {
  ...SERVER,
  maybeRows: Option.some({ ...NO_ROWS, connectorConnectionAliases: [alias(MAPLE, "prod", "m-1"), alias(DATADOG, "main", "dd-1")] }),
};
const foreignDefault = { ...chosenDefault("observability", MAIN), organization: "other-org" };
const foreignBinding = { ...bound(MAIN), organization: "other-org", updatedAt: 0 };
const WITH_ANOTHER: Server = {
  ...SERVER,
  maybeRows: Option.some({ ...NO_ROWS, connectorProviderDefaults: [foreignDefault], connectorRepositoryBindings: [foreignBinding] }),
};

test.each([...STRANGERS, { name: "a member", maybeIdentity: Option.some(member) }, ...JOBS])("$name chooses nothing", async ({ maybeIdentity }) => {
  const rows = { connectorProviderDefaults: [chosen("observability", PROD)], connectorRepositoryBindings: [bound(PROD)] };
  const { as, rowsOf } = await start({
    ...SERVER,
    maybeRows: Option.some({
      ...NO_ROWS,
      connectorProviderDefaults: [chosenDefault("observability", PROD)],
      connectorRepositoryBindings: [{ ...bound(PROD), updatedAt: 0 }],
    }),
  });
  const caller = as(maybeIdentity);
  for (const answer of [
    await caller.change("setProviderDefault", { provider: "observability", connection: MAIN }),
    await caller.change("clearProviderDefault", { provider: "observability" }),
    await caller.change("setBinding", { ...scope, connection: MAIN }),
    await caller.change("removeBinding", scope),
  ])
    expect(answer).toEqual({ status: "refused", reason: expect.any(String) });
  expect(await rowsOf("connectorProviderDefaults")).toEqual(rows.connectorProviderDefaults);
  expect(await rowsOf("connectorRepositoryBindings")).toEqual(rows.connectorRepositoryBindings);
});

describe("a provider's default", () => {
  test("is one connection, which the next choice replaces and clearing it takes away", async () => {
    const { owner, rowsOf } = await start(NAMED);
    expect(await owner.change("setProviderDefault", { provider: "observability", connection: "maple.prod" })).toEqual({
      status: "updated",
      provider: "observability",
      ref: "maple.prod",
      connectionId: PROD,
    });
    expect(await rowsOf("connectorProviderDefaults")).toEqual([chosen("observability", PROD)]);
    await owner.change("setProviderDefault", { provider: "observability", connection: MAIN });
    await owner.change("setProviderDefault", { provider: "git-host", connection: "github.gh-1" });
    expect(await rowsOf("connectorProviderDefaults")).toEqual([chosen("observability", MAIN), chosen("git-host", "github:gh-1")]);
    const cleared = { status: "cleared", provider: "observability" };
    expect(await owner.change("clearProviderDefault", { provider: "observability" })).toEqual(cleared);
    expect(await owner.change("clearProviderDefault", { provider: "observability" })).toEqual(cleared);
    expect(await rowsOf("connectorProviderDefaults")).toEqual([chosen("git-host", "github:gh-1")]);
  });

  test("is each organization's own", async () => {
    const { owner, rowsOf } = await start(WITH_ANOTHER);
    await owner.change("clearProviderDefault", { provider: "observability" });
    await owner.change("setProviderDefault", { provider: "observability", connection: PROD });
    expect(await rowsOf("connectorProviderDefaults")).toEqual([chosen("observability", MAIN, "other-org"), chosen("observability", PROD)]);
  });

  test.each([
    { args: { provider: "Observability", connection: PROD }, reason: "Expected a valid resource provider name." },
    { args: { provider: "observability", connection: "github.gh-1" }, reason: "Connection github.gh-1 does not implement provider observability." },
    {
      args: { provider: "observability", connection: "observabilityMaple:m-9" },
      reason: "Connection observabilityMaple:m-9 is not an active connection of this organization.",
    },
  ])("is refused for $args", async ({ args, reason }) => {
    const { owner, rowsOf } = await start(NAMED);
    expect(await owner.change("setProviderDefault", args)).toEqual(refusal(reason));
    expect(await rowsOf("connectorProviderDefaults")).toEqual([]);
  });

  test("is cleared only for a provider's name", async () => {
    expect(await (await start(NAMED)).owner.change("clearProviderDefault", { provider: "" })).toEqual(refusal("Expected a valid resource provider name."));
  });
});

describe("a binding", () => {
  test("is one connection for a provider, and another for one of its resources, each replaced and removed alone", async () => {
    const { owner, rowsOf } = await start(NAMED);
    const metric = { resource: "metric" };
    expect(await owner.change("setBinding", { ...scope, connection: "maple.prod" })).toEqual({
      status: "bound",
      ...scope,
      ref: "maple.prod",
      connectionId: PROD,
    });
    expect(await owner.change("setBinding", { ...scope, ...metric, connection: "maple.prod" })).toEqual({
      status: "bound",
      ...scope,
      ...metric,
      ref: "maple.prod",
      connectionId: PROD,
    });
    await owner.change("setBinding", { ...scope, ...metric, connection: "datadog.main" });
    await owner.change("setBinding", { ...scope, scopeKind: "workflow", scopeId: "reviewing", connection: "datadog.main" });
    const workflow = bound(MAIN, { scopeKind: "workflow", scopeId: "reviewing" });
    expect(await rowsOf("connectorRepositoryBindings")).toEqual([bound(PROD), bound(MAIN, metric), workflow]);
    expect(await owner.change("removeBinding", scope)).toEqual({ status: "removed" });
    expect(await rowsOf("connectorRepositoryBindings")).toEqual([bound(MAIN, metric), workflow]);
    for (const other of [
      { ...scope, resource: "monitor" },
      { ...scope, ...metric, scopeId: "43" },
      { ...scope, ...metric, scopeKind: "workflow" },
      { ...scope, ...metric, provider: "git-host" },
    ]) {
      expect(await owner.change("removeBinding", other)).toEqual({ status: "removed" });
    }
    expect(await rowsOf("connectorRepositoryBindings")).toEqual([bound(MAIN, metric), workflow]);
  });

  test("is each organization's own", async () => {
    const { owner, rowsOf } = await start(WITH_ANOTHER);
    await owner.change("removeBinding", scope);
    await owner.change("setBinding", { ...scope, connection: PROD });
    expect(await rowsOf("connectorRepositoryBindings")).toEqual([bound(MAIN, { organization: "other-org" }), bound(PROD)]);
  });

  test.each([
    { wrong: { scopeId: " " }, reason: "Expected a valid repository or workflow identifier." },
    { wrong: { scopeId: "r".repeat(201) }, reason: "Expected a valid repository or workflow identifier." },
    { wrong: { provider: "Observability" }, reason: "Expected a valid resource provider name." },
    { wrong: { resource: "Metric" }, reason: "Expected a valid resource name." },
    { wrong: { connection: "maple.gone" }, reason: "Connection maple.gone is not an active connection of this organization." },
    { wrong: { connection: "github.gh-1" }, reason: "Connection github.gh-1 does not implement provider observability." },
    { wrong: { resource: "repository" }, reason: "Connection maple.prod does not provide observability.repository." },
  ])("is refused: $reason", async ({ wrong, reason }) => {
    const { owner, rowsOf } = await start(NAMED);
    expect(await owner.change("setBinding", { ...scope, connection: "maple.prod", ...wrong })).toEqual(refusal(reason));
    expect(await rowsOf("connectorRepositoryBindings")).toEqual([]);
  });
});
