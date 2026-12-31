import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import type { RepositoryAccounts } from "../app/connectors/repository-accounts";
import { buildJob, deployJob, GITHUB_OWNER_ID, NULL, ORGANIZATION } from "./callers";
import { alias, DATADOG, GITHUB, JIRA, MAPLE, NO_ROWS, refusal, SERVER, start, tokenOf, type Server } from "./connector-server";
import { PLAIN } from "./github-pipeline";

/** What the organization's own deploy asks of its connectors, what a deploy job gets of them, and how an owner ends a connection. */
const ADDRESS = "CONVEX_SITE_URL";
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[ADDRESS] = "https://happy-otter-123.convex.site/";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[ADDRESS];
});
const { observabilityMaple: maple, observabilityDatadog: datadog, taskBoardJira: jira } = SERVER.connectors;
const asDeploy = async (server: Server, name: string, args: object = {}): Promise<unknown> =>
  (await start(server)).app.action(makeFunctionReference<"action">(`connectors:${name}`), { ...args });

describe("connecting from a pipeline variable", () => {
  const settling = (connect: object) => {
    const settled: Array<unknown> = [];
    const unused = () => Promise.reject(new Error("a deploy's connect asks for no such thing"));
    const accounts: RepositoryAccounts = {
      supportsMultipleAccounts: () => false,
      knownRepositories: unused,
      list: unused,
      findAccount: unused,
      observeJob: unused,
      movePins: unused,
      reconcileSignIn: (_ctx, mount, starting) => {
        settled.push({ mount, starting });
        return Promise.resolve(NULL);
      },
    };
    const server: Server = {
      ...SERVER,
      settings: { ...SERVER.settings, signInOf: { observabilityDatadog: (value) => `key:${value}` }, maybeRepositoryAccounts: Option.some(accounts) },
      connectors: { ...SERVER.connectors, observabilityDatadog: { ...datadog, signIn: { ...datadog.signIn, connect } } },
    };
    return { settled, server };
  };
  const connect = async (server: Server) => {
    const { app, calls } = await start(server);
    return {
      answer: await app.action(makeFunctionReference<"action">("connectors:connectFromVariable"), { mount: "observabilityDatadog", reach: ["*"], value: "v" }),
      calls,
    };
  };
  const connected = { status: "connected", connection: "new", account: { id: "a", name: "a" } };

  test("gives the connector the variable's value as its sign-in, and settles the repositories' accounts", async () => {
    const { settled, server } = settling(connected);
    const { answer, calls } = await connect(server);
    expect(answer).toEqual({ status: "connected", connection: "observabilityDatadog:new" });
    expect(calls).toEqual([{ mount: "observabilityDatadog", name: "connect", args: { organization: ORGANIZATION, reach: ["*"], blob: "key:v" } }]);
    expect(settled).toEqual([{ mount: "observabilityDatadog", starting: false }]);
  });

  test("says which earlier credential the connector couldn't end", async () => {
    expect((await connect(settling({ ...connected, previousNotEnded: "The old key still works." }).server)).answer).toEqual({
      status: "connected",
      connection: "observabilityDatadog:new",
      previousNotEnded: "The old key still works.",
    });
  });

  test.each([
    { answer: refusal("That key is revoked."), said: refusal("That key is revoked.") },
    { answer: { status: "failed" }, said: refusal("the connector refused the sign-in") },
  ])("settles nothing when the connector answers $answer", async ({ answer, said }) => {
    const { settled, server } = settling(answer);
    expect((await connect(server)).answer).toEqual(said);
    expect(settled).toEqual([]);
  });
});

describe("the address a compute connector reports to", () => {
  const compute = [{ provider: "compute", type: "worker" }];
  const one: Server = { ...SERVER, installed: [MAPLE, JIRA], connectors: { ...SERVER.connectors, taskBoardJira: { ...jira, types: compute } } };

  test("is this server's own", async () => {
    expect(await asDeploy(one, "serverEnvironment")).toEqual([
      { name: "WORKER_REPORT_URL", value: "https://happy-otter-123.convex.site/connectors/compute/jira/worker-report" },
    ]);
  });

  test("is none without a compute connector, or without an address", async () => {
    expect(await asDeploy(SERVER, "serverEnvironment")).toEqual([]);
    process.env[ADDRESS] = "";
    expect(await asDeploy(one, "serverEnvironment")).toEqual([]);
    delete process.env[ADDRESS];
    expect(await asDeploy(one, "serverEnvironment")).toEqual([]);
  });

  const two: Server = { ...one, connectors: { ...one.connectors, observabilityMaple: { ...maple, types: compute } } };
  test("stays the old connector's while another takes its place", async () => {
    const replacing: InstalledConnector = { ...MAPLE, movesFrom: [{ mount: JIRA.mount, covers: [{ provider: "compute", resourceType: "worker" }] }] };
    expect(await asDeploy({ ...two, installed: [replacing, JIRA] }, "serverEnvironment")).toEqual(await asDeploy(one, "serverEnvironment"));
  });

  test("is never shared by two compute connectors", async () => {
    await expect(asDeploy(two, "serverEnvironment")).rejects.toThrow("the organization installs 2 compute connectors; WORKER_REPORT_URL names one route");
  });
});

describe("post-deploy connector readback", () => {
  test("reads back every installed connector mount via connection:types and is internal only", async () => {
    const { app, functions } = await start(SERVER);
    expect(functions.readback).toHaveProperty("isInternal", true);
    expect(functions.readback).not.toHaveProperty("isPublic", true);
    expect(await app.action(makeFunctionReference<"action">("connectors:readback"), {})).toEqual([
      { status: "ok", mount: "github", system: "github", types: [{ provider: "git-host", type: "repository" }] },
      {
        status: "ok",
        mount: "observabilityMaple",
        system: "maple",
        types: [
          { provider: "observability", type: "monitor" },
          { provider: "observability", type: "metric" },
        ],
      },
      {
        status: "ok",
        mount: "observabilityDatadog",
        system: "datadog",
        types: [
          { provider: "observability", type: "monitor" },
          { provider: "observability", type: "metric" },
        ],
      },
    ]);
  });

  test("reports throwing, unreadable, and missing connector mounts without leaking raw errors or hiding healthy mounts", async () => {
    const makeInstalled = (mount: string, system: string): InstalledConnector => ({
      ...PLAIN,
      mount,
      identity: { system, name: system, reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
    });
    const broken = makeInstalled("brokenMount", "broken");
    const unreadable = makeInstalled("badShapeMount", "bad");
    const unmounted = makeInstalled("unmountedMount", "missing");
    const installed = [GITHUB, broken, unreadable, unmounted];

    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/connectors.ts": () =>
        Promise.resolve(connectorFunctions({ ...CONNECTOR_DEFAULTS, organization: ORGANIZATION, installed, components: componentsGeneric() })),
    });
    app.registerComponent("github", defineSchema({}), {
      "./github/_generated/api.ts": () => Promise.resolve({}),
      "./github/connection.ts": () => Promise.resolve({ types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository" }] }) }),
    });
    app.registerComponent("brokenMount", defineSchema({}), {
      "./brokenMount/_generated/api.ts": () => Promise.resolve({}),
      "./brokenMount/connection.ts": () =>
        Promise.resolve({
          types: queryGeneric({
            args: {},
            handler: () => {
              throw new Error("secret-env-leak");
            },
          }),
        }),
    });
    app.registerComponent("badShapeMount", defineSchema({}), {
      "./badShapeMount/_generated/api.ts": () => Promise.resolve({}),
      "./badShapeMount/connection.ts": () => Promise.resolve({ types: queryGeneric({ args: {}, handler: () => "not-an-array" }) }),
    });

    const report = await app.action(makeFunctionReference<"action">("connectors:readback"), {});
    expect(report).toEqual([
      { status: "ok", mount: "github", system: "github", types: [{ provider: "git-host", type: "repository" }] },
      { status: "failed", mount: "brokenMount", system: "broken", reason: "connection:types did not answer" },
      { status: "failed", mount: "badShapeMount", system: "bad", reason: "connection:types returned an unreadable response" },
      { status: "failed", mount: "unmountedMount", system: "missing", reason: "connection:types did not answer" },
    ]);
    expect(JSON.stringify(report)).not.toContain("secret-env-leak");

    const withoutComponentMap = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/connectors.ts": () =>
        Promise.resolve(connectorFunctions({ ...CONNECTOR_DEFAULTS, organization: ORGANIZATION, installed: [unmounted], components: {} })),
    });
    expect(await withoutComponentMap.action(makeFunctionReference<"action">("connectors:readback"), {})).toEqual([
      { status: "failed", mount: "unmountedMount", system: "missing", reason: "connection:types is not mounted" },
    ]);
  });
});

test("a connector's sign-in attempts are listed for the deployment's admin, this organization's alone", async () => {
  const { app, calls, functions } = await start({ ...SERVER, settings: { ...SERVER.settings, signInDiagnosticMounts: ["observabilityMaple"] } });
  expect(await app.query(makeFunctionReference<"query">("connectors:signInDiagnostics"), {})).toEqual([{ mount: "observabilityMaple", rows: ["one attempt"] }]);
  expect(calls).toEqual([{ mount: "observabilityMaple", name: "diagnostics", args: { organization: ORGANIZATION } }]);
  expect(functions.signInDiagnostics).toHaveProperty("isInternal", true);
  expect(functions.signInDiagnostics).not.toHaveProperty("isPublic", true);
});

describe("the route that makes a deploy job a credential", () => {
  const grant = { resourceType: "metric", instance: "prod", permission: "write" };
  const post = async (body: object, identity = deployJob) => {
    const { app, calls } = await start(SERVER);
    const response = await app.fetch("/ci/connectors/issue", {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(identity)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ connection: "observabilityMaple:m-1", grant, ...body }),
    });
    await response.text();
    return { status: response.status, calls };
  };
  const asked = (idToken: unknown) => ({
    connection: "m-1",
    caller: { holder: "repository:42", organization: ORGANIZATION },
    grant,
    job: { repository: { id: "42", owner: "jive-sh", name: "jive" }, environment: "Production", step: "deploy", idToken },
  });

  test("tells the connector which job asks, for which grant, and passes on the token it gives", async () => {
    expect(await post({ idToken: "a-token" })).toEqual({ status: 200, calls: [{ mount: "observabilityMaple", name: "issue", args: asked("a-token") }] });
    expect(await post({})).toEqual({ status: 200, calls: [{ mount: "observabilityMaple", name: "issue", args: asked(NULL) }] });
  });

  test.each([
    { grant: { ...grant, everything: true } },
    { grant: { resourceType: "metric", instance: "prod" } },
    { grant: { ...grant, instance: "" } },
    { grant: ["metric", "prod", "write"] },
    { grant: NULL },
    { idToken: "" },
    { idToken: 1 },
    { organization: ORGANIZATION },
  ])("takes nothing else: %p", async (wrong) => {
    expect(await post(wrong)).toEqual({ status: 400, calls: [] });
  });

  test("is closed to a job that deploys nothing", async () => {
    expect(await post({}, { ...buildJob, environment: "" })).toEqual({ status: 403, calls: [] });
  });
});

describe("an owner", () => {
  const named: Server = {
    ...SERVER,
    maybeRows: Option.some({ ...NO_ROWS, connectorConnectionAliases: [alias(MAPLE, "prod", "m-1"), alias(DATADOG, "main", "dd-1")] }),
  };

  test("grants to their own account, as who they are", async () => {
    const { owner, calls } = await start(SERVER);
    expect(await owner.act("allow", { connection: "observabilityMaple:m-1", holder: { account: "self" }, grants: [] })).toEqual({
      status: "allowed",
      holder: "account:account-owner",
    });
    expect(calls).toEqual([
      { mount: "observabilityMaple", name: "allow", args: { organization: ORGANIZATION, connection: "m-1", holder: "account:account-owner", grants: [] } },
    ]);
  });

  test("disconnects an account whose credential can't be read only by saying so", async () => {
    const { owner, calls } = await start(SERVER);
    await owner.act("disconnect", { connectionId: "observabilityMaple:m-1", forgetUnreadable: false });
    await owner.act("disconnect", { connectionId: "observabilityMaple:m-2", forgetUnreadable: true });
    expect(calls.map(({ args }) => args)).toEqual([
      { organization: ORGANIZATION, connection: "m-1" },
      { organization: ORGANIZATION, connection: "m-2", forgetUnreadable: true },
    ]);
  });

  test("keeps the name of an account that couldn't be disconnected", async () => {
    const { owner, rowsOf } = await start({
      ...named,
      connectors: { ...SERVER.connectors, observabilityMaple: { ...maple, disconnect: refusal("Unreadable.") } },
    });
    expect(await owner.act("disconnect", { connection: "maple.prod" })).toEqual(refusal("Could not disconnect that account."));
    expect(await rowsOf("connectorConnectionAliases")).toHaveLength(2);
  });

  test.each([{ args: {} }, { args: { connection: " " } }, { args: { connectionId: "" } }, { args: { connection: "maple.gone" } }])(
    "disconnects nothing by $args",
    async ({ args }) => {
      const { owner, calls } = await start(named);
      expect(await owner.act("disconnect", args)).toEqual(refusal("That account is not connected."));
      expect(calls).toEqual([]);
    },
  );
});
