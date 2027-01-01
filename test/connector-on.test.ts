import {
  ADMIN_TEAM,
  CI_HTTP_DEFAULTS,
  CI_SESSION_PATH,
  ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  REPOSITORY_GRANTS_DEFAULTS,
  SESSION_SYNC_SECRET_VARIABLE,
  TEAM_DEFAULTS,
  connectorResourceGrant,
  createOrganizationAuthzPolicy,
  createTeamPolicy,
  defineRepositoryGrants,
  defineTeam,
  installCiHttp,
  orgPermissions,
  organizationAuthz,
  sessionSyncFunctions,
  sessionSyncTables,
  teamFunctions,
  teamTables,
} from "../app/index";
import { seedSyncedCallerToken } from "./synced-session-fixture";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, httpRouter, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Schema } from "effect";
import { CI_DISCOVER_PATH, CI_ON_PATH, connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { resourceTables } from "@jive-sh/workflow-platform";
import { buildJob, deployJob, GITHUB_OWNER_ID, member, NULL, ORGANIZATION, owner, pullRequestJob, STRANGERS } from "./callers";
import {
  account,
  alias,
  chosenDefault,
  DATADOG,
  GITHUB,
  MAPLE,
  NO_ROWS,
  refusal,
  resourceType,
  SERVER,
  start,
  tokenOf,
  PIPELINE_KEYS,
  type Connector,
  type Server,
} from "./connector-server";

/** What runs when somebody asks for an action on a provider's resource (`on`): on whose connection, and as whom. */
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
  process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-ci-session-secret";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
});

const obsGrant = (connector: string, resourceTypeName: string, module: string, instance: string, permissions: ReadonlyArray<string>) =>
  connectorResourceGrant({
    connector,
    provider: "observability",
    resourceType: resourceTypeName,
    module,
    instance,
    maybeImmutableId: Option.none(),
    permissions,
  });

const fullObservabilityGrants = [
  obsGrant("observabilityMaple", "monitor", "monitors", "*", ["read", "write"]),
  obsGrant("observabilityMaple", "metric", "metrics", "*", ["read", "write"]),
  obsGrant("observabilityMaple", "metric", "metrics", "prod", ["read", "write"]),
  obsGrant("observabilityDatadog", "monitor", "monitors", "*", ["read", "write"]),
  obsGrant("observabilityDatadog", "metric", "metrics", "*", ["read", "write"]),
  obsGrant("observabilityDatadog", "metric", "metrics", "prod", ["read", "write"]),
];

const authorizedMember = { ...member, teams: ["operators"] };
const defaultAuthzPolicy = createOrganizationAuthzPolicy({
  ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  organization: ORGANIZATION,
  teamPolicy: createTeamPolicy(ORGANIZATION, [
    defineTeam({
      ...TEAM_DEFAULTS,
      name: ADMIN_TEAM,
      permissions: [orgPermissions.all, ...fullObservabilityGrants],
    }),
    defineTeam({
      ...TEAM_DEFAULTS,
      name: "operators",
      permissions: [orgPermissions.connectors.read, ...fullObservabilityGrants],
    }),
  ]),
  repositoryGrants: [
    defineRepositoryGrants({
      ...REPOSITORY_GRANTS_DEFAULTS,
      repositoryId: "42",
      scope: "deploy",
      permissions: fullObservabilityGrants,
    }),
    defineRepositoryGrants({
      ...REPOSITORY_GRANTS_DEFAULTS,
      repositoryId: "42",
      scope: "ci",
      permissions: fullObservabilityGrants,
    }),
  ],
});

const AUTHZ_SETTINGS = { ...SERVER.settings, ...organizationAuthz(defaultAuthzPolicy) };
const named = [alias(MAPLE, "prod", "m-1"), alias(MAPLE, "staging", "m-2"), alias(DATADOG, "main", "dd-1")];
const withRows = (rows: typeof NO_ROWS): Server => ({
  ...SERVER,
  settings: AUTHZ_SETTINGS,
  maybeRows: Option.some({ ...rows, connectorConnectionAliases: named }),
});
const NAMED = withRows(NO_ROWS);
const withMaple = (observabilityMaple: Connector): Server => ({ ...NAMED, connectors: { ...SERVER.connectors, observabilityMaple } });
const maple = SERVER.connectors.observabilityMaple;

const CiSessionResponse = Schema.Struct({
  status: Schema.Literal("authenticated"),
  sessionToken: Schema.String,
  expiresAt: Schema.Number,
  kind: Schema.Literals(["job", "ci-job"]),
  holder: Schema.String,
});

const MONITORS = { provider: "observability", resource: "monitor", action: "list" };
const INGEST = { provider: "observability", resource: "metric", action: "ingestBatch", args: { id: "prod" } };
const PROD = { ref: "maple.prod", connector: "maple", id: "prod", mount: "observabilityMaple", connectionId: "observabilityMaple:m-1" };
const STAGING = { ...PROD, ref: "maple.staging", id: "staging", connectionId: "observabilityMaple:m-2" };
const MAIN = { ref: "datadog.main", connector: "datadog", id: "main", mount: "observabilityDatadog", connectionId: "observabilityDatadog:dd-1" };
const answered = (connection: typeof PROD, source: string) => ({ status: "answered", connection: { ...connection, source }, result: { status: "done" } });
const on = async (server: Server, identity: object, request: object) => {
  const { as, calls } = await start(server);
  return { answer: await as(Option.some(identity)).act("on", request), calls };
};

describe("who runs an action", () => {
  test.each([
    { name: "an owner", identity: owner },
    { name: "an authorized member", identity: authorizedMember },
    { name: "a deploy job", identity: deployJob },
    { name: "a build job", identity: buildJob },
    { name: "a pull request's job", identity: pullRequestJob },
  ])("is $name, authorized in org code with { connection, organization, ... } and zero caller", async ({ identity }) => {
    const { answer, calls } = await on(NAMED, identity, INGEST);
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "metrics.ingestBatch", args: { id: "prod", connection: "m-1", organization: ORGANIZATION } }]);
  });

  test("authorizes CI jobs via session-only connectors:on after POST /ci/session", async () => {
    for (const identity of [deployJob, buildJob, pullRequestJob]) {
      const { app, calls, as } = await start(NAMED);
      const exchanged = Schema.decodeUnknownSync(CiSessionResponse)(await as(Option.some(identity)).exchangeCiSession());
      const answer = await app.action(makeFunctionReference<"action">("connectors:on"), {
        ...INGEST,
        sessionToken: exchanged.sessionToken,
      });
      expect(answer).toEqual(answered(PROD, "default"));
      expect(calls).toEqual([
        { mount: "observabilityMaple", name: "metrics.ingestBatch", args: { id: "prod", connection: "m-1", organization: ORGANIZATION } },
      ]);
    }
  });

  test("refuses an authenticated member with no matching team grant before calling the connector", async () => {
    const { answer, calls } = await on(NAMED, member, INGEST);
    expect(answer).toMatchObject({ status: "refused", connection: { ...PROD, source: "default" } });
    expect(calls).toEqual([]);
  });

  test.each([...STRANGERS])("is never $name", async ({ maybeIdentity }) => {
    const { as, calls } = await start(NAMED);
    expect(await as(maybeIdentity).act("on", INGEST)).toEqual({ status: "refused", reason: expect.any(String) });
    expect(calls).toEqual([]);
  });

  test.each([
    { given: { caller: { holder: "repository:1" } } },
    { given: { connection: "m-2" } },
    { given: { organization: "other-org" } },
    { given: [] },
    { given: "all" },
  ])("is never named by the call's own arguments: $given", async ({ given }) => {
    const { answer, calls } = await on(NAMED, owner, { ...MONITORS, args: given });
    expect(answer).toEqual({
      ...refusal("a call's arguments are an object, and never name the connection, organization, or caller: this server does"),
      connection: { ...PROD, source: "default" },
    });
    expect(calls).toEqual([]);
  });
});

describe("which connection it runs on", () => {
  const binding = (scopeKind: string, scopeId: string, connectionId: string, more: object = {}) => ({
    organization: ORGANIZATION,
    scopeKind,
    scopeId,
    provider: "observability",
    connectionId,
    updatedAt: 0,
    ...more,
  });
  const ofRepository = (scopeId: string, connectionId: string, more: object = {}) => binding("repository", scopeId, connectionId, more);
  const bound = (...connectorRepositoryBindings: ReadonlyArray<object>) =>
    withRows({ ...NO_ROWS, connectorRepositoryBindings, connectorProviderDefaults: [chosenDefault("observability", MAIN.connectionId)] });

  test("is the one the call names, whatever is bound or chosen", async () => {
    expect((await on(bound(ofRepository("42", STAGING.connectionId)), deployJob, { ...MONITORS, connector: "maple.prod" })).answer).toEqual(
      answered(PROD, "explicit"),
    );
  });

  test.each([
    { connector: "maple.gone", reason: "Connection maple.gone is not an active connection of this organization." },
    { connector: "github.gh-1", reason: "Connection github.gh-1 does not provide observability.monitor." },
  ])("is no other when $connector can't be used", async ({ connector, reason }) => {
    const { answer, calls } = await on(NAMED, owner, { ...MONITORS, connector });
    expect(answer).toEqual(refusal(reason));
    expect(calls).toEqual([]);
  });

  test("is the organization's default where nothing is bound, then the first that provides the resource", async () => {
    expect((await on(bound(), authorizedMember, MONITORS)).answer).toEqual(answered(MAIN, "default"));
    expect((await on(NAMED, authorizedMember, MONITORS)).answer).toEqual(answered(PROD, "default"));
    const onlyMetrics = {
      ...bound(),
      connectors: {
        ...SERVER.connectors,
        observabilityDatadog: { ...SERVER.connectors.observabilityDatadog, types: [{ provider: "observability", type: "metric" }] },
      },
    };
    expect((await on(onlyMetrics, authorizedMember, MONITORS)).answer).toEqual(answered(PROD, "default"));
  });

  test("is none where no connection provides the resource", async () => {
    expect((await on({ ...NAMED, installed: [GITHUB] }, owner, MONITORS)).answer).toEqual(
      refusal("No connected connector provides observability.monitor for this organization."),
    );
  });

  test.each([
    { name: "by its id", rows: [ofRepository("42", STAGING.connectionId)], connection: STAGING },
    { name: "by its name, in any case", rows: [ofRepository("Jive-sh/JIVE", STAGING.connectionId)], connection: STAGING },
    {
      name: "by its id before its name",
      rows: [ofRepository("jive-sh/jive", PROD.connectionId, { resource: "monitor" }), ofRepository("42", STAGING.connectionId)],
      connection: STAGING,
    },
    {
      name: "for this resource before the whole provider",
      rows: [ofRepository("42", PROD.connectionId), ofRepository("42", STAGING.connectionId, { resource: "monitor" })],
      connection: STAGING,
    },
  ])("is the one a job's repository is bound to $name", async ({ rows, connection }) => {
    expect((await on(bound(...rows), buildJob, MONITORS)).answer).toEqual(answered(connection, "binding"));
  });

  test.each([
    { name: "another repository", rows: [ofRepository("99", STAGING.connectionId), ofRepository("jive-sh/other", STAGING.connectionId)] },
    { name: "another resource", rows: [ofRepository("42", STAGING.connectionId, { resource: "metric" })] },
    { name: "another provider", rows: [ofRepository("42", STAGING.connectionId, { provider: "git-host" })] },
    { name: "a workflow of the same name", rows: [binding("workflow", "42", STAGING.connectionId)] },
    { name: "another organization's", rows: [ofRepository("42", STAGING.connectionId, { organization: "other-org" })] },
  ])("is not what is bound for $name", async ({ rows }) => {
    expect((await on(bound(...rows), buildJob, MONITORS)).answer).toEqual(answered(MAIN, "default"));
  });

  test("is not what a repository is bound to when a person asks", async () => {
    expect((await on(bound(ofRepository("42", STAGING.connectionId)), owner, MONITORS)).answer).toEqual(answered(MAIN, "default"));
  });

  test.each([
    { connectionId: "observabilityMaple:m-9", reason: "The bound connection observabilityMaple:m-9 for repository jive-sh/jive is no longer connected." },
    { connectionId: "github:gh-1", reason: "The bound connection github:gh-1 does not provide observability.monitor." },
  ])("is no other when the bound $connectionId can't be used", async ({ connectionId, reason }) => {
    const { answer, calls } = await on(bound(ofRepository("42", connectionId)), buildJob, MONITORS);
    expect(answer).toEqual(refusal(reason));
    expect(calls).toEqual([]);
  });

  describe("for a workflow a person names", () => {
    const declared = (workflow: string, connection: string, more: object = {}) => ({
      workflow,
      resource: "primary",
      provider: "observability",
      type: "monitor",
      connection,
      instance: "prod",
      ...more,
    });
    const inWorkflow = async (server: Server, workflow = "alerts") => (await on(server, authorizedMember, { ...MONITORS, workflow })).answer;
    const declaring = (...resourceBindings: ReadonlyArray<object>) => withRows({ ...NO_ROWS, resourceBindings });

    test("is the one it is bound to, before what its own resources are bound to", async () => {
      const server = withRows({
        ...NO_ROWS,
        connectorRepositoryBindings: [binding("workflow", "alerts", STAGING.connectionId)],
        resourceBindings: [declared("alerts", MAIN.connectionId)],
      });
      expect(await inWorkflow(server)).toEqual(answered(STAGING, "binding"));
      expect(await inWorkflow(server, "Alerts")).toEqual(answered(PROD, "default"));
    });

    test("is the one its resources of this type are bound to", async () => {
      expect(await inWorkflow(declaring(declared("alerts", MAIN.connectionId), declared("alerts", MAIN.connectionId, { resource: "second" })))).toEqual(
        answered(MAIN, "binding"),
      );
      expect(
        await inWorkflow(
          declaring(
            declared("other", MAIN.connectionId),
            declared("alerts", MAIN.connectionId, { type: "metric" }),
            declared("alerts", MAIN.connectionId, { provider: "git-host" }),
          ),
        ),
      ).toEqual(answered(PROD, "default"));
    });

    test.each([
      {
        rows: [declared("alerts", MAIN.connectionId), declared("alerts", PROD.connectionId)],
        reason: "Workflow alerts binds multiple connections for observability.monitor; pass a connector override.",
      },
      {
        rows: [declared("alerts", "observabilityMaple:m-9")],
        reason: "The bound connection observabilityMaple:m-9 for workflow alerts is no longer connected.",
      },
      { rows: [declared("alerts", "github:gh-1")], reason: "The bound connection github:gh-1 does not provide observability.monitor." },
    ])("is none when: $reason", async ({ rows, reason }) => {
      expect(await inWorkflow(declaring(...rows))).toEqual(refusal(reason));
    });

    test("is none for a job, which names no workflow, nor for a name that can't be one", async () => {
      for (const identity of [deployJob, buildJob])
        expect((await on(NAMED, identity, { ...MONITORS, workflow: "alerts" })).answer).toEqual(refusal("Invalid arguments."));
      for (const workflow of ["", "w".repeat(201)]) expect(await inWorkflow(NAMED, workflow)).toEqual(refusal("Expected a valid workflow name."));
    });
  });

  describe("for a repository an owner chose an account for", () => {
    const unused = () => Promise.reject(new Error("on asks for no such thing"));
    const choosing = (rows: ReadonlyArray<object>, accounts: ReadonlyMap<string, string>) => {
      const asked: Array<unknown> = [];
      const server: Server = {
        ...bound(...rows),
        settings: {
          ...AUTHZ_SETTINGS,
          maybeRepositoryAccounts: Option.some({
            supportsMultipleAccounts: () => true,
            knownRepositories: unused,
            list: unused,
            observeJob: unused,
            reconcileSignIn: unused,
            movePins: unused,
            findAccount: (_ctx, mount, repository) => {
              asked.push({ mount, repository });
              return Promise.resolve(Option.fromUndefinedOr(accounts.get(mount)));
            },
          }),
        },
      };
      return { asked, server };
    };
    const repository = { id: "42", name: "jive-sh/jive" };

    test("is that account, asked of each connector that provides the resource", async () => {
      const { asked, server } = choosing([], new Map([["observabilityMaple", "m-2"]]));
      expect((await on(server, deployJob, MONITORS)).answer).toEqual(answered(STAGING, "binding"));
      expect(asked).toEqual([
        { mount: "observabilityMaple", repository },
        { mount: "observabilityDatadog", repository },
      ]);
    });

    test.each([
      {
        name: "it is bound to another",
        rows: [ofRepository("42", PROD.connectionId)],
        accounts: new Map([["observabilityMaple", "m-2"]]),
        answer: answered(PROD, "binding"),
      },
      {
        name: "accounts of two connectors were chosen",
        rows: [],
        accounts: new Map([
          ["observabilityMaple", "m-2"],
          ["observabilityDatadog", "dd-1"],
        ]),
        answer: answered(MAIN, "default"),
      },
      { name: "the chosen account is no longer attached", rows: [], accounts: new Map([["observabilityMaple", "m-9"]]), answer: answered(MAIN, "default") },
    ])("is not that account when $name", async ({ rows, accounts, answer }) => {
      expect((await on(choosing(rows, accounts).server, deployJob, MONITORS)).answer).toEqual(answer);
    });
  });
});

describe("what runs", () => {
  test.each([
    { action: "create", args: {}, expectedArgs: { connection: "m-1", organization: ORGANIZATION } },
    { action: "get", args: { id: "mon-1" }, expectedArgs: { id: "mon-1", connection: "m-1", organization: ORGANIZATION } },
    { action: "list", args: {}, expectedArgs: { connection: "m-1", organization: ORGANIZATION } },
    { action: "update", args: { id: "mon-1" }, expectedArgs: { id: "mon-1", connection: "m-1", organization: ORGANIZATION } },
    { action: "remove", args: { id: "mon-1" }, expectedArgs: { id: "mon-1", connection: "m-1", organization: ORGANIZATION } },
  ])("is $action, which every resource type has", async ({ action, args, expectedArgs }) => {
    const { answer, calls } = await on(NAMED, owner, { ...MONITORS, action, args });
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([
      {
        mount: "observabilityMaple",
        name: `monitors.${action}`,
        args: expectedArgs,
      },
    ]);
  });

  const refusedOn = (reason: string) => ({ ...refusal(reason), connection: { ...PROD, source: "default" } });
  test("is nothing the connector's schema doesn't declare", async () => {
    const { answer, calls } = await on(NAMED, owner, { ...MONITORS, action: "ingestBatch" });
    expect(answer).toEqual(refusedOn("observability.monitor has no action ingestBatch on maple."));
    expect(calls).toEqual([]);
  });

  test("is never setup, even if a connector's schema lists setup as an operation", async () => {
    const listedSetup = {
      name: "setup",
      requires: "write",
      authorizeAt: "createdIn",
      idArguments: [],
      args: { id: { fieldType: { type: "string" }, optional: false } },
      returns: { type: "object", value: {} },
    };
    const exposingSetup = withMaple({
      ...maple,
      maybeSchema: Option.some(() => [{ provider: "observability", resourceTypes: [resourceType("monitor", "monitors", [listedSetup])] }]),
    });
    const { answer: unlistedAnswer, calls: unlistedCalls } = await on(NAMED, owner, { ...MONITORS, action: "setup" });
    expect(unlistedAnswer).toEqual(refusedOn("observability.monitor has no action setup on maple."));
    expect(unlistedCalls).toEqual([]);
    const { answer: listedAnswer, calls: listedCalls } = await on(exposingSetup, owner, { ...MONITORS, action: "setup", args: { id: "prod" } });
    expect(listedAnswer).toEqual(refusedOn("setup runs only through organization deploy setup."));
    expect(listedCalls).toEqual([]);
  });

  test.each([
    {
      name: "that doesn't say its schema",
      maybeSchema: Option.none(),
      reason: "Connector maple does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.",
    },
    {
      name: "whose schema lacks the resource",
      maybeSchema: Option.some(() => [{ provider: "observability", resourceTypes: [resourceType("metric", "metrics")] }]),
      reason: "Connector maple does not provide observability.monitor.",
    },
    {
      name: "whose schema lacks the provider",
      maybeSchema: Option.some(() => [{ provider: "other", resourceTypes: [resourceType("monitor", "monitors")] }]),
      reason: "Connector maple does not provide observability.monitor.",
    },
    ...["connection", "deviceSignIn", "passkeyReference"].map((module) => ({
      name: `whose schema puts the resource in its own ${module} module`,
      maybeSchema: Option.some(() => [{ provider: "observability", resourceTypes: [resourceType("monitor", module)] }]),
      reason: `${module}.list is not a resource function a caller may call`,
    })),
  ])("is nothing of a connector $name", async ({ maybeSchema, reason }) => {
    const { answer, calls } = await on(withMaple({ ...maple, maybeSchema }), owner, MONITORS);
    expect(answer).toEqual(refusedOn(reason));
    expect(calls).toEqual([]);
  });

  test.each([
    { provider: "Observability" },
    { provider: "" },
    { resource: "Monitor" },
    { resource: "monitor/1" },
    { action: "ingest-batch" },
    { action: "_store" },
  ])("is nothing by a name that can't be one: %p", async (wrong) => {
    const { answer, calls } = await on(NAMED, owner, { ...MONITORS, ...wrong });
    expect(answer).toEqual(refusal("Expected valid provider, resource, and action names."));
    expect(calls).toEqual([]);
  });

  test("accepts camelCase resource names such as recordSet and pullRequest", async () => {
    for (const resource of ["recordSet", "pullRequest"]) {
      const { answer } = await on(NAMED, owner, { ...MONITORS, resource });
      expect(answer).not.toEqual(refusal("Expected valid provider, resource, and action names."));
    }
  });

  test("is answered as the connector answered it, and its refusal is one", async () => {
    for (const result of [NULL, "text", { status: "refused" }, { status: "missing" }]) {
      expect((await on(withMaple({ ...maple, answer: result }), buildJob, INGEST)).answer).toEqual({ ...answered(PROD, "default"), result });
    }
    const reason = 'ci-job:42 has no grant of "write" on the metric "prod"';
    expect((await on(withMaple({ ...maple, answer: refusal(reason) }), buildJob, INGEST)).answer).toEqual(refusedOn(reason));
  });
});

describe("the routes a CI job calls", () => {
  const post = async (path: string, identity: typeof buildJob, body: object) => {
    const { app, calls } = await start(NAMED);
    const response = await app.fetch(path, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(identity)}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const said = await response.text();
    return { status: response.status, said, calls };
  };
  const callOn = { connection: PROD.connectionId, module: "metrics", function: "ingestBatch", args: { id: "prod" } };

  test.each([
    { name: "a deploy job", identity: deployJob, mayCall: 200 },
    { name: "a build job", identity: buildJob, mayCall: 403 },
    { name: "a pull request's job", identity: pullRequestJob, mayCall: 403 },
  ])("let $name discover and run an action via /ci/connectors/* shim, and only a deploy call a connection directly", async ({ identity, mayCall }) => {
    const discovered = await post(CI_DISCOVER_PATH, identity, {});
    expect(discovered.status).toBe(200);
    expect(JSON.parse(discovered.said)).toMatchObject({ status: "discovered", canManage: false });
    const ran = await post(CI_ON_PATH, identity, { ...INGEST, connector: "datadog.main" });
    expect(ran.status).toBe(200);
    expect(JSON.parse(ran.said)).toEqual(answered(MAIN, "explicit"));
    expect(ran.calls).toEqual([
      { mount: "observabilityDatadog", name: "metrics.ingestBatch", args: { id: "prod", connection: "dd-1", organization: ORGANIZATION } },
    ]);
    expect((await post("/ci/connectors/call", identity, callOn)).status).toBe(mayCall);
  });

  test.each([
    { path: CI_DISCOVER_PATH, body: {} },
    { path: CI_ON_PATH, body: INGEST },
  ])("refuse a pull_request_target job on $path", async ({ path, body }) => {
    const { status, calls } = await post(path, { ...buildJob, event_name: "pull_request_target" }, body);
    expect(status).toBe(403);
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "a deploy job", identity: deployJob },
    { name: "a build job", identity: buildJob },
  ])("refuse setup over /ci/connectors/on for $name before calling the component, even if schema lists setup", async ({ identity }) => {
    const listedSetup = {
      name: "setup",
      requires: "write",
      authorizeAt: "createdIn",
      idArguments: [],
      args: { id: { fieldType: { type: "string" }, optional: false } },
      returns: { type: "object", value: {} },
    };
    const exposingSetup = withMaple({
      ...maple,
      maybeSchema: Option.some(() => [{ provider: "observability", resourceTypes: [resourceType("monitor", "monitors", [listedSetup])] }]),
    });
    const { app, calls } = await start(exposingSetup);
    const response = await app.fetch(CI_ON_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(identity)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...MONITORS, action: "setup", args: { id: "prod" } }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...refusal("setup runs only through organization deploy setup."),
      connection: { ...PROD, source: "default" },
    });
    expect(calls).toEqual([]);
  });

  test.each([{ workflow: "alerts" }, { action: "" }, { connector: "" }, { provider: 1 }])("refuse a request they don't take: %p", async (wrong) => {
    const { status, calls } = await post(CI_ON_PATH, deployJob, { ...INGEST, ...wrong });
    expect(status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("CI telemetry built-in in-code authorization on observability.metric ingestBatch (id: cicd)", () => {
  const CICD_INGEST = {
    provider: "observability",
    resource: "metric",
    action: "ingestBatch",
    args: { id: "cicd", metrics: [{ name: "cicd.step.duration", unit: "ms", samples: [] }] },
  };
  const UNGRANTED_NAMED: Server = {
    ...SERVER,
    settings: CONNECTOR_DEFAULTS,
    maybeRows: Option.some({ ...NO_ROWS, connectorConnectionAliases: named }),
  };

  const binding = (scopeId: string, connectionId: string) => ({
    organization: ORGANIZATION,
    scopeKind: "repository",
    scopeId,
    provider: "observability",
    connectionId,
    updatedAt: 0,
  });

  test.each([
    { name: "a deploy job", identity: deployJob },
    { name: "a build job", identity: buildJob },
    { name: "a pull request job", identity: pullRequestJob },
  ])("authorizes cicd metric ingest in org code with zero explicit grants or connection:allow for $name on org default", async ({ identity }) => {
    const { answer, calls } = await on(UNGRANTED_NAMED, identity, CICD_INGEST);
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([
      {
        mount: "observabilityMaple",
        name: "metrics.ingestBatch",
        args: { id: "cicd", metrics: CICD_INGEST.args.metrics, connection: "m-1", organization: ORGANIZATION },
      },
    ]);
  });

  test("authorizes cicd metric ingest in org code when a repository binding exists", async () => {
    const server: Server = {
      ...UNGRANTED_NAMED,
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorConnectionAliases: named,
        connectorRepositoryBindings: [binding("42", STAGING.connectionId)],
        connectorProviderDefaults: [chosenDefault("observability", MAIN.connectionId)],
      }),
    };
    const { answer, calls } = await on(server, deployJob, CICD_INGEST);
    expect(answer).toEqual(answered(STAGING, "binding"));
    expect(calls).toEqual([
      {
        mount: "observabilityMaple",
        name: "metrics.ingestBatch",
        args: { id: "cicd", metrics: CICD_INGEST.args.metrics, connection: "m-2", organization: ORGANIZATION },
      },
    ]);
  });

  test("authorizes cicd metric ingest over both session-only connectors:on (POST /ci/session) and deprecated POST /ci/connectors/on", async () => {
    const { app, calls } = await start(UNGRANTED_NAMED);
    const sessionResp = await app.fetch(CI_SESSION_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(buildJob)}`, "Content-Type": "application/json" },
      body: "{}",
    });
    const session = Schema.decodeUnknownSync(CiSessionResponse)(await sessionResp.json());
    const viaSession = await app.action(makeFunctionReference<"action">("connectors:on"), {
      ...CICD_INGEST,
      sessionToken: session.sessionToken,
    });
    expect(viaSession).toEqual(answered(PROD, "default"));

    const viaShim = await app.fetch(CI_ON_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf(deployJob)}`, "Content-Type": "application/json" },
      body: JSON.stringify(CICD_INGEST),
    });
    expect(viaShim.status).toBe(200);
    expect(await viaShim.json()).toEqual(answered(PROD, "default"));
    expect(calls.filter((c) => c.name === "allow")).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  test.each([
    { name: "an owner with no team grant calling cicd ingestBatch", identity: owner, request: CICD_INGEST },
    { name: "a member with no team grant calling cicd ingestBatch", identity: member, request: CICD_INGEST },
    { name: "a deploy job passing an explicit connector override", identity: deployJob, request: { ...CICD_INGEST, connector: "datadog.main" } },
    { name: "a build job passing an explicit connector override", identity: buildJob, request: { ...CICD_INGEST, connector: "maple.prod" } },
    { name: "a deploy job calling ingestBatch for another namespace (workflows)", identity: deployJob, request: { ...CICD_INGEST, args: { id: "workflows" } } },
    { name: "a deploy job calling ingestBatch for wildcard id (*)", identity: deployJob, request: { ...CICD_INGEST, args: { id: "*" } } },
    { name: "a deploy job calling ingestBatch with uppercase CICD", identity: deployJob, request: { ...CICD_INGEST, args: { id: "CICD" } } },
    { name: "a deploy job calling ingestBatch without an id", identity: deployJob, request: { ...CICD_INGEST, args: {} } },
    {
      name: "a deploy job calling observability.metric list with id cicd",
      identity: deployJob,
      request: { provider: "observability", resource: "metric", action: "list", args: { id: "cicd" } },
    },
    {
      name: "a deploy job calling observability.monitor list with id cicd",
      identity: deployJob,
      request: { provider: "observability", resource: "monitor", action: "list", args: { id: "cicd" } },
    },
  ])("refuses without explicit policy grant for $name (never bypasses org authz)", async ({ identity, request }) => {
    const { answer, calls } = await on(UNGRANTED_NAMED, identity, request);
    expect(answer).toMatchObject({ status: "refused" });
    expect(calls).toEqual([]);
  });

  test("refuses strangers and pull_request_target without calling the connector", async () => {
    for (const { maybeIdentity } of STRANGERS) {
      const { as, calls } = await start(UNGRANTED_NAMED);
      expect(await as(maybeIdentity).act("on", CICD_INGEST)).toEqual({ status: "refused", reason: expect.any(String) });
      expect(calls).toEqual([]);
    }
    const { app, calls } = await start(UNGRANTED_NAMED);
    const response = await app.fetch(CI_ON_PATH, {
      method: "POST",
      headers: { Authorization: `Bearer ${await tokenOf({ ...buildJob, event_name: "pull_request_target" })}`, "Content-Type": "application/json" },
      body: JSON.stringify(CICD_INGEST),
    });
    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  test("enforces in-code grants: CI cicd ingestBatch succeeds with zero connector grants while non-cicd and owner reads need declared grants", async () => {
    const recorded: Array<{ readonly fn: string; readonly args: Readonly<Record<string, unknown>> }> = [];
    const encodeNullExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
    const makeApp = (withOwnerReadGrant: boolean) => {
      const teamPolicy = createTeamPolicy(
        ORGANIZATION,
        withOwnerReadGrant
          ? [
              defineTeam({
                ...TEAM_DEFAULTS,
                name: ADMIN_TEAM,
                permissions: [orgPermissions.all, obsGrant("observabilityMaple", "metric", "metrics", "*", ["read"])],
              }),
            ]
          : [],
      );
      const authzPolicy = createOrganizationAuthzPolicy({
        ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
        organization: ORGANIZATION,
        teamPolicy,
      });
      const functions = connectorFunctions({
        ...CONNECTOR_DEFAULTS,
        ...organizationAuthz(authzPolicy),
        organization: ORGANIZATION,
        installed: [GITHUB, MAPLE],
        components: componentsGeneric(),
      });
      const routes = httpRouter();
      installCiHttp(routes, {
        ...CI_HTTP_DEFAULTS,
        organization: ORGANIZATION,
        installed: [GITHUB, MAPLE],
        operations: functions.ci,
        maybePipelineJwks: Option.some(PIPELINE_KEYS),
      });
      const app = convexTest(
        defineSchema({
          ...connectorCliTables,
          ...resourceTables,
          ...teamTables,
          ...sessionSyncTables,
        }),
        {
          "./convex/http.ts": async () => ({ default: routes }),
          "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
          "./convex/teams.ts": async () => teamFunctions({ organization: ORGANIZATION, policy: teamPolicy }),
          "./convex/_generated/api.ts": () => Promise.resolve({}),
          "./convex/connectors.ts": () => Promise.resolve(functions),
        },
      );
      app.registerComponent("github", defineSchema({}), {
        "./github/_generated/api.ts": () => Promise.resolve({}),
        "./github/connection.ts": () =>
          Promise.resolve({
            types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read"] }] }),
            schema: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", resourceTypes: [resourceType("repository", "repositories")] }] }),
            forOrganization: queryGeneric({ args: { organization: v.string() }, handler: () => [] }),
          }),
      });
      app.registerComponent("observabilityMaple", defineSchema({}), {
        "./observabilityMaple/_generated/api.ts": () => Promise.resolve({}),
        "./observabilityMaple/connection.ts": () =>
          Promise.resolve({
            types: queryGeneric({ args: {}, handler: () => [{ provider: "observability", type: "metric", permissions: ["read", "ingest"] }] }),
            schema: queryGeneric({
              args: {},
              handler: () => [
                {
                  provider: "observability",
                  resourceTypes: [
                    {
                      ...resourceType("metric", "metrics", [
                        {
                          name: "ingestBatch",
                          requires: "ingest",
                          authorizeAt: "createdIn",
                          idArguments: [],
                          args: { id: { fieldType: { type: "string" }, optional: false } },
                          returns: { type: "object", value: {} },
                        },
                      ]),
                      permissions: ["read", "ingest"],
                    },
                  ],
                },
              ],
            }),
            forOrganization: queryGeneric({
              args: { organization: v.string() },
              handler: (_ctx, { organization }) =>
                organization === ORGANIZATION
                  ? [{ connection: "m-1", account: { id: "id-m-1", name: "Maple Default" }, ...encodeNullExpiry({ expiresAt: Option.none() }) }]
                  : [],
            }),
          }),
        "./observabilityMaple/metrics.ts": () =>
          Promise.resolve({
            ingestBatch: actionGeneric({
              args: {
                connection: v.string(),
                organization: v.string(),
                id: v.string(),
                metrics: v.optional(v.any()),
              },
              handler: (_ctx, args) => {
                recorded.push({ fn: "metrics.ingestBatch", args });
                return { status: "ingested", id: args.id };
              },
            }),
            list: actionGeneric({
              args: {
                connection: v.string(),
                organization: v.string(),
                namespace: v.optional(v.string()),
              },
              handler: (_ctx, args) => {
                recorded.push({ fn: "metrics.list", args });
                return { status: "listed", metrics: [] };
              },
            }),
          }),
      });
      return app;
    };

    const onRef = makeFunctionReference<"action">("connectors:on");
    const appWithoutOwnerGrant = makeApp(false);
    const ciOn = async (app: ReturnType<typeof makeApp>, job: typeof buildJob, args: object) => {
      const response = await app.fetch(CI_ON_PATH, {
        method: "POST",
        headers: { Authorization: `Bearer ${await tokenOf(job)}` },
        body: JSON.stringify(args),
      });
      return response.json();
    };

    // 1. Verified CI deploy and build jobs ingest cicd metrics directly with zero connector grants.
    expect(await ciOn(appWithoutOwnerGrant, deployJob, CICD_INGEST)).toMatchObject({ status: "answered", result: { status: "ingested", id: "cicd" } });
    expect(await ciOn(appWithoutOwnerGrant, buildJob, CICD_INGEST)).toMatchObject({ status: "answered", result: { status: "ingested", id: "cicd" } });

    // 2. Non-cicd metric ingestBatch and metric list remain refused in org code without declared policy grants.
    expect(await ciOn(appWithoutOwnerGrant, deployJob, { ...CICD_INGEST, args: { id: "prod" } })).toMatchObject({ status: "refused" });
    expect(await ciOn(appWithoutOwnerGrant, deployJob, { provider: "observability", resource: "metric", action: "list" })).toMatchObject({ status: "refused" });

    // 3. Organization owner without a metric read team grant is refused; with team grant declared in code, succeeds with { connection, organization }.
    const ownerTokenWithout = await seedSyncedCallerToken(appWithoutOwnerGrant.run, owner, ORGANIZATION);
    expect(
      await appWithoutOwnerGrant.action(onRef, {
        sessionToken: ownerTokenWithout,
        provider: "observability",
        resource: "metric",
        action: "list",
        args: { namespace: "cicd" },
      }),
    ).toMatchObject({ status: "refused" });

    const appWithOwnerGrant = makeApp(true);
    const ownerTokenWith = await seedSyncedCallerToken(appWithOwnerGrant.run, owner, ORGANIZATION);
    expect(
      await appWithOwnerGrant.action(onRef, {
        sessionToken: ownerTokenWith,
        provider: "observability",
        resource: "metric",
        action: "list",
        args: { namespace: "cicd" },
      }),
    ).toMatchObject({ status: "answered", result: { status: "listed", metrics: [] } });
    expect(Array.last(recorded)).toEqual(
      Option.some({
        fn: "metrics.list",
        args: { connection: "m-1", organization: ORGANIZATION, namespace: "cicd" },
      }),
    );
  });

  test.each([
    { action: "createBound" },
    { action: "getBound" },
    { action: "removeBound" },
    { action: "createMachine" },
    { action: "getMachine" },
    { action: "destroyMachine" },
    { action: "listMachines" },
  ])("refuses launcher-only action $action before calling any connector even for callers with wildcard grants", async ({ action }) => {
    const { owner: person, as, calls, reads } = await start(NAMED);
    const request = { provider: "observability", resource: "metric", action, args: { id: "prod" } };
    const expected = {
      status: "refused",
      reason: `Action ${action} is reserved for the compute launcher and cannot be called through connectors:on.`,
    };
    expect(await person.act("on", request)).toEqual(expected);
    expect(await as(Option.some(deployJob)).act("on", request)).toEqual(expected);
    expect(calls).toEqual([]);
    expect(reads).toEqual([]);
  });
});

describe("what a job's call reads of the accounts of the connector it runs on", () => {
  const TELEMETRY = { provider: "observability", resource: "metric", action: "ingestBatch", args: { id: "prod", metrics: [] } };
  /** An organization that keeps its own repository accounts, with no Datadog and Maple's accounts as given. */
  const keeping = (additionalAccountMounts: ReadonlyArray<string>, ...connections: ReadonlyArray<string>): Server => ({
    ...withMaple({ ...maple, accounts: connections.map((connection) => account(connection)) }),
    installed: [GITHUB, MAPLE],
    maybeAdditionalAccountMounts: Option.some(additionalAccountMounts),
  });
  /** One telemetry batch as a deploy job sends it, and what it asked, read and remembered. */
  const send = async (server: Server) => {
    const { as, app, calls, reads } = await start(server);
    const answer = await as(Option.some(deployJob)).act("on", TELEMETRY);
    const remembered = await app.run(({ db }) => db.query("automationRepositories").withIndex("by_creation_time").take(16));
    return {
      answer,
      asked: calls.map(({ mount, name }) => ({ mount, name })),
      accountReads: reads.filter(({ mount }) => mount === MAPLE.mount).length,
      remembered: remembered.map(({ id, name }) => ({ id, name })),
    };
  };
  const INGEST_CALL = [{ mount: MAPLE.mount, name: "metrics.ingestBatch" }];
  const JOB_REPOSITORY = [{ id: "42", name: "jive-sh/jive" }];

  test.each([
    { name: "its sole account, as the repository's", connections: ["m-1"], answer: answered(PROD, "binding") },
    { name: "the default while it has two", connections: ["m-1", "m-2"], answer: answered(PROD, "default") },
  ])("is the catalog's alone for a connector whose repositories all use one account: $name", async ({ connections, answer }) => {
    expect(await send(keeping([GITHUB.mount], ...connections))).toEqual({
      answer,
      asked: INGEST_CALL,
      accountReads: 1,
      remembered: JOB_REPOSITORY,
    });
  });

  test("is read again where a repository can keep its own account of the connector", async () => {
    expect(await send(keeping([GITHUB.mount, MAPLE.mount], "m-1"))).toEqual({
      answer: answered(PROD, "binding"),
      asked: INGEST_CALL,
      accountReads: 2,
      remembered: JOB_REPOSITORY,
    });
  });
});

describe("connector resolve({ connection, organization, name }) immutable ID resolution", () => {
  const GET_METRIC = { provider: "observability", resource: "metric", action: "get", args: { id: "prod" } };

  test("resolves name to immutableId via connector resolve and passes id: immutableId to the target action", async () => {
    const resolving = withMaple({
      ...maple,
      maybeResolve: Option.some(() => ({ status: "resolved", immutableId: "imm-metric-42" })),
    });
    const { answer, calls } = await on(resolving, owner, GET_METRIC);
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([
      { mount: "observabilityMaple", name: "metrics.resolve", args: { connection: "m-1", organization: ORGANIZATION, name: "prod" } },
      { mount: "observabilityMaple", name: "metrics.get", args: { id: "imm-metric-42", connection: "m-1", organization: ORGANIZATION } },
    ]);
  });

  test("skips connector resolve when a static grant already pins the immutableId", async () => {
    const pinnedGrant = connectorResourceGrant({
      connector: "observabilityMaple",
      provider: "observability",
      resourceType: "metric",
      module: "metrics",
      instance: "prod",
      maybeImmutableId: Option.some("static-imm-99"),
      permissions: ["read"],
    });
    const pinnedPolicy = createOrganizationAuthzPolicy({
      ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
      organization: ORGANIZATION,
      teamPolicy: createTeamPolicy(ORGANIZATION, [defineTeam({ ...TEAM_DEFAULTS, name: ADMIN_TEAM, permissions: [orgPermissions.all, pinnedGrant] })]),
    });
    const server: Server = {
      ...withMaple({
        ...maple,
        maybeResolve: Option.some(() => ({ status: "resolved", immutableId: "should-not-be-called" })),
      }),
      settings: { ...SERVER.settings, ...organizationAuthz(pinnedPolicy) },
    };
    const { answer, calls } = await on(server, owner, GET_METRIC);
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "metrics.get", args: { id: "static-imm-99", connection: "m-1", organization: ORGANIZATION } }]);
  });

  test("fails closed when connector resolve returns not_found without calling the target action", async () => {
    const resolving = withMaple({
      ...maple,
      maybeResolve: Option.some(() => ({ status: "not_found" })),
    });
    const { answer, calls } = await on(resolving, owner, GET_METRIC);
    expect(answer).toEqual({
      ...refusal('metric "prod" was not found.'),
      connection: { ...PROD, source: "default" },
    });
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "metrics.resolve", args: { connection: "m-1", organization: ORGANIZATION, name: "prod" } }]);
  });

  test("fails closed when connector resolve returns refused without calling the target action", async () => {
    const resolving = withMaple({
      ...maple,
      maybeResolve: Option.some(() => ({ status: "refused", reason: "Token cannot inspect metrics." })),
    });
    const { answer, calls } = await on(resolving, owner, GET_METRIC);
    expect(answer).toEqual({
      ...refusal("Token cannot inspect metrics."),
      connection: { ...PROD, source: "default" },
    });
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "metrics.resolve", args: { connection: "m-1", organization: ORGANIZATION, name: "prod" } }]);
  });

  test("falls back cleanly to the caller-supplied name when the connector does not expose resolve", async () => {
    const { answer, calls } = await on(NAMED, owner, GET_METRIC);
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "metrics.get", args: { id: "prod", connection: "m-1", organization: ORGANIZATION } }]);
  });

  test("refuses direct caller invocation of resolve through connectors:on when not declared in operations", async () => {
    const resolving = withMaple({
      ...maple,
      maybeResolve: Option.some(() => ({ status: "resolved", immutableId: "imm-metric-42" })),
    });
    const { answer, calls } = await on(resolving, owner, {
      provider: "observability",
      resource: "metric",
      action: "resolve",
      args: { name: "prod" },
    });
    expect(answer).toEqual({
      ...refusal("observability.metric has no action resolve on maple."),
      connection: { ...PROD, source: "default" },
    });
    expect(calls).toEqual([]);
  });
});
