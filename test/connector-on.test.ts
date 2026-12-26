import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import { CI_DISCOVER_PATH, CI_ON_PATH } from "../app/connectors/cli-tables";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { buildJob, deployJob, GITHUB_OWNER_ID, member, NULL, ORGANIZATION, owner, pullRequestJob, STRANGERS } from "./callers";
import {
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
  type Connector,
  type Server,
} from "./connector-server";

/** What runs when somebody asks for an action on a provider's resource (`on`): on whose connection, and as whom. */
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
});

const named = [alias(MAPLE, "prod", "m-1"), alias(MAPLE, "staging", "m-2"), alias(DATADOG, "main", "dd-1")];
const withRows = (rows: typeof NO_ROWS): Server => ({ ...SERVER, maybeRows: Option.some({ ...rows, connectorConnectionAliases: named }) });
const NAMED = withRows(NO_ROWS);
const withMaple = (observabilityMaple: Connector): Server => ({ ...NAMED, connectors: { ...SERVER.connectors, observabilityMaple } });
const maple = SERVER.connectors.observabilityMaple;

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
    { name: "an owner", identity: owner, holder: "account:account-owner" },
    { name: "a member", identity: member, holder: "account:account-member" },
    { name: "a deploy job", identity: deployJob, holder: "repository:42" },
    { name: "a build job", identity: buildJob, holder: "ci-job:42" },
    { name: "a pull request's job", identity: pullRequestJob, holder: "ci-job:42" },
  ])("is $name, as the holder the connector's grants name", async ({ identity, holder }) => {
    const { answer, calls } = await on(NAMED, identity, INGEST);
    expect(answer).toEqual(answered(PROD, "default"));
    expect(calls).toEqual([
      { mount: "observabilityMaple", name: "metrics.ingestBatch", args: { id: "prod", connection: "m-1", caller: { holder, organization: ORGANIZATION } } },
    ]);
  });

  test.each([...STRANGERS])("is never $name", async ({ maybeIdentity }) => {
    const { as, calls } = await start(NAMED);
    expect(await as(maybeIdentity).act("on", INGEST)).toEqual({ status: "refused", reason: expect.any(String) });
    expect(calls).toEqual([]);
  });

  test.each([{ given: { caller: { holder: "repository:1" } } }, { given: { connection: "m-2" } }, { given: [] }, { given: "all" }])(
    "is never named by the call's own arguments: $given",
    async ({ given }) => {
      const { answer, calls } = await on(NAMED, owner, { ...MONITORS, args: given });
      expect(answer).toEqual({
        ...refusal("a call's arguments are an object, and never name the connection or the caller: this server does"),
        connection: { ...PROD, source: "default" },
      });
      expect(calls).toEqual([]);
    },
  );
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
    expect((await on(bound(), member, MONITORS)).answer).toEqual(answered(MAIN, "default"));
    expect((await on(NAMED, member, MONITORS)).answer).toEqual(answered(PROD, "default"));
    const onlyMetrics = {
      ...bound(),
      connectors: {
        ...SERVER.connectors,
        observabilityDatadog: { ...SERVER.connectors.observabilityDatadog, types: [{ provider: "observability", type: "metric" }] },
      },
    };
    expect((await on(onlyMetrics, member, MONITORS)).answer).toEqual(answered(PROD, "default"));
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
    const inWorkflow = async (server: Server, workflow = "alerts") => (await on(server, member, { ...MONITORS, workflow })).answer;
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
        expect((await on(NAMED, identity, { ...MONITORS, workflow: "alerts" })).answer).toEqual(refusal("CI jobs may not specify a workflow scope."));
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
          ...SERVER.settings,
          maybeRepositoryAccounts: Option.some({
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
  test.each([{ action: "create" }, { action: "get" }, { action: "list" }, { action: "update" }, { action: "remove" }])(
    "is $action, which every resource type has",
    async ({ action }) => {
      const { answer, calls } = await on(NAMED, owner, { ...MONITORS, action });
      expect(answer).toEqual(answered(PROD, "default"));
      expect(calls).toEqual([
        {
          mount: "observabilityMaple",
          name: `monitors.${action}`,
          args: { connection: "m-1", caller: { holder: "account:account-owner", organization: ORGANIZATION } },
        },
      ]);
    },
  );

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
  const callOn = { connection: PROD.connectionId, module: "metrics", function: "ingestBatch", args: {} };

  test.each([
    { name: "a deploy job", identity: deployJob, holder: "repository:42", mayCall: 200 },
    { name: "a build job", identity: buildJob, holder: "ci-job:42", mayCall: 403 },
    { name: "a pull request's job", identity: pullRequestJob, holder: "ci-job:42", mayCall: 403 },
  ])("let $name discover and run an action as $holder, and only a deploy call a connection directly", async ({ identity, holder, mayCall }) => {
    const discovered = await post(CI_DISCOVER_PATH, identity, {});
    expect(discovered.status).toBe(200);
    expect(JSON.parse(discovered.said)).toMatchObject({ status: "discovered", canManage: false });
    const ran = await post(CI_ON_PATH, identity, { ...INGEST, connector: "datadog.main" });
    expect(ran.status).toBe(200);
    expect(JSON.parse(ran.said)).toEqual(answered(MAIN, "explicit"));
    expect(ran.calls).toEqual([
      { mount: "observabilityDatadog", name: "metrics.ingestBatch", args: { id: "prod", connection: "dd-1", caller: { holder, organization: ORGANIZATION } } },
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
