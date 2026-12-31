import { expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { connectionMoveTables } from "../app/connectors/connection-moves";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";

/** What the organization records of its moved connections, and what it tells the deploy to move, as the deploy calls it. */
const identity = { name: "GitHub", reach: "repositoryOwner" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } };
const REPOSITORY = { provider: "git-host", resourceType: "repository" };
const OLD: InstalledConnector = { ...PLAIN, mount: "gitHostGithub", identity: { ...identity, system: "old-github" } };
const NEW: InstalledConnector = {
  ...PLAIN,
  mount: "github",
  identity: { ...identity, system: "github" },
  movesFrom: [{ mount: "gitHostGithub", covers: [REPOSITORY] }],
};

const start = () => {
  const pins: Array<{ readonly from: string; readonly to: string }> = [];
  const unused = () => Promise.reject(new Error("no move asks for this"));
  const functions = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    organization: "acme",
    installed: [OLD, NEW],
    components: componentsGeneric(),
    maybeRepositoryAccounts: Option.some({
      supportsMultipleAccounts: () => false,
      knownRepositories: unused,
      list: unused,
      findAccount: unused,
      observeJob: unused,
      reconcileSignIn: unused,
      movePins: (_ctx, move) => {
        pins.push(move);
        return Promise.resolve();
      },
    }),
  });
  const app = convexTest(defineSchema(connectionMoveTables), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/connectors.ts": () => Promise.resolve(functions),
  });
  for (const { mount } of [OLD, NEW]) {
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${mount}/connection.ts`]: () =>
        Promise.resolve({
          types: queryGeneric({
            args: {},
            handler: () => [
              { provider: "git-host", type: "repository" },
              { provider: "static-site-host", type: "site" },
            ],
          }),
        }),
    });
  }
  const record = (...moves: ReadonlyArray<object>) => app.mutation(makeFunctionReference<"mutation">("connectors:recordConnectionMove"), { moves });
  const plan = (): Promise<unknown> => app.query(makeFunctionReference<"query">("connectors:connectionMovePlan"), {});
  const recorded = (): Promise<unknown> => app.query(makeFunctionReference<"query">("connectors:connectionMoves"), {});
  return { pins, record, plan, recorded };
};
const moved = { from: "gitHostGithub:1", to: "github:a", status: "moved", lacks: [] };
const step = (...done: ReadonlyArray<object>) => [
  {
    from: { mount: "gitHostGithub", system: "old-github", provides: [REPOSITORY, { provider: "static-site-host", resourceType: "site" }] },
    to: { mount: "github", system: "github" },
    covers: [REPOSITORY],
    done: [...done],
  },
];

test("the plan names each replaced connector, what it provides, and what has moved: neither a refused move nor another connector's", async () => {
  const { plan, record } = start();
  expect(await plan()).toEqual(step());
  await record(
    moved,
    { from: "gitHostGithub:2", to: "github:b", status: "needsSignIn", lacks: [REPOSITORY] },
    { from: "gitHostGithub:3", to: NULL, status: "refused", lacks: [], reason: "No." },
    { from: "gitHostGithub:4", to: "github:d", status: "refused", lacks: [] },
    { from: "gitHostGithubTwo:1", to: "github:e", status: "moved", lacks: [] },
  );
  expect(await plan()).toEqual(step({ from: "gitHostGithub:1", to: "github:a" }, { from: "gitHostGithub:2", to: "github:b" }));
});

test("a move is recorded once, as it last ended", async () => {
  const { record, recorded } = start();
  await record({ from: "gitHostGithub:1", to: NULL, status: "refused", lacks: [], reason: "No." });
  expect(await recorded()).toEqual([{ from: "gitHostGithub:1", to: NULL, status: "refused", lacks: [], reason: "No." }]);
  await record(moved);
  expect(await recorded()).toEqual([moved]);
});

test("a repository's account goes along once with each connection that moved, and again only when it moves elsewhere", async () => {
  const { record, pins } = start();
  await record({ from: "gitHostGithub:1", to: NULL, status: "refused", lacks: [], reason: "No." });
  expect(pins).toEqual([]);
  await record(moved);
  await record(moved);
  expect(pins).toEqual([{ from: "gitHostGithub:1", to: "github:a" }]);
  await record({ ...moved, to: "github:b" });
  expect(pins.slice(1)).toEqual([{ from: "gitHostGithub:1", to: "github:b" }]);
});
