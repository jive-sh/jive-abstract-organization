import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import { CI_SESSION_PATH } from "../app/ci-gate/http";
import { organizationAuthz } from "../app/connectors/authorization";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import type { RepositoryAccounts } from "../app/connectors/repository-accounts";
import { SESSION_SYNC_SECRET_VARIABLE } from "../app/session-sync/crypto";
import {
  ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  REPOSITORY_GRANTS_DEFAULTS,
  connectorResourceGrant,
  createOrganizationAuthzPolicy,
  createTeamPolicy,
  defineRepositoryGrants,
} from "../app/teams/index";
import { buildJob, deployJob, GITHUB_OWNER_ID, NULL, ORGANIZATION } from "./callers";
import { alias, DATADOG, GITHUB, JIRA, MAPLE, NO_ROWS, refusal, SERVER, start, tokenOf, type Server } from "./connector-server";
import { PLAIN } from "./github-pipeline";

/** What the organization's own deploy asks of its connectors, what a deploy job gets of them, and how an owner ends a connection. */
const ADDRESS = "CONVEX_SITE_URL";
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[ADDRESS] = "https://happy-otter-123.convex.site/";
  process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-ci-session-secret";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[ADDRESS];
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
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
  const issuePolicy = createOrganizationAuthzPolicy({
    ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
    organization: ORGANIZATION,
    teamPolicy: createTeamPolicy(ORGANIZATION, []),
    repositoryGrants: [
      defineRepositoryGrants({
        ...REPOSITORY_GRANTS_DEFAULTS,
        repositoryId: "42",
        scope: "deploy",
        permissions: [
          connectorResourceGrant({
            connector: "observabilityMaple",
            provider: "observability",
            resourceType: "metric",
            module: "metrics",
            instance: "prod",
            maybeImmutableId: Option.none(),
            permissions: ["write"],
          }),
        ],
      }),
    ],
  });
  const ISSUE_SERVER: Server = {
    ...SERVER,
    settings: { ...SERVER.settings, ...organizationAuthz(issuePolicy) },
  };
  const post = async (body: object, identity = deployJob, server = ISSUE_SERVER) => {
    const { app, calls } = await start(server);
    const response = await app.fetch("/ci/connectors/issue", {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(identity)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ connection: "observabilityMaple:m-1", grant, ...body }),
    });
    const payload: unknown = await response.json();
    return { status: response.status, body: payload, calls };
  };
  const asked = (idToken: unknown) => ({
    connection: "m-1",
    organization: ORGANIZATION,
    grant,
    job: { repository: { id: "42", owner: "jive-sh", name: "jive" }, environment: "Production", step: "deploy", idToken },
  });

  test("tells the connector which job asks, for which target, and passes on the token it gives (both session-only and deprecated /ci/connectors/issue)", async () => {
    const { app, calls } = await start(ISSUE_SERVER);
    const sessionResp = await app.fetch(CI_SESSION_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(deployJob)}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(sessionResp.status).toBe(200);
    const sessionBody = Schema.decodeUnknownSync(Schema.Struct({ sessionToken: Schema.String }))(await sessionResp.json());
    expect(
      await app.action(makeFunctionReference<"action">("connectors:issue"), {
        connection: "observabilityMaple:m-1",
        grant,
        idToken: "session-token-aud",
        sessionToken: sessionBody.sessionToken,
      }),
    ).toEqual({ status: "issued", credential: "one-use" });
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "issue", args: asked("session-token-aud") }]);

    expect(await post({ idToken: "a-token" })).toMatchObject({ status: 200, calls: [{ mount: "observabilityMaple", name: "issue", args: asked("a-token") }] });
    expect(await post({})).toMatchObject({ status: 200, calls: [{ mount: "observabilityMaple", name: "issue", args: asked(NULL) }] });
  });

  test("refuses issue in org code when the repository has no matching deploy grant", async () => {
    const result = await post({}, deployJob, SERVER);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "refused" });
    expect(result.calls).toEqual([]);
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
    expect(await post(wrong)).toMatchObject({ status: 400, calls: [] });
  });

  test("is closed to a job that deploys nothing", async () => {
    expect(await post({}, { ...buildJob, environment: "" })).toMatchObject({ status: 403, calls: [] });
  });
});

describe("an owner", () => {
  const named: Server = {
    ...SERVER,
    maybeRows: Option.some({ ...NO_ROWS, connectorConnectionAliases: [alias(MAPLE, "prod", "m-1"), alias(DATADOG, "main", "dd-1")] }),
  };

  test("has no legacy connectors:allow or connectors:caller export", async () => {
    const { functions } = await start(SERVER);
    expect("allow" in functions).toBe(false);
    expect("caller" in functions).toBe(false);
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
