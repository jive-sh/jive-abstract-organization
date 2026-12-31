import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Predicate, Struct } from "effect";
import { repositoryAccountFunctions, repositoryAccountTables } from "../app/connectors/repository-accounts";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../src/shared/source-repository";
import { deployJob, GITHUB_OWNER_ID, JOBS, member, NULL, ORGANIZATION, owner, STRANGERS } from "./callers";
import { GITHUB, MAPLE } from "./connector-server";
import { isTestSyncedCaller, seedSyncedCallerToken } from "./synced-session-fixture";

/** Which account of a connector each repository uses, over the organization's own tables, with connectors that list the accounts a test connects. */
beforeEach(() => {
  process.env[SOURCE_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
});
afterEach(() => {
  for (const name of [SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE]) delete process.env[name];
});
/** Has the deploy name the organization's own repository. */
const OWN = { id: "7", name: "jive-sh/organization" };
const nameSource = () => {
  process.env[SOURCE_REPOSITORY_VARIABLE] = OWN.name;
  process.env[SOURCE_REPOSITORY_ID_VARIABLE] = OWN.id;
};

const ALPHA = { id: "1000", name: "jive-sh/alpha" };
const BETA = { id: "2000", name: "jive-sh/beta" };
const { mount } = GITHUB;
const maple = MAPLE.mount;
const pin = (repository: { readonly id: string }, connection: string, on = mount) => ({ mount: on, repositoryId: repository.id, connection });
interface Rows {
  readonly automationRepositories: ReadonlyArray<typeof ALPHA>;
  readonly repositoryConnectorAccounts: ReadonlyArray<ReturnType<typeof pin>>;
}
const NO_ROWS: Rows = { automationRepositories: [], repositoryConnectorAccounts: [] };
const KNOWN: Rows = { ...NO_ROWS, automationRepositories: [ALPHA, BETA] };

const start = async (connected: Readonly<Record<string, ReadonlyArray<string>>>, rows: Rows = NO_ROWS) => {
  const accounts = new Map(Object.entries(connected));
  const activated: Array<unknown> = [];
  const functions = repositoryAccountFunctions({
    organization: ORGANIZATION,
    installed: [GITHUB, MAPLE],
    components: componentsGeneric(),
    module: "repositoryAccounts",
    additionalAccountMounts: [mount],
  });
  const app = convexTest(
    defineSchema({
      ...repositoryAccountTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/repositoryAccounts.ts": () => Promise.resolve(functions),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization: ORGANIZATION,
            policy: createTeamPolicy(ORGANIZATION, []),
            connectors: [],
            components: {},
          }),
        ),
      // What the organization's other functions ask of it.
      "./convex/others.ts": () =>
        Promise.resolve({
          list: queryGeneric((ctx, args: { readonly mount: string }) => functions.list(ctx, args.mount)),
          movePins: mutationGeneric((ctx, move: { readonly from: string; readonly to: string }) => functions.movePins(ctx, move)),
          findAccount: actionGeneric(
            async (
              ctx,
              args: {
                readonly mount: string;
                readonly repository: typeof ALPHA;
              },
            ) => Option.getOrElse(await functions.findAccount(ctx, args.mount, args.repository), () => "none"),
          ),
          observeJob: actionGeneric((ctx, { job }: { readonly job: Parameters<typeof functions.observeJob>[1] }) => functions.observeJob(ctx, job)),
          reconcileSignIn: actionGeneric((ctx, args: { readonly mount: string; readonly activate: boolean }) =>
            functions.reconcileSignIn(ctx, args.mount, args.activate),
          ),
        }),
    },
  );
  // One more connector than the organization installs: its component is there, as a connector's is until the deploy that takes it out.
  for (const one of [mount, maple, "leaving"]) {
    app.registerComponent(one, defineSchema({}), {
      [`./${one}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${one}/connection.ts`]: () =>
        Promise.resolve({
          forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
            organization === ORGANIZATION
              ? Option.getOrElse(Option.fromUndefinedOr(accounts.get(one)), () => []).map((connection) => ({ connection, account: { id: connection } }))
              : [],
          ),
          activateAdditionalAccounts: mutationGeneric((_ctx, { organization }: { readonly organization: string }) => {
            activated.push({ mount: one, organization });
          }),
        }),
    });
  }
  await app.run(async ({ db }) => {
    for (const row of rows.automationRepositories) await db.insert("automationRepositories", row);
    for (const row of rows.repositoryConnectorAccounts) await db.insert("repositoryConnectorAccounts", row);
  });
  const act = (name: string, args: object): Promise<unknown> => app.action(makeFunctionReference<"action">(`others:${name}`), { ...args });
  const change = (name: string, args: object): Promise<unknown> => app.mutation(makeFunctionReference<"mutation">(`repositoryAccounts:${name}`), { ...args });
  return {
    functions,
    activated,
    change,
    connect: (on: string, ...connections: ReadonlyArray<string>) => {
      accounts.set(on, connections);
    },
    ensure: (repository: typeof ALPHA, on = mount) => change("ensure", { ...repository, mount: on }),
    reassign: async (maybeIdentity: Option.Option<object>, args: object): Promise<unknown> => {
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        return app.mutation(makeFunctionReference<"mutation">("repositoryAccounts:reassign"), { ...args, sessionToken });
      }
      return Option.match(maybeIdentity, {
        onNone: () => app,
        onSome: (identity) => app.withIdentity(identity),
      }).mutation(makeFunctionReference<"mutation">("repositoryAccounts:reassign"), { ...args, sessionToken: "invalid" });
    },
    list: (on = mount): Promise<unknown> => app.query(makeFunctionReference<"query">("others:list"), { mount: on }),
    movePins: (from: string, to: string): Promise<unknown> => app.mutation(makeFunctionReference<"mutation">("others:movePins"), { from, to }),
    act,
    repositories: async () =>
      (await app.run(({ db }) => db.query("automationRepositories").withIndex("by_creation_time").take(256))).map(({ id, name }) => ({ id, name })),
    pins: async () =>
      (await app.run(({ db }) => db.query("repositoryConnectorAccounts").withIndex("by_creation_time").take(256))).map((row) =>
        Struct.pick(row, ["mount", "repositoryId", "connection"]),
      ),
  };
};

describe("the account a repository uses", () => {
  test("uses the sole account without saving a choice when another connects", async () => {
    const { ensure, connect, pins, repositories } = await start({ [mount]: ["first"] });
    expect(await ensure(ALPHA)).toBe("first");
    connect(mount, "second", "first");
    expect(await ensure(ALPHA)).toEqual(NULL);
    expect(await pins()).toEqual([]);
    expect(await repositories()).toEqual([ALPHA]);
  });

  test("is none while there are several and nobody has chosen, and while there is none", async () => {
    const { ensure, connect, pins, repositories } = await start({ [mount]: ["first", "second"] });
    expect(await ensure(ALPHA)).toEqual(NULL);
    connect(mount);
    expect(await ensure(ALPHA)).toEqual(NULL);
    expect(await pins()).toEqual([]);
    expect(await repositories()).toEqual([ALPHA]);
  });

  test("is never replaced by the only one left once it is disconnected", async () => {
    const { ensure, change, list, pins } = await start({ [mount]: ["second"] }, { ...KNOWN, repositoryConnectorAccounts: [pin(ALPHA, "first")] });
    expect(await ensure(ALPHA)).toEqual(NULL);
    await change("observe", ALPHA);
    await change("reconcile", { mount, activate: true });
    expect(await pins()).toEqual([pin(ALPHA, "first")]);
    expect(await list()).toEqual([
      { ...ALPHA, connectionId: `${mount}:first` },
      { ...BETA, connectionId: NULL },
    ]);
  });

  test("uses each connector's sole account without pinning either", async () => {
    const { ensure, list, pins } = await start({ [mount]: ["first"], [maple]: ["m-1"] });
    expect([await ensure(ALPHA), await ensure(ALPHA, maple)]).toEqual(["first", "m-1"]);
    expect(await pins()).toEqual([]);
    expect(await list()).toEqual([{ ...ALPHA, connectionId: NULL }]);
    expect(await list(maple)).toEqual([]);
  });

  test("keeps legacy pins on single-account connectors out of the picker and ignores disconnected ones", async () => {
    const rows = { ...KNOWN, repositoryConnectorAccounts: [pin(ALPHA, "m-1", maple)] };
    const { ensure, list, pins } = await start({ [maple]: ["m-2"] }, rows);
    expect(await list(maple)).toEqual([]);
    expect(await ensure(ALPHA, maple)).toBe("m-2");
    expect(await pins()).toEqual(rows.repositoryConnectorAccounts);
  });

  test("is none of a connector the organization doesn't install, and nothing is kept of the question", async () => {
    const { ensure, change, reassign, activated, pins, repositories } = await start({ leaving: ["first"] }, { ...NO_ROWS, automationRepositories: [BETA] });
    expect(await ensure(ALPHA, "leaving")).toEqual(NULL);
    await change("reconcile", { mount: "leaving", activate: true });
    expect(await reassign(Option.some(owner), { mount: "leaving", repositoryId: BETA.id, connectionId: "leaving:first" })).toBe(false);
    expect([await pins(), activated]).toEqual([[], []]);
    expect(await repositories()).toEqual([BETA]);
  });
});

describe("the repositories", () => {
  test("are those a job was seen from, by the name each has now", async () => {
    const { change, ensure, list, repositories } = await start({});
    await change("observe", ALPHA);
    await change("observe", { ...ALPHA, name: "jive-sh/renamed" });
    await change("observe", BETA);
    await ensure({ ...BETA, name: "jive-sh/moved" });
    const named = [
      { ...ALPHA, name: "jive-sh/renamed" },
      { ...BETA, name: "jive-sh/moved" },
    ];
    expect(await repositories()).toEqual(named);
    expect(await list()).toEqual(named.map((one) => ({ ...one, connectionId: NULL })));
  });

  test("begin with the organization's own, seen or not, by the name its deploy gives", async () => {
    nameSource();
    const { change, list, pins } = await start({ [mount]: ["first"] }, { ...NO_ROWS, automationRepositories: [ALPHA] });
    expect(await list()).toEqual([OWN, ALPHA].map((one) => ({ ...one, connectionId: NULL })));
    await change("observe", { ...OWN, name: "jive-sh/before" });
    await change("reconcile", { mount, activate: false });
    expect(await pins()).toEqual([pin(OWN, "first")]);
    expect(await list()).toEqual([
      { ...OWN, connectionId: `${mount}:first` },
      { ...ALPHA, connectionId: NULL },
    ]);
  });
});

test("observing a job records its repository without assigning any account", async () => {
  const { change, pins, repositories } = await start({ [mount]: ["first"], [maple]: ["m-1"] });
  await change("observe", ALPHA);
  expect(await repositories()).toEqual([ALPHA]);
  expect(await pins()).toEqual([]);
});

describe("before a connector takes a second account", () => {
  test("only the deploying repository keeps the first account", async () => {
    nameSource();
    const { change, activated, pins, connect, ensure } = await start({ [mount]: ["first"] }, KNOWN);
    await change("reconcile", { mount, activate: true });
    connect(mount, "second", "first");
    expect(await ensure(OWN)).toBe("first");
    expect(await ensure(ALPHA)).toEqual(NULL);
    expect(await pins()).toEqual([pin(OWN, "first")]);
    expect(activated).toEqual([{ mount, organization: ORGANIZATION }]);
  });

  test("reconciliation preserves a disconnected account assigned to the deploying repository", async () => {
    nameSource();
    const { change, ensure, pins } = await start({ [mount]: ["second"] }, { ...KNOWN, repositoryConnectorAccounts: [pin(OWN, "first")] });
    await change("reconcile", { mount, activate: true });
    expect(await ensure(OWN)).toEqual(NULL);
    expect(await pins()).toEqual([pin(OWN, "first")]);
  });

  test.each([
    { name: "nobody asked for it", args: { mount, activate: false }, connections: ["first"], pinned: 1 },
    { name: "the organization doesn't let that connector", args: { mount: maple, activate: true }, connections: ["first"], pinned: 0 },
    { name: "it has several already", args: { mount, activate: true }, connections: ["first", "second"], pinned: 0 },
    { name: "it has none", args: { mount, activate: true }, connections: [], pinned: 0 },
  ])("nothing lets it where $name", async ({ args, connections, pinned }) => {
    nameSource();
    const { change, activated, pins } = await start({ [args.mount]: connections }, KNOWN);
    expect(await change("reconcile", args)).toEqual(NULL);
    expect(activated).toEqual([]);
    expect(await pins()).toHaveLength(pinned);
  });
});

describe("another account for a repository", () => {
  const TWO = { [mount]: ["first", "second"] };
  const PINNED: Rows = { ...KNOWN, repositoryConnectorAccounts: [pin(ALPHA, "first"), pin(BETA, "first")] };
  const asked = { mount, repositoryId: ALPHA.id, connectionId: `${mount}:second` };

  test("is an owner's to give, for that repository alone", async () => {
    const { reassign, ensure, pins } = await start(TWO, PINNED);
    expect(await reassign(Option.some(owner), asked)).toBe(true);
    expect(await pins()).toEqual([pin(ALPHA, "second"), pin(BETA, "first")]);
    expect([await ensure(ALPHA), await ensure(BETA)]).toEqual(["second", "first"]);
    expect(await reassign(Option.some(owner), asked)).toBe(true);
    expect(await pins()).toEqual([pin(ALPHA, "second"), pin(BETA, "first")]);
  });

  test.each([...STRANGERS, ...JOBS, { name: "a member", maybeIdentity: Option.some<object>(member) }])(
    "is given by $name to none",
    async ({ maybeIdentity }) => {
      const { reassign, pins } = await start(TWO, PINNED);
      expect(await reassign(maybeIdentity, asked)).toBe(false);
      expect(await pins()).toEqual([...PINNED.repositoryConnectorAccounts]);
    },
  );

  test("is given where there was none, and to the organization's own repository, seen or not", async () => {
    nameSource();
    const { reassign, pins } = await start(TWO, { ...NO_ROWS, automationRepositories: [ALPHA] });
    for (const { id } of [ALPHA, OWN]) expect(await reassign(Option.some(owner), { ...asked, repositoryId: id })).toBe(true);
    expect(await pins()).toEqual([pin(ALPHA, "second"), pin(OWN, "second")]);
  });

  test.each([
    { name: "a repository nobody has seen", args: { repositoryId: OWN.id } },
    { name: "an account that isn't connected", args: { connectionId: `${mount}:third` } },
    { name: "an account without its connector", args: { connectionId: "second" } },
    { name: "an account of another connector", args: { connectionId: `${maple}:m-1` } },
    { name: "a single-account connector", args: { mount: maple, connectionId: `${maple}:m-1` } },
  ])("is not given for $name", async ({ args }) => {
    const { reassign, pins } = await start({ ...TWO, [maple]: ["m-1"] }, PINNED);
    expect(await reassign(Option.some(owner), { ...asked, ...args })).toBe(false);
    expect(await pins()).toEqual([...PINNED.repositoryConnectorAccounts]);
  });
});

describe("a connection that moves to another connector", () => {
  const OLD: Rows = { ...KNOWN, repositoryConnectorAccounts: [pin(ALPHA, "old", "pages"), pin(BETA, "other", "pages")] };

  test("takes the repositories on it along, once, and leaves them on the old one too", async () => {
    const { movePins, pins } = await start({}, OLD);
    for (const _again of [1, 2]) await movePins("pages:old", `${mount}:new`);
    expect(await pins()).toEqual([...OLD.repositoryConnectorAccounts, pin(ALPHA, "new")]);
  });

  test("takes none along where one of them has another account there", async () => {
    const rows = { ...OLD, repositoryConnectorAccounts: [pin(ALPHA, "old", "pages"), pin(BETA, "old", "pages"), pin(BETA, "chosen")] };
    const { movePins, pins } = await start({}, rows);
    await expect(movePins("pages:old", `${mount}:new`)).rejects.toThrow(`Repository ${BETA.id} has a different account saved for ${mount}.`);
    expect(await pins()).toEqual(rows.repositoryConnectorAccounts);
  });

  test.each([
    { from: "pages", to: `${mount}:new` },
    { from: ":old", to: `${mount}:new` },
    { from: "pages:old", to: mount },
    { from: "pages:old", to: ":new" },
  ])("is named whole: from $from to $to", async ({ from, to }) => {
    const { movePins, pins } = await start({}, OLD);
    await expect(movePins(from, to)).rejects.toThrow("needs two mounted connection IDs");
    expect(await pins()).toEqual([...OLD.repositoryConnectorAccounts]);
  });
});

test("the organization's other functions reach it by its own module", async () => {
  const { act, activated, connect, pins, repositories } = await start({ [mount]: ["first"] });
  expect([await act("findAccount", { mount, repository: ALPHA }), await act("findAccount", { mount: maple, repository: ALPHA })]).toEqual(["first", "none"]);
  const repository = { id: deployJob.repository_id, owner: "jive-sh", name: "jive" };
  await act("observeJob", { job: { repository } });
  expect(await repositories()).toEqual([ALPHA, { id: repository.id, name: deployJob.repository }]);
  connect(maple, "m-1");
  await act("reconcileSignIn", { mount, activate: true });
  await act("reconcileSignIn", { mount: maple, activate: false });
  expect(activated).toEqual([{ mount, organization: ORGANIZATION }]);
  expect(await pins()).toEqual([]);
});

test("a browser may call reassign alone", async () => {
  const { functions } = await start({});
  const flagged = (flag: "isPublic" | "isInternal") =>
    Object.entries(functions)
      .filter(([, one]) => Predicate.hasProperty(one, flag) && one[flag] === true)
      .map(([name]) => name)
      .sort();
  expect(flagged("isPublic")).toEqual(["reassign"]);
  expect(flagged("isInternal")).toEqual(["ensure", "observe", "reconcile"]);
});
