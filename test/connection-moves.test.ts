import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { type DeploymentAccess, moveConnections } from "../src/deploy/connection-moves";

type Call = Parameters<DeploymentAccess["call"]>[0];
const onTheApp = (name: string, args: Call["args"]): Call => ({ maybeComponent: Option.none(), name, args });
/** A connection as an old connector's table lists it: `expiresAt` is null for a credential that doesn't end. */
const connections: ReadonlyArray<unknown> = JSON.parse(`[{
  "_id": "old", "organization": "example", "system": "github", "account": { "id": "1", "name": "example" },
  "reach": ["*"], "expiresAt": null, "refreshable": false
}]`);

test("a recorded import repairs bindings without reading or importing credentials again", async () => {
  const move = { from: "gitHostGithub:old", to: "github:new" };
  const calls: Array<Call> = [];
  const access: DeploymentAccess = {
    *readTable({ table }) {
      if (table === "connections") return connections;
      return [];
    },
    *call(input) {
      calls.push(input);
      if (input.name === "connectors:connectionMovePlan")
        return [
          {
            from: { mount: "gitHostGithub", system: "github", offered: [] },
            to: { mount: "github", system: "github" },
            covers: [],
            done: [move],
          },
        ];
      if (input.name === "workflows:moveBindings") return 1;
      return yield* Effect.fail(new Error(`Unexpected call ${input.name}`));
    },
  };
  expect(await Effect.runPromise(Effect.gen(() => moveConnections({ organization: "example", access })))).toEqual([]);
  expect(calls).toEqual([onTheApp("connectors:connectionMovePlan", {}), onTheApp("workflows:moveBindings", move)]);
});

test("a fresh import goes through the app's internal functions and never calls the replacing connector itself", async () => {
  const calls: Array<Call> = [];
  const access: DeploymentAccess = {
    *readTable({ table }) {
      if (table === "connections") return connections;
      if (table === "grants")
        return [
          {
            connection: "old",
            organization: "example",
            holder: "repository:42",
            resourceType: "repository",
            instance: "example/site",
            permission: "read",
          },
        ];
      return [];
    },
    *call(input) {
      calls.push(input);
      if (input.name === "connectors:connectionMovePlan")
        return [
          {
            from: { mount: "gitHostGithub", system: "github", offered: [{ provider: "git-host", resourceType: "repository" }] },
            to: { mount: "github", system: "github" },
            covers: [{ provider: "git-host", resourceType: "repository" }],
            done: [],
          },
        ];
      if (input.name === "connection:sealedOf") return { sealed: "sealed-value", keyVersion: 1 };
      if (input.name === "connectors:importMovedConnection") return { status: "connected", connection: "new" };
      if (["connectors:allowMovedConnection", "connectors:recordConnectionMove", "workflows:moveBindings"].includes(input.name)) return 1;
      return yield* Effect.fail(new Error(`Unexpected call ${input.name}`));
    },
  };
  const results = await Effect.runPromise(Effect.gen(() => moveConnections({ organization: "example", access })));
  expect(results).toEqual([{ from: "gitHostGithub:old", to: Option.some("github:new"), status: "moved", lacks: [], reason: Option.none() }]);
  expect(calls).toEqual([
    onTheApp("connectors:connectionMovePlan", {}),
    { maybeComponent: Option.some("gitHostGithub"), name: "connection:sealedOf", args: { connection: "old", organization: "example" } },
    onTheApp("connectors:importMovedConnection", {
      mount: "github",
      connection: {
        organization: "example",
        fromSystem: "github",
        sealed: "sealed-value",
        keyVersion: 1,
        expiresAt: Option.getOrNull(Option.none()),
        refreshable: false,
        account: { id: "1", name: "example" },
        reach: ["*"],
        resources: [{ provider: "git-host", resourceType: "repository" }],
      },
    }),
    onTheApp("connectors:allowMovedConnection", {
      mount: "github",
      connection: "new",
      organization: "example",
      holder: "repository:42",
      grants: [{ resourceType: "repository", instance: "example/site", permission: "read" }],
    }),
    onTheApp("connectors:recordConnectionMove", { moves: [{ from: "gitHostGithub:old", to: "github:new", status: "moved", lacks: [] }] }),
    onTheApp("workflows:moveBindings", { from: "gitHostGithub:old", to: "github:new" }),
  ]);
  // What is sent, as JSON: the old row's null expiry goes on as null, and no field is there that the row lacked.
  expect(JSON.stringify(calls)).toContain(`"keyVersion":1,"expiresAt":null,"refreshable":false`);
});

const REPOSITORY = { provider: "git-host", resourceType: "repository" };
const PACKAGE = { provider: "package-registry", resourceType: "package" };
const connection = (id: string, change: object) => ({
  _id: id,
  organization: "example",
  system: "github",
  account: { id: "1", name: "example" },
  reach: ["*"],
  expiresAt: Option.getOrNull(Option.none()),
  refreshable: false,
  ...change,
});
const REPOSITORY_GRANT = { resourceType: "repository", instance: "example/site", permission: "read" };
const grant = (change: object) => ({ connection: "old", holder: "repository:42", ...REPOSITORY_GRANT, ...change });
interface OldConnector {
  readonly mount: string;
  readonly covers: ReadonlyArray<object>;
  readonly connections: ReadonlyArray<object>;
  readonly uses: ReadonlyArray<object>;
  readonly grants: ReadonlyArray<object>;
}
const OLD: OldConnector = { mount: "old", covers: [REPOSITORY], connections: [connection("old", {})], uses: [], grants: [] };
/** The calls a deploy makes to move these connectors' connections into the connector "new", by the function called. */
const callsMoving = async (...old: ReadonlyArray<OldConnector>) => {
  const calls: Array<{ readonly name: string; readonly args: Call["args"] }> = [];
  const access: DeploymentAccess = {
    *readTable({ component, table }) {
      return old
        .filter(({ mount }) => mount === component)
        .flatMap(({ connections, uses, grants }) => (table === "connections" ? connections : table === "grants" ? grants : uses));
    },
    *call({ name, args }) {
      calls.push({ name, args });
      if (name === "connectors:connectionMovePlan") {
        return old.map(({ mount, covers }) => ({
          from: { mount, system: "github", offered: [REPOSITORY] },
          to: { mount: "new", system: "github" },
          covers,
          done: [],
        }));
      }
      if (name === "connection:sealedOf") return { sealed: `sealed-${String(args["connection"])}`, keyVersion: 1 };
      return name === "connectors:importMovedConnection" ? { status: "connected", connection: "moved" } : 1;
    },
  };
  await Effect.runPromise(Effect.gen(() => moveConnections({ organization: "example", access })));
  const argsOf = (name: string) => calls.filter((call) => call.name === name).map(({ args }) => args);
  return {
    imported: argsOf("connectors:importMovedConnection"),
    allowed: argsOf("connectors:allowMovedConnection"),
    recorded: argsOf("connectors:recordConnectionMove"),
  };
};

test("another organization's own connection stays where it is", async () => {
  const { imported } = await callsMoving({ ...OLD, connections: [connection("theirs", { organization: "another" }), connection("old", {})] });
  expect(imported).toMatchObject([{ connection: { organization: "example", sealed: "sealed-old" } }]);
});

test("a shared sign-in moves where the organization uses it, and with that use alone", async () => {
  const shared = { organization: "platform", shared: true };
  const { imported } = await callsMoving({
    ...OLD,
    connections: [connection("used", shared), connection("unused", { ...shared, account: { id: "2", name: "other" } })],
    uses: [
      { connection: "used", organization: "example", reach: ["example"] },
      { connection: "used", organization: "another", reach: ["another"] },
      { connection: "unused", organization: "another", reach: ["another"] },
    ],
  });
  expect(imported).toMatchObject([
    { connection: { organization: "platform", sealed: "sealed-used", uses: [{ organization: "example", reach: ["example"] }] } },
  ]);
});

test("a connection's grants move with it: its own, of this organization, each once", async () => {
  const { allowed } = await callsMoving({
    ...OLD,
    grants: [
      grant({ organization: "example" }),
      grant({}),
      grant({ immutableId: "7" }),
      grant({ organization: "another", instance: "another/site" }),
      grant({ connection: "gone", instance: "gone/site" }),
      grant({ holder: "workflow:review", permission: "write" }),
    ],
  });
  expect(allowed).toEqual([
    {
      mount: "new",
      connection: "moved",
      organization: "example",
      holder: "repository:42",
      grants: [REPOSITORY_GRANT, { ...REPOSITORY_GRANT, immutableId: "7" }],
    },
    { mount: "new", connection: "moved", organization: "example", holder: "workflow:review", grants: [{ ...REPOSITORY_GRANT, permission: "write" }] },
  ]);
});

test("of two connections of one account, the one that covers the other's resources is kept", async () => {
  const { imported, recorded } = await callsMoving(
    { ...OLD, mount: "narrow", connections: [connection("narrow", {})] },
    { ...OLD, mount: "wide", covers: [REPOSITORY, PACKAGE], connections: [connection("wide", {})] },
  );
  expect(imported).toMatchObject([{ connection: { sealed: "sealed-wide", resources: [REPOSITORY, PACKAGE] } }]);
  expect(recorded).toEqual([
    {
      moves: [
        { from: "narrow:narrow", to: "new:moved", status: "moved", lacks: [] },
        { from: "wide:wide", to: "new:moved", status: "moved", lacks: [] },
      ],
    },
  ]);
});
