import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { JOBS, member, owner, STRANGERS } from "./callers";
import { refusal, SERVER, start, type Server } from "./connector-server";

/** What connecting a connector does when the organization doesn't install it: its package is added, once, and by an owner alone. */
const ADDED = { package: "jive-connector-sentry", version: "0.1.0", commit: "abc1234", repository: "jive-sh/organization" };
const installing = (alreadyPending: boolean) => ({ status: "installing", connector: "sentry", ...ADDED, alreadyPending });
const pending = { ...ADDED, kind: "connector", deployed: false };
const adding = (add: unknown, ...additions: ReadonlyArray<object>): Server => ({
  ...SERVER,
  maybeDependencies: Option.some({ additions: { status: "read", additions: [...additions] }, add }),
});
const COMMITS = adding({ status: "committed", ...ADDED });
const connect = async (server: Server, args: object = { connector: "sentry" }) => {
  const { owner: person, calls } = await start(server);
  return { answer: await person.act("connect", args), calls };
};
const added = [{ mount: "dependencies", name: "add", args: { package: "jive-connector-sentry" } }];

describe("a connector the organization doesn't install", () => {
  test.each([{ connector: "sentry" }, { connector: " Sentry " }, { connector: "jive-connector-sentry" }])(
    'is added by its package when an owner connects "$connector"',
    async ({ connector }) => {
      expect(await connect(COMMITS, { connector, id: "prod" })).toEqual({ answer: installing(false), calls: added });
    },
  );

  test("is not added again while the deploy that installs it hasn't ended", async () => {
    const other = { ...pending, package: "jive-connector-other" };
    expect(await connect(adding({ status: "committed", ...ADDED }, other, pending))).toEqual({ answer: installing(true), calls: [] });
  });

  test.each([
    { name: "another connector is on its way", additions: [{ ...pending, package: "jive-connector-other" }] },
    { name: "an earlier addition was deployed", additions: [{ ...pending, deployed: true }] },
  ])("is added when $name", async ({ additions }) => {
    expect(await connect(adding({ status: "committed", ...ADDED }, ...additions))).toEqual({ answer: installing(false), calls: added });
  });

  test("is added when the additions can't be read", async () => {
    const unread: Server = {
      ...SERVER,
      maybeDependencies: Option.some({ additions: refusal("Only a member reads them."), add: { status: "committed", ...ADDED } }),
    };
    expect(await connect(unread)).toEqual({ answer: installing(false), calls: added });
  });

  test.each([
    {
      answer: { status: "needsGitHost", reason: "Needs a git-host account that can write to jive-sh/organization" },
      said: { status: "needsGitHost", reason: "Needs a git-host account that can write to jive-sh/organization" },
    },
    { answer: refusal("It is no connector."), said: refusal("It is no connector.") },
    { answer: { status: "committed", package: "jive-connector-sentry" }, said: refusal("Could not install jive-connector-sentry.") },
    { answer: "done", said: refusal("Could not install jive-connector-sentry.") },
  ])("is answered as what adds it says: $answer", async ({ answer, said }) => {
    expect(await connect(adding(answer))).toEqual({ answer: said, calls: added });
  });

  test("is refused by an organization that adds none", async () => {
    expect((await connect(SERVER)).answer).toEqual(
      refusal("Connector jive-connector-sentry is not installed and automatic connector installation is not enabled on this organization."),
    );
  });

  test.each([
    { outcome: { status: "committed" as const, ...ADDED }, said: installing(false) },
    { outcome: { status: "installing" as const, ...ADDED, alreadyPending: true }, said: installing(true) },
    { outcome: { status: "installing" as const, ...ADDED, alreadyPending: false }, said: installing(false) },
    { outcome: { status: "needsGitHost" as const, reason: "Sign in." }, said: { status: "needsGitHost", reason: "Sign in." } },
    { outcome: { status: "refused" as const, reason: "Not this one." }, said: refusal("Not this one.") },
  ])("is added the organization's own way where it has one: $outcome.status", async ({ outcome, said }) => {
    const asked: Array<unknown> = [];
    const own: Server = {
      ...COMMITS,
      settings: {
        ...COMMITS.settings,
        maybeInstallConnector: Option.some((_ctx, args) => {
          asked.push(args);
          return Promise.resolve(outcome);
        }),
      },
    };
    expect(await connect(own)).toEqual({ answer: said, calls: [] });
    expect(asked).toEqual([{ package: "jive-connector-sentry" }]);
  });

  test.each([
    { connector: "../evil" },
    { connector: "" },
    { connector: "@evil/sentry" },
    { connector: "sentry", id: "bad.id" },
    { connector: "sentry", id: "" },
  ])("is never added for %p", async (args) => {
    const { answer, calls } = await connect(COMMITS, args);
    expect(answer).toEqual({ status: "refused", reason: expect.stringMatching(/is not a valid connector name|must start with a letter or digit/) });
    expect(calls).toEqual([]);
  });

  test.each([...STRANGERS, { name: "a member", maybeIdentity: Option.some(member) }, ...JOBS])("is never added by $name", async ({ maybeIdentity }) => {
    const { as, calls } = await start(COMMITS);
    expect(await as(maybeIdentity).act("connect", { connector: "sentry" })).toEqual({ status: "refused", reason: expect.any(String) });
    expect(calls).toEqual([]);
  });
});

test("a second owner may add one too", async () => {
  const { as } = await start(COMMITS);
  expect(await as(Option.some({ ...owner, subject: "account-owner-2" })).act("connect", { connector: "sentry" })).toEqual(installing(false));
});
