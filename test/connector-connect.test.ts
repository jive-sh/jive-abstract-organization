import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import type { InstalledConnector } from "../app/connectors/inventory";
import { GITHUB_OWNER_ID, JOBS, member, NULL, ORGANIZATION, otherOwner, owner, STRANGERS } from "./callers";
import {
  account,
  alias,
  chosenDefault,
  CREDENTIAL,
  DATADOG,
  GITHUB,
  JIRA,
  MAPLE,
  NO_ROWS,
  refusal,
  SERVER,
  start,
  STARTED,
  type Connector,
  type Server,
} from "./connector-server";
import { older } from "./github-pipeline";

/** An owner signs the organization in to a connector (`connect`, `pollConnect`), and what is kept of it. */
beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "Jive-sh";
});
afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
});

const MONITOR = { provider: "observability", resourceType: "monitor" };
const METRIC = { provider: "observability", resourceType: "metric" };
const UNAVAILABLE = refusal("This connector sign-in is unavailable.");
const EXPIRED = refusal("This connector sign-in expired. Start it again.");
const AWAITS_REDIRECT = refusal("This connector signs in through a redirect back to Jive, which organization servers don't take yet.");

const { observabilityMaple: maple, observabilityDatadog: datadog } = SERVER.connectors;
/** Maple signs in by a device code, Datadog by a credential. Neither has an account yet. */
const EMPTY: Server = {
  ...SERVER,
  installed: [GITHUB, MAPLE, DATADOG, JIRA],
  connectors: { ...SERVER.connectors, observabilityMaple: { ...maple, accounts: [] }, observabilityDatadog: { ...datadog, accounts: [] } },
};
const withMaple = (observabilityMaple: Connector): Server => ({ ...EMPTY, connectors: { ...EMPTY.connectors, observabilityMaple } });
const withDatadog = (observabilityDatadog: Connector): Server => ({ ...EMPTY, connectors: { ...EMPTY.connectors, observabilityDatadog } });
const withRows = (server: Server, rows: Kept): Server => ({
  ...server,
  maybeRows: Option.some({ ...NO_ROWS, connectorConnectionAliases: rows.aliases, connectorPendingConnects: rows.pending }),
});
interface Kept {
  readonly aliases: ReadonlyArray<object>;
  readonly pending: ReadonlyArray<object>;
}
const installing = (server: Server, connector: InstalledConnector): Server => ({ ...server, installed: [connector] });
const pendingOf = (name: string, more: object = {}) => ({
  organization: ORGANIZATION,
  mount: "observabilityMaple",
  connector: "maple",
  alias: name,
  requestId: "req-1",
  owner: owner.subject,
  expiresAt: STARTED.expiresAt,
  ...more,
});
const stored = ({ mount, identity: { system } }: InstalledConnector, name: string, connection: string) => ({
  organization: ORGANIZATION,
  connector: system,
  mount,
  alias: name,
  connectionId: `${mount}:${connection}`,
});

describe("only an owner of the organization", () => {
  test.each([...STRANGERS, { name: "a member", maybeIdentity: Option.some(member) }, ...JOBS])(
    "connects an account, so not $name",
    async ({ maybeIdentity }) => {
      const { as, calls, rowsOf } = await start(withRows(EMPTY, { aliases: [], pending: [pendingOf("prod")] }));
      const caller = as(maybeIdentity);
      for (const answer of [
        await caller.act("connect", { connector: "maple" }),
        await caller.act("connect", { connector: "datadog", blob: "key" }),
        await caller.act("pollConnect", { connector: "maple", requestId: "req-1" }),
        await caller.act("pollConnect", { connector: "maple", requestId: "unknown" }),
      ])
        expect(answer).toEqual({ status: "refused", reason: expect.any(String) });
      expect(calls).toEqual([]);
      expect(await rowsOf("connectorConnectionAliases")).toEqual([]);
      expect(await rowsOf("connectorPendingConnects")).toEqual([pendingOf("prod")]);
    },
  );
});

describe("connecting with a credential", () => {
  const connect = async (server: Server, args: object = {}) => {
    const running = await start(server);
    return { ...running, answer: await running.owner.act("connect", { connector: "datadog", blob: "key", ...args }) };
  };
  const connected = (name: string) => ({
    status: "connected",
    connector: "datadog",
    mount: "observabilityDatadog",
    id: name,
    ref: `datadog.${name}`,
    connectionId: "observabilityDatadog:new",
    account: { id: "id-new", name: "name-new" },
  });
  const given = { organization: ORGANIZATION, reach: ["*"], blob: "key", requested: [MONITOR, METRIC] };

  test("gives the connector the credential for everything it provides, and names the connection", async () => {
    const { answer, calls, rowsOf } = await connect(EMPTY);
    expect(answer).toEqual(connected("default"));
    expect(calls).toEqual([{ mount: "observabilityDatadog", name: "connect", args: given }]);
    expect(await rowsOf("connectorConnectionAliases")).toEqual([stored(DATADOG, "default", "new")]);
  });

  test("connects directly from inputs for done-only options without requiring --blob, supporting optional inputs and 16 KiB values", async () => {
    const pemValue = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(3200)}\n-----END PRIVATE KEY-----`;
    const guidedServer = withDatadog({
      ...datadog,
      accounts: [],
      maybeOptions: Option.some(() => [
        {
          id: "custom-app",
          label: "Custom App",
          description: "Connect your own app.",
          instructions: "Webhook URL: {{webhookUrl}}",
          inputs: [
            { name: "appId", input: { _tag: "FreeText" }, label: "App ID" },
            { name: "privateKey", input: { _tag: "FreeText" }, secret: true, file: true, multiline: true },
            { name: "webhookSecret", input: { _tag: "FreeText" }, optional: true, secret: true },
          ],
          steps: [{ kind: "done" }],
        },
      ]),
    });
    const running = await start(guidedServer);
    const answer = await running.owner.act("connect", {
      connector: "datadog",
      method: "custom-app",
      inputs: { appId: "12345", privateKey: pemValue },
    });
    expect(answer).toEqual(connected("default"));
    expect(running.calls).toEqual([
      {
        mount: "observabilityDatadog",
        name: "connect",
        args: {
          organization: ORGANIZATION,
          reach: ["*"],
          method: "custom-app",
          blob: JSON.stringify({ appId: "12345", privateKey: pemValue }),
          requested: [MONITOR, METRIC],
        },
      },
    ]);

    const missing = await running.owner.act("connect", {
      connector: "datadog",
      id: "second",
      method: "custom-app",
      inputs: { appId: "12345" },
    });
    expect(missing).toEqual(refusal("Enter the requested connector inputs."));
  });

  test.each([
    { name: "no method for a legacy default", args: { method: "default" }, server: EMPTY, passed: given, as: "default" },
    {
      name: "the sole live credential method when the caller omits it",
      args: {},
      server: withDatadog({
        ...datadog,
        accounts: [],
        maybeOptions: Option.some(() => [{ id: "api-token", label: "API token", description: "Use a token.", inputs: [], steps: [{ kind: "done" }] }]),
      }),
      passed: { ...given, method: "api-token" },
      as: "default",
    },
    {
      name: "the name, resources and reach the owner gave",
      args: { id: "eu", requested: [METRIC], reach: ["eu-1"] },
      server: EMPTY,
      passed: { ...given, requested: [METRIC], reach: ["eu-1"] },
      as: "eu",
    },
    { name: "everything, for no resources and no reach", args: { requested: [], reach: [] }, server: EMPTY, passed: given, as: "default" },
    {
      name: "only what the connector's schema declares, of every type it has",
      args: {},
      server: withDatadog({ ...datadog, accounts: [], maybeSchema: Option.some(() => [{ provider: "observability", resourceTypes: [{ name: "metric" }] }]) }),
      passed: { ...given, requested: [METRIC] },
      as: "default",
    },
  ])("passes on $name", async ({ args, server, passed, as: name }) => {
    const { answer, calls } = await connect(server, args);
    expect(answer).toEqual(connected(name));
    expect(calls).toEqual([{ mount: "observabilityDatadog", name: "connect", args: passed }]);
  });

  test("may act only on what the organization's repository owner holds, for a connector whose names need that limit", async () => {
    const limited = { ...DATADOG, identity: { ...DATADOG.identity, reach: "repositoryOwner" as const } };
    expect((await connect(installing(EMPTY, limited))).calls).toEqual([
      { mount: "observabilityDatadog", name: "connect", args: { ...given, reach: ["jive-sh"] } },
    ]);
  });

  test("works for a connector that declares no sign-in", async () => {
    const silent = { ...DATADOG, identity: { ...DATADOG.identity, signIn: { _tag: "NotOffered" as const } } };
    expect((await connect(installing(EMPTY, silent))).answer).toEqual(connected("default"));
  });

  test.each([
    { answer: refusal("That key is revoked."), said: refusal("That key is revoked.") },
    { answer: { status: "connected" }, said: refusal("The connector refused the sign-in.") },
    { answer: { status: "failed" }, said: refusal("The connector refused the sign-in.") },
  ])("names nothing when the connector answers $answer", async ({ answer, said }) => {
    const { answer: told, rowsOf } = await connect(withDatadog({ ...datadog, accounts: [], signIn: { ...datadog.signIn, connect: answer } }));
    expect(told).toEqual(said);
    expect(await rowsOf("connectorConnectionAliases")).toEqual([]);
  });

  test.each([{ connector: "maple" }, { connector: "jira" }])("is refused by $connector, which signs in another way", async ({ connector }) => {
    const { answer, calls } = await connect(EMPTY, { connector });
    expect(answer).toEqual(refusal("This connector uses interactive sign-in rather than a direct credential blob."));
    expect(calls).toEqual([]);
  });

  test("is refused by a connector that doesn't say what a sign-in may act on", async () => {
    const { answer, calls } = await connect({
      ...EMPTY,
      installed: [older("observabilityDatadog", { system: "datadog", name: "Datadog", signIn: { _tag: "Offered", declaration: CREDENTIAL } })],
    });
    expect(answer).toEqual(refusal("Datadog doesn't say what a sign-in may act on. Update its connector."));
    expect(calls).toEqual([]);
  });
});

describe("starting a sign-in by device code", () => {
  const connect = async (server: Server, args: object = {}) => {
    const running = await start(server);
    return { ...running, answer: await running.owner.act("connect", { connector: "maple", ...args }) };
  };
  const waiting = (name: string, more: object = {}) => ({
    status: "waiting",
    connector: "maple",
    mount: "observabilityMaple",
    id: name,
    ref: `maple.${name}`,
    requestId: "req-1",
    step: { kind: "device-code", verificationUrl: STARTED.verificationUrl, userCode: "ABCD", expiresAt: STARTED.expiresAt, pollAfterMs: 5000, ...more },
  });
  const asked = { owner: owner.subject, organization: ORGANIZATION, requested: [MONITOR, METRIC] };

  test("shows the code, and keeps whose sign-in it is and the name the connection gets", async () => {
    const { answer, calls, rowsOf } = await connect(EMPTY, { id: "prod" });
    expect(answer).toEqual(waiting("prod"));
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "start", args: asked }]);
    expect(await rowsOf("connectorPendingConnects")).toEqual([pendingOf("prod")]);
    expect(await rowsOf("connectorConnectionAliases")).toEqual([]);
  });

  test("shows the address with the code in it, where the system has one", async () => {
    const verificationUrlComplete = "https://auth.example.test/device?code=ABCD";
    expect((await connect(withMaple({ ...maple, accounts: [], signIn: { ...maple.signIn, start: { ...STARTED, verificationUrlComplete } } }))).answer).toEqual(
      waiting("default", { verificationUrlComplete }),
    );
  });

  test("asks only for the resources the owner selected", async () => {
    expect((await connect(EMPTY, { requested: [METRIC] })).calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, requested: [METRIC] } },
    ]);
  });

  test("is refused with nothing to enable, or a selection the connector doesn't support", async () => {
    const nothing = await connect(withMaple({ ...maple, accounts: [], maybeSchema: Option.some(() => []) }));
    expect(nothing.answer).toEqual(refusal("Select at least one resource to enable."));
    const plain = { ...MAPLE, requestedResources: false };
    const selected = await connect(installing(EMPTY, plain), { requested: [METRIC] });
    expect(selected.answer).toEqual(refusal("This connector does not support resource selection."));
    expect([...nothing.calls, ...selected.calls]).toEqual([]);
    const { requested: _all, ...unselected } = asked;
    expect((await connect(installing(EMPTY, plain))).calls).toEqual([{ mount: "observabilityMaple", name: "start", args: unselected }]);
  });

  test("passes on what the connector asks a person first, and nothing else", async () => {
    const regional: InstalledConnector = {
      ...MAPLE,
      identity: {
        ...MAPLE.identity,
        signIn: {
          _tag: "Offered",
          declaration: { inputs: [{ name: "region", input: { _tag: "Choice", options: ["eu", "us"] } }], steps: [{ kind: "device-code" }, { kind: "done" }] },
        },
      },
    };
    const inputs = { region: "eu" };
    expect((await connect(installing(EMPTY, regional), { inputs })).calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, inputs } },
    ]);
    for (const wrong of [{}, { region: "mars" }, { region: "eu", more: "x" }]) {
      const { answer, calls } = await connect(installing(EMPTY, regional), { inputs: wrong });
      expect(answer).toEqual(refusal("Enter the requested connector inputs."));
      expect(calls).toEqual([]);
    }
  });

  test("keeps nothing of one the connector refuses to start", async () => {
    const { answer, rowsOf } = await connect(withMaple({ ...maple, accounts: [], signIn: { ...maple.signIn, start: refusal("Too many sign-ins.") } }));
    expect(answer).toEqual(refusal("Too many sign-ins."));
    expect(await rowsOf("connectorPendingConnects")).toEqual([]);
  });

  test("is refused by a connector that signs in another way, or in none", async () => {
    expect((await connect(EMPTY, { connector: "datadog" })).answer).toEqual(refusal("This connector requires credentials to connect."));
    expect((await connect(EMPTY, { connector: "jira" })).answer).toEqual(AWAITS_REDIRECT);
    expect((await connect(installing(EMPTY, { ...MAPLE, identity: { ...MAPLE.identity, signIn: { _tag: "NotOffered" } } }))).answer).toEqual(UNAVAILABLE);
  });

  test("accepts method: default for legacy Offered connectors without forwarding method, and refuses unknown methods", async () => {
    const withDefault = await connect(EMPTY, { method: "default" });
    expect(withDefault.answer).toEqual(waiting("default"));
    expect(withDefault.calls).toEqual([{ mount: "observabilityMaple", name: "start", args: asked }]);

    const unknownDevice = await connect(EMPTY, { method: "jive-app" });
    expect(unknownDevice.answer).toEqual(refusal('Maple has no connection option "jive-app"; valid options: default.'));
    expect(unknownDevice.calls).toEqual([]);

    const credDefault = await connect(EMPTY, { connector: "datadog", blob: "key", method: "default" });
    expect(credDefault.answer).toMatchObject({ status: "connected", connector: "datadog" });
    const credUnknown = await connect(EMPTY, { connector: "datadog", blob: "key", method: "other" });
    expect(credUnknown.answer).toEqual(refusal('Datadog has no connection option "other"; valid options: default.'));
    expect(credUnknown.calls).toEqual([]);
  });

  test("dispatches multi-option connectors by method, validates option-specific inputs and step kinds, and forwards method", async () => {
    const multiMaple: InstalledConnector = {
      ...MAPLE,
      identity: {
        ...MAPLE.identity,
        signIn: {
          _tag: "Options",
          options: [
            {
              id: "personal-account",
              label: "Personal account",
              description: "Sign in with a personal account.",
              declaration: {
                inputs: [{ name: "region", input: { _tag: "Choice", options: ["us", "eu"] } }],
                steps: [{ kind: "device-code" }, { kind: "done" }],
              },
            },
            {
              id: "jive-app",
              label: "Jive App",
              description: "Sign in with the Jive App.",
              declaration: {
                inputs: [{ name: "installation", input: { _tag: "FreeText" } }],
                steps: [{ kind: "device-code" }, { kind: "done" }],
              },
            },
            {
              id: "oauth-web",
              label: "OAuth Web",
              description: "Browser redirect OAuth.",
              declaration: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] },
            },
            {
              id: "api-token",
              label: "API token",
              description: "Direct credential blob.",
              declaration: { inputs: [], steps: [{ kind: "done" }] },
            },
          ],
        },
      },
    };
    const multiServer = installing(EMPTY, multiMaple);

    const missing = await connect(multiServer);
    expect(missing.answer).toEqual(refusal("Maple requires a connection option (method); valid options: personal-account, jive-app, oauth-web, api-token."));
    expect(missing.calls).toEqual([]);

    const unknown = await connect(multiServer, { method: "bogus" });
    expect(unknown.answer).toEqual(refusal('Maple has no connection option "bogus"; valid options: personal-account, jive-app, oauth-web, api-token.'));
    expect(unknown.calls).toEqual([]);

    const wrongInputs = await connect(multiServer, { method: "jive-app", inputs: { region: "eu" } });
    expect(wrongInputs.answer).toEqual(refusal("Enter the requested connector inputs."));
    expect(wrongInputs.calls).toEqual([]);

    const appStarted = await connect(multiServer, { method: "jive-app", inputs: { installation: "inst-1" } });
    expect(appStarted.answer).toEqual(waiting("default"));
    expect(appStarted.calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, inputs: { installation: "inst-1" }, method: "jive-app" } },
    ]);

    const personalStarted = await connect(multiServer, { method: "personal-account", inputs: { region: "eu" } });
    expect(personalStarted.answer).toEqual(waiting("default"));
    expect(personalStarted.calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, inputs: { region: "eu" }, method: "personal-account" } },
    ]);

    const redirectOption = await connect(multiServer, { method: "oauth-web" });
    expect(redirectOption.answer).toEqual(AWAITS_REDIRECT);
    expect(redirectOption.calls).toEqual([]);

    const credWithoutBlob = await connect(multiServer, { method: "api-token" });
    expect(credWithoutBlob.answer).toEqual(refusal("This connector requires credentials to connect."));
    expect(credWithoutBlob.calls).toEqual([]);

    const credWithBlob = await connect(multiServer, { method: "api-token", blob: "secret-token" });
    expect(credWithBlob.answer).toMatchObject({ status: "connected", connector: "maple" });
    expect(credWithBlob.calls).toEqual([
      {
        mount: "observabilityMaple",
        name: "connect",
        args: { organization: ORGANIZATION, reach: ["*"], blob: "secret-token", method: "api-token", requested: [MONITOR, METRIC] },
      },
    ]);

    const interactiveWithBlob = await connect(multiServer, { method: "jive-app", blob: "secret-token" });
    expect(interactiveWithBlob.answer).toEqual(refusal("This connector uses interactive sign-in rather than a direct credential blob."));
    expect(interactiveWithBlob.calls).toEqual([]);
  });

  test("forwards the sole option id for single-option Options connectors and honors live connection.options", async () => {
    const singleOption: InstalledConnector = {
      ...MAPLE,
      identity: {
        ...MAPLE.identity,
        signIn: {
          _tag: "Options",
          options: [
            {
              id: "jive-app",
              label: "Jive App",
              description: "Connect with Jive App.",
              declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
            },
          ],
        },
      },
    };
    expect((await connect(installing(EMPTY, singleOption))).calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, method: "jive-app" } },
    ]);
    expect((await connect(installing(EMPTY, singleOption), { method: "jive-app" })).calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, method: "jive-app" } },
    ]);
    expect((await connect(installing(EMPTY, singleOption), { method: "wrong" })).answer).toEqual(
      refusal('Maple has no connection option "wrong"; valid options: jive-app.'),
    );

    const liveOptions = [
      { id: "first", label: "First", description: "First live option", inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
      { id: "second", label: "Second", description: "Second live option", inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
    ];
    const liveServer = withMaple({ ...maple, accounts: [], maybeOptions: Option.some(() => liveOptions) });
    expect((await connect(liveServer)).answer).toEqual(refusal("Maple requires a connection option (method); valid options: first, second."));
    expect((await connect(liveServer, { method: "second" })).calls).toEqual([
      { mount: "observabilityMaple", name: "start", args: { ...asked, method: "second" } },
    ]);
  });
});

describe("a connection's name", () => {
  const taken = (server: Server, ...aliases: ReadonlyArray<object>) => withRows(server, { aliases, pending: [] });
  const one = withDatadog({ ...datadog, accounts: [account("dd-1")] });
  const connect = async (server: Server, args: object) => {
    const running = await start(server);
    return { ...running, answer: await running.owner.act("connect", { connector: "datadog", blob: "key", ...args }) };
  };

  test("is never given twice while its connection is attached", async () => {
    const named = await connect(taken(one, alias(DATADOG, "eu", "dd-1")), { id: "eu" });
    expect(named.answer).toEqual(refusal("Connection datadog.eu is already connected. Disconnect it first or choose a different id."));
    const unnamed = await connect(taken(one, alias(DATADOG, "default", "dd-1")), {});
    expect(unnamed.answer).toEqual(refusal("Connection datadog.default already exists; pass an explicit id to connect another account."));
    expect([...named.calls, ...unnamed.calls]).toEqual([]);
  });

  test("is free again once its connection has ended, for another connector, and for another organization", async () => {
    const ended = await connect(taken(one, alias(DATADOG, "eu", "dd-9")), { id: "eu" });
    expect(ended.answer).toMatchObject({ status: "connected", ref: "datadog.eu" });
    expect(await ended.rowsOf("connectorConnectionAliases")).toEqual([stored(DATADOG, "eu", "new")]);
    const foreign = { ...alias(DATADOG, "eu", "dd-1"), organization: "other-org" };
    const { createdAt: _when, ...kept } = foreign;
    const another = await connect(taken(one, foreign, alias(MAPLE, "eu", "m-1")), { id: "eu" });
    expect(another.answer).toMatchObject({ status: "connected", ref: "datadog.eu" });
    expect(await another.rowsOf("connectorConnectionAliases")).toEqual([kept, stored(MAPLE, "eu", "m-1"), stored(DATADOG, "eu", "new")]);
  });

  test("replaces the one the same connection had", async () => {
    const { rowsOf } = await connect(taken(one, alias(DATADOG, "old", "new"), alias(DATADOG, "eu", "dd-9")), { id: "eu" });
    expect(await rowsOf("connectorConnectionAliases")).toEqual([stored(DATADOG, "eu", "new")]);
  });

  test("is forgotten with its connection, as is that connection's place as a default", async () => {
    const server: Server = {
      ...SERVER,
      maybeRows: Option.some({
        ...NO_ROWS,
        connectorConnectionAliases: [alias(MAPLE, "prod", "m-1"), alias(MAPLE, "staging", "m-2")],
        connectorProviderDefaults: [
          chosenDefault("observability", "observabilityMaple:m-1"),
          chosenDefault("alerting", "observabilityMaple:m-2"),
          { ...chosenDefault("observability", "observabilityMaple:m-1"), organization: "other-org" },
        ],
      }),
    };
    const { owner: person, rowsOf } = await start(server);
    expect(await person.act("disconnect", { connection: "maple.prod" })).toEqual({
      status: "disconnected",
      connectionId: "observabilityMaple:m-1",
      ref: "maple.prod",
    });
    expect(await rowsOf("connectorConnectionAliases")).toEqual([stored(MAPLE, "staging", "m-2")]);
    expect(await rowsOf("connectorProviderDefaults")).toEqual([
      { organization: ORGANIZATION, provider: "alerting", connectionId: "observabilityMaple:m-2" },
      { organization: "other-org", provider: "observability", connectionId: "observabilityMaple:m-1" },
    ]);
  });
});

describe("another account of a connector that has one", () => {
  const activating = (activate: () => unknown, accounts: ReadonlyArray<object>) =>
    withMaple({ ...maple, accounts, signIn: { ...maple.signIn, maybeActivate: Option.some(activate) } });
  const names = async (server: Server) => {
    const { owner: person, calls } = await start(server);
    expect(await person.act("connect", { connector: "maple", id: "second" })).toMatchObject({ status: "waiting" });
    return calls.map(({ name }) => name);
  };

  test("is announced to the connector before the sign-in, and a first account isn't", async () => {
    expect(await names(activating(() => NULL, [account("m-1")]))).toEqual(["activateAdditionalAccounts", "start"]);
    expect(await names(activating(() => NULL, []))).toEqual(["start"]);
    expect(await names(withMaple(maple))).toEqual(["start"]);
    expect(
      await names(
        activating(() => {
          throw new Error("already");
        }, [account("m-1")]),
      ),
    ).toEqual(["activateAdditionalAccounts", "start"]);
  });
});

describe("polling a sign-in by device code", () => {
  const poll = async (
    answer: object,
    more: { readonly pending: ReadonlyArray<object>; readonly args: object; readonly present: object } = {
      pending: [pendingOf("prod")],
      args: {},
      present: STARTED,
    },
  ) => {
    const server = withMaple({ ...maple, accounts: [], signIn: { ...maple.signIn, poll: answer, present: more.present } });
    const running = await start(withRows(server, { aliases: [], pending: more.pending }));
    return { ...running, answer: await running.owner.act("pollConnect", { connector: "maple", requestId: "req-1", ...more.args }) };
  };
  const polled = {
    mount: "observabilityMaple",
    name: "poll",
    args: { owner: owner.subject, requestId: "req-1", organization: ORGANIZATION, uses: [{ organization: ORGANIZATION, reach: ["*"] }] },
  };
  const approved = { status: "connected", account: "approved", connectionId: "new" };
  const connected = (name: string) => ({
    status: "connected",
    connector: "maple",
    mount: "observabilityMaple",
    id: name,
    ref: `maple.${name}`,
    connectionId: "observabilityMaple:new",
    account: { id: "id-new", name: "name-new" },
  });

  test("names the connection as the owner asked when they started, whatever the poll says", async () => {
    const { answer, calls, rowsOf } = await poll(approved, { pending: [pendingOf("prod")], args: { id: "other" }, present: STARTED });
    expect(answer).toEqual(connected("prod"));
    expect(calls).toEqual([polled]);
    expect(await rowsOf("connectorConnectionAliases")).toEqual([stored(MAPLE, "prod", "new")]);
    expect(await rowsOf("connectorPendingConnects")).toEqual([]);
  });

  test.each([
    { args: { id: "eu" }, name: "eu" },
    { args: {}, name: "default" },
  ])("names it $name when nothing is kept of its start", async ({ args, name }) => {
    expect((await poll(approved, { pending: [], args, present: STARTED })).answer).toEqual(connected(name));
  });

  test("refuses a name that can't be one before it asks the connector", async () => {
    const { answer, calls } = await poll(approved, { pending: [], args: { id: "bad.id" }, present: STARTED });
    expect(answer).toEqual(refusal("Connection id must start with a letter or digit and use only letters, digits, hyphens, and underscores."));
    expect(calls).toEqual([]);
  });

  test("refuses another owner's sign-in, which goes on", async () => {
    const server = withRows(withMaple({ ...maple, accounts: [] }), { aliases: [], pending: [pendingOf("prod")] });
    const { as, calls, rowsOf } = await start(server);
    expect(await as(Option.some(otherOwner)).act("pollConnect", { connector: "maple", requestId: "req-1" })).toEqual(
      refusal("This connect request belongs to another owner."),
    );
    expect(calls).toEqual([]);
    expect(await rowsOf("connectorPendingConnects")).toEqual([pendingOf("prod")]);
  });

  test("knows the account by the name it was approved with, where the connector doesn't list it yet", async () => {
    expect((await poll({ ...approved, connectionId: "unlisted" })).answer).toMatchObject({
      status: "connected",
      connectionId: "observabilityMaple:unlisted",
      account: { id: "approved", name: "approved" },
    });
  });

  test("shows the code again while the person hasn't approved it, for when the connector says to ask next", async () => {
    const { answer, calls, rowsOf } = await poll({ status: "pending", pollAfterMs: 9000 });
    expect(answer).toEqual({
      status: "waiting",
      connector: "maple",
      mount: "observabilityMaple",
      id: "prod",
      ref: "maple.prod",
      requestId: "req-1",
      step: { kind: "device-code", verificationUrl: STARTED.verificationUrl, userCode: "ABCD", expiresAt: STARTED.expiresAt, pollAfterMs: 9000 },
    });
    expect(calls).toEqual([
      polled,
      { mount: "observabilityMaple", name: "present", args: { owner: owner.subject, organization: ORGANIZATION, requestId: "req-1" } },
    ]);
    expect(await rowsOf("connectorPendingConnects")).toEqual([pendingOf("prod")]);
  });

  test.each([
    { name: "shows another sign-in's code", answer: { status: "pending", pollAfterMs: 1 }, present: { ...STARTED, requestId: "req-2" }, said: EXPIRED },
    { name: "has no code to show", answer: { status: "pending", pollAfterMs: 1 }, present: refusal("None."), said: EXPIRED },
    { name: "says it expired", answer: { status: "expired" }, present: STARTED, said: EXPIRED },
    { name: "says it was denied", answer: { status: "denied", reason: "You declined." }, present: STARTED, said: refusal("You declined.") },
    { name: "refuses it", answer: refusal("Another sign-in is in progress."), present: STARTED, said: refusal("Another sign-in is in progress.") },
  ])("ends one, and keeps nothing of it, when the connector $name", async ({ answer, present, said }) => {
    const other = pendingOf("eu", { requestId: "req-2" });
    const ended = await poll(answer, { pending: [pendingOf("prod"), other, pendingOf("prod", { organization: "other-org" })], args: {}, present });
    expect(ended.answer).toEqual(said);
    expect(await ended.rowsOf("connectorPendingConnects")).toEqual([other, pendingOf("prod", { organization: "other-org" })]);
    expect(await ended.rowsOf("connectorConnectionAliases")).toEqual([]);
  });

  test("names nothing for a connector that doesn't say which connection it made", async () => {
    const { answer, rowsOf } = await poll({ status: "connected", account: "approved" });
    expect(answer).toEqual(UNAVAILABLE);
    expect(await rowsOf("connectorConnectionAliases")).toEqual([]);
  });

  test("is refused by a connector that signs in another way, and one that isn't installed", async () => {
    const { owner: person, calls } = await start(EMPTY);
    const pollOf = (connector: string) => person.act("pollConnect", { connector, requestId: "req-1" });
    expect(await pollOf("datadog")).toEqual(UNAVAILABLE);
    expect(await pollOf("jira")).toEqual(AWAITS_REDIRECT);
    expect(await pollOf("sentry")).toEqual(UNAVAILABLE);
    expect(calls).toEqual([]);
  });

  test("polls multi-option connectors with at least one device-code option, and refuses redirect-only multi-option connectors", async () => {
    const multiDevice: InstalledConnector = {
      ...MAPLE,
      identity: {
        ...MAPLE.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "personal", label: "Personal", description: "Personal", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
            { id: "oauth", label: "OAuth", description: "OAuth", declaration: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] } },
          ],
        },
      },
    };
    const running = await start(
      withRows(installing(withMaple({ ...maple, accounts: [], signIn: { ...maple.signIn, poll: approved } }), multiDevice), {
        aliases: [],
        pending: [pendingOf("prod")],
      }),
    );
    expect(await running.owner.act("pollConnect", { connector: "maple", requestId: "req-1" })).toEqual(connected("prod"));
    expect(running.calls).toEqual([polled]);

    const redirectOnly: InstalledConnector = {
      ...MAPLE,
      identity: {
        ...MAPLE.identity,
        signIn: {
          _tag: "Options",
          options: [
            { id: "oauth-a", label: "OAuth A", description: "A", declaration: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] } },
            { id: "oauth-b", label: "OAuth B", description: "B", declaration: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] } },
          ],
        },
      },
    };
    const redirectServer = await start(installing(EMPTY, redirectOnly));
    expect(await redirectServer.owner.act("pollConnect", { connector: "maple", requestId: "req-1" })).toEqual(AWAITS_REDIRECT);
    expect(redirectServer.calls).toEqual([]);
  });
});

test("a server without the tables that keep it goes by the name the poll gives", async () => {
  const { owner: person } = await start({
    ...withMaple({ ...maple, accounts: [], signIn: { ...maple.signIn, poll: { status: "pending", pollAfterMs: 1 } } }),
    maybeRows: Option.none(),
  });
  expect(await person.act("pollConnect", { connector: "maple", requestId: "req-1", id: "eu" })).toMatchObject({ status: "waiting", ref: "maple.eu" });
});

test("reconciles the connector before and after sign-in", async () => {
  const told: Array<unknown> = [];
  const unused = () => Promise.reject(new Error("connect asks for no such thing"));
  const settings: Server["settings"] = {
    ...SERVER.settings,
    maybeRepositoryAccounts: Option.some({
      supportsMultipleAccounts: () => false,
      knownRepositories: unused,
      list: unused,
      observeJob: unused,
      findAccount: unused,
      movePins: unused,
      reconcileSignIn: (_ctx, mount, starting) => {
        told.push({ mount, starting });
        return Promise.resolve(NULL);
      },
    }),
  };
  const { owner: person, calls } = await start({
    ...withMaple({ ...maple, accounts: [account("m-1")], signIn: { ...maple.signIn, maybeActivate: Option.some(() => NULL) } }),
    settings,
  });
  const starting = { mount: "observabilityMaple", starting: true };
  await person.act("connect", { connector: "maple", id: "eu" });
  expect(told).toEqual([starting, starting]);
  await person.act("pollConnect", { connector: "maple", requestId: "req-1" });
  expect(told.slice(2)).toEqual([{ ...starting, starting: false }]);
  await person.act("connect", { connector: "datadog", blob: "key" });
  expect(told.slice(3)).toEqual([{ mount: "observabilityDatadog", starting: false }]);
  expect(calls.map(({ name }) => name)).toEqual(["start", "poll", "connect"]);
});

test("what is kept of a sign-in is read and written by the server's own actions alone", async () => {
  const { functions } = await start(SERVER);
  for (const stored of [
    functions._recordConnectionAlias,
    functions._deleteConnectionAlias,
    functions._recordPendingConnect,
    functions._readPendingConnect,
    functions._clearPendingConnect,
  ]) {
    expect(stored).toHaveProperty("isInternal", true);
    expect(stored).not.toHaveProperty("isPublic", true);
  }
});
