import { describe, expect, test } from "bun:test";
import { commentTables, computeLauncherTables, proposalTables, workerTables, type WorkflowVersion } from "@jive-sh/workflow-platform";
import { defineSchema, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, type GenericSchema } from "convex/server";
import { ConvexError, type GenericId } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import { workflowCommentFunctions } from "../app/comments/index";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { NULL } from "./callers";
import endToEndSchema from "./comments/convex/schema";
import { reviewing } from "./comments/definitions";
import { platformModules, platformSchema } from "./platform-component";
import { SYNCED_CALLER_DEFAULTS, isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";
import { workflowReferences } from "./workflow-references";

/**
 * The comments on a workflow's diagram, as members and as the runs that answer them reach them: over their own tables, and
 * workflow functions that are made here and record what they are asked. The last test goes through the platform's real component.
 */
const ORGANIZATION = "acme";
const author = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-author",
  organization: ORGANIZATION,
  isAdmin: false,
});
const reader = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-reader",
  organization: ORGANIZATION,
  isAdmin: true,
});
const worker = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-worker",
  organization: ORGANIZATION,
  isAdmin: true,
  maybeDeviceId: Option.some("d1"),
});
const legacyWorker = {
  issuer: "https://api.jive.sh",
  subject: "account-author",
  organization: ORGANIZATION,
  purpose: "work",
  device: "d1",
  deviceName: "machine",
  workflows: ["answering", "other"],
};

const listing = {
  graph: {
    steps: [
      { id: "answer", access: { services: ["AgentRunner", "WorkflowComments"] } },
      { id: "tally", access: { services: ["AgentRunner"] } },
      { id: "plain" },
    ],
  },
};
/** The runs this machine took, by name, and one another took. */
const RUNS = {
  answering: { workflow: "answering", step: "answer", device: "d1" },
  tallying: { workflow: "answering", step: "tally", device: "d1" },
  plain: { workflow: "answering", step: "plain", device: "d1" },
  gone: { workflow: "answering", step: "removed", device: "d1" },
  other: { workflow: "other", step: "answer", device: "d1" },
  theirs: { workflow: "answering", step: "answer", device: "d2" },
};
interface Server {
  readonly maybeAnsweredBy: Option.Option<string>;
  readonly keepsProposals: boolean;
  /** What each workflow registered. One that isn't here is not installed. */
  readonly registered: Readonly<Record<string, unknown>>;
  readonly createTask: () => string;
}
const SERVER: Server = {
  maybeAnsweredBy: Option.some("answering"),
  keepsProposals: false,
  registered: { answering: listing, other: listing },
  createTask: () => "made",
};

const start = async (server: Server) => {
  const tasks: Array<unknown> = [];
  const functions = workflowCommentFunctions({
    organization: ORGANIZATION,
    workflows: workflowReferences,
    maybeAnsweredBy: server.maybeAnsweredBy,
    linkOf: ({ organization, workflow, version, element, comment }) =>
      [organization, workflow, version.kind === "current" ? "current" : version.ref, element, comment].join(" "),
  });
  const tables: GenericSchema = {
    ...commentTables,
    ...workerTables,
    ...computeLauncherTables,
    ...sessionSyncTables,
    ...teamTables,
    ...(server.keepsProposals ? proposalTables : {}),
  };
  const app = convexTest(defineSchema(tables), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/comments.ts": () => Promise.resolve(functions),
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
    "./convex/workflows.ts": () =>
      Promise.resolve({
        createTask: internalMutationGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          tasks.push(args);
          return server.createTask();
        }),
        workflow: internalQueryGeneric((_ctx, { workflow }: { readonly workflow: string }) =>
          Option.getOrThrowWith(
            Record.get(server.registered, workflow),
            () => new ConvexError({ tag: "WorkflowNotRegistered", message: `workflow ${workflow} is not installed in this organization` }),
          ),
        ),
      }),
  });
  await app.run(async ({ db }) => {
    for (const [run, row] of Object.entries(RUNS)) await db.insert("workerRuns", { run, task: "t1", takenAt: 0, ...row });
  });
  /** The functions as one caller reaches them: with their synced session or JWT, or with none. */
  const as = (maybeIdentity: Option.Option<object>) => {
    return async (name: string, args: object): Promise<unknown> => {
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        const withAuth = { ...args, sessionToken };
        return name === "list" || name === "commentGet"
          ? app.query(makeFunctionReference<"query">(`comments:${name}`), withAuth)
          : app.mutation(makeFunctionReference<"mutation">(`comments:${name}`), withAuth);
      }
      const caller = Option.match(maybeIdentity, {
        onNone: () => app,
        onSome: (identity) => app.withIdentity(identity),
      });
      return name === "list" || name === "commentGet"
        ? caller.query(makeFunctionReference<"query">(`comments:${name}`), {
            ...args,
            sessionToken: "jive_org_unknown",
          })
        : caller.mutation(makeFunctionReference<"mutation">(`comments:${name}`), { ...args, sessionToken: "jive_org_unknown" });
    };
  };
  const byAuthor = as(Option.some(author));
  /** Adds the author's comment on one step, and answers its id. */
  const add = async (text: string, more: object = {}, by = byAuthor): Promise<string> => idOf(await by("add", { ...PLACE, text, ...more }));
  const rowsOf = async (table: "workflowComments" | "workflowCommentReactions"): Promise<ReadonlyArray<object>> =>
    (await app.run(({ db }) => db.query(table).withIndex("by_creation_time").take(256))).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => !["_id", "_creationTime"].includes(name))),
    );
  return { app, tasks, as, byAuthor, byReader: as(Option.some(reader)), byWorker: as(Option.some(worker)), add, rowsOf };
};
const Added = Schema.Struct({ comment: Schema.String });
const idOf = (answer: unknown): string => Schema.decodeUnknownSync(Added)(answer).comment;
const CURRENT: WorkflowVersion = { kind: "current" };
const PROPOSED: WorkflowVersion = { kind: "proposal", ref: "pull/12" };
const PLACE = { workflow: "drawn", version: CURRENT, element: "step:verify" };
const AT = expect.any(Number);

const refusal = (tag: string, message: string) => ({ data: { tag, message: expect.stringContaining(message) } });
const refused = (message: string) => refusal("CommentRefused", message);
const THUMBS_UP = "👍";
const person = (account: string) => ({ kind: "person", account });
const byAuthorKind = person("account-author");
const byReaderKind = person("account-reader");

describe("a member's functions", () => {
  const CALLS = [
    { name: "list", args: { workflow: "drawn", version: CURRENT } },
    { name: "add", args: { ...PLACE, text: "x" } },
    { name: "react", args: { emoji: THUMBS_UP, on: true } },
    { name: "edit", args: { text: "changed" } },
  ];
  const STRANGERS = [
    { caller: "no token", maybeIdentity: Option.none() },
    { caller: "a legacy worker JWT", maybeIdentity: Option.some(legacyWorker) },
    {
      caller: "another organization's member",
      maybeIdentity: Option.some({ ...author, organization: "other" }),
    },
    {
      caller: "a legacy Jive JWT",
      maybeIdentity: Option.some({
        issuer: "https://api.jive.sh",
        subject: "account-author",
        organization: ORGANIZATION,
        role: "owner",
      }),
    },
    {
      caller: "another issuer",
      maybeIdentity: Option.some({
        issuer: "https://evil.test",
        subject: "account-author",
        organization: ORGANIZATION,
        role: "member",
      }),
    },
  ];
  test.each(CALLS.flatMap((call) => STRANGERS.map((stranger) => ({ ...call, ...stranger }))))(
    "$name refuses $caller",
    async ({ name, args, maybeIdentity }) => {
      const { add, as, rowsOf } = await start(SERVER);
      const comment = await add("root");
      await expect(as(maybeIdentity)(name, name === "react" || name === "edit" ? { ...args, comment } : args)).rejects.toMatchObject(
        refusal("CommentAccessRefused", "Only a member of this organization"),
      );
      expect([(await rowsOf("workflowComments")).length, await rowsOf("workflowCommentReactions")]).toEqual([1, []]);
    },
  );
});

describe("adding a comment", () => {
  test("stores it, and makes a task of the workflow that answers", async () => {
    const { add, rowsOf, tasks } = await start(SERVER);
    const comment = await add("Should verify run before drafting?");
    expect(await rowsOf("workflowComments")).toEqual([
      {
        ...PLACE,
        conversation: NULL,
        author: byAuthorKind,
        text: "Should verify run before drafting?",
        createdAt: AT,
      },
    ]);
    expect(tasks).toEqual([
      {
        workflow: "answering",
        event: "task",
        fields: { source: "workflow-diagram", comment, event: "comment" },
      },
    ]);
  });

  test("stores nothing when its task can't be made", async () => {
    const { add, rowsOf } = await start({
      ...SERVER,
      createTask: () => {
        throw new Error("no task");
      },
    });
    await expect(add("x")).rejects.toThrow("no task");
    expect(await rowsOf("workflowComments")).toEqual([]);
  });

  test("replies to a conversation's first comment, on the same workflow, version and element", async () => {
    const { add, rowsOf } = await start(SERVER);
    const root = await add("root");
    const reply = await add("reply", { conversation: root });
    await expect(add("x", { conversation: reply })).rejects.toMatchObject(refused("a reply names its conversation's first comment"));
    for (const elsewhere of [{ element: "step:draft" }, { version: PROPOSED }, { workflow: "another" }]) {
      await expect(add("x", { conversation: root, ...elsewhere })).rejects.toMatchObject(
        refused("a reply is on the same workflow, version and element as its conversation"),
      );
    }
    const proposed = await add("on a proposal", { version: PROPOSED });
    await expect(add("x", { version: { kind: "proposal", ref: "pull/13" }, conversation: proposed })).rejects.toMatchObject(refused("a reply is on the same"));
    await add("reply on the proposal", { version: PROPOSED, conversation: proposed });
    expect(await rowsOf("workflowComments")).toHaveLength(4);
  });

  const LONG_ID = "a".repeat(195);
  test.each(["step:verify", "decision:approved?", "event:feedback", "line:verify-done", "end:waiting on a person", `step:${LONG_ID}`])(
    "is on an element of a diagram: %s",
    async (element) => {
      expect((await (await start(SERVER)).add("x", { element })).length).toBeGreaterThan(0);
    },
  );

  const outside = "isn't an element of a workflow's diagram";
  test.each([
    { name: "an unknown kind of element", more: { element: "task:verify" }, message: outside },
    { name: "a step with no id", more: { element: "step:" }, message: outside },
    { name: "an id with a space", more: { element: "step:verify draft" }, message: outside },
    { name: "an end with no state", more: { element: "end:" }, message: outside },
    { name: "no kind of element", more: { element: "verify" }, message: outside },
    { name: "a key over 200 characters", more: { element: `step:${LONG_ID}a` }, message: outside },
    { name: "a workflow without a name", more: { workflow: "" }, message: "a workflow's name is 1 to 200 characters" },
    { name: "a workflow's name over 200 characters", more: { workflow: "w".repeat(201) }, message: "a workflow's name is 1 to 200 characters" },
    { name: "a proposal without a ref", more: { version: { kind: "proposal", ref: "" } }, message: "a proposal's ref is 1 to 200 characters" },
    { name: "a ref over 200 characters", more: { version: { kind: "proposal", ref: "r".repeat(201) } }, message: "a proposal's ref is 1 to 200 characters" },
    { name: "no text", more: { text: "" }, message: "a comment has text" },
    { name: "blank text", more: { text: "  \n " }, message: "a comment has text" },
    { name: "over 8000 characters", more: { text: "a".repeat(8001) }, message: "a comment is at most 8000 characters" },
  ])("is refused with $name", async ({ more, message }) => {
    const { add, rowsOf, tasks } = await start(SERVER);
    await expect(add("x", more)).rejects.toMatchObject(refused(message));
    expect([await rowsOf("workflowComments"), tasks]).toEqual([[], []]);
  });

  test("takes 8000 characters as a person counts them, and names of 200", async () => {
    const { add } = await start(SERVER);
    await add(THUMBS_UP.repeat(8000), { workflow: "w".repeat(200), version: { kind: "proposal", ref: "r".repeat(200) } });
  });
});

test("a member lists each element's conversations on one version, each with its first comment, replies and reactions, oldest first", async () => {
  const { add, byAuthor, byReader } = await start(SERVER);
  const first = await add("first");
  const second = await add("second");
  const onLine = await add("on a line", { element: "line:verify-done" });
  const reply = await add("a reply", { conversation: first }, byReader);
  const later = await add("another reply", { conversation: first });
  await add("on the proposal", { version: PROPOSED });
  await add("on another workflow", { workflow: "another" });
  await byReader("react", { comment: first, emoji: "🎉", on: true });
  await byAuthor("react", { comment: first, emoji: "👀", on: true });
  await byAuthor("edit", { comment: later, text: "changed" });
  const view = (id: string, account: string, text: string, more: object = {}) => ({ id, author: person(account), text, createdAt: AT, reactions: [], ...more });
  expect(await byReader("list", { workflow: "drawn", version: CURRENT })).toEqual([
    {
      element: "step:verify",
      conversations: [
        {
          conversation: first,
          comments: [
            view(first, "account-author", "first", {
              reactions: [
                { emoji: "🎉", by: byReaderKind },
                { emoji: "👀", by: byAuthorKind },
              ],
            }),
            view(reply, "account-reader", "a reply"),
            view(later, "account-author", "changed", { editedAt: AT }),
          ],
        },
        {
          conversation: second,
          comments: [view(second, "account-author", "second")],
        },
      ],
    },
    {
      element: "line:verify-done",
      conversations: [
        {
          conversation: onLine,
          comments: [view(onLine, "account-author", "on a line")],
        },
      ],
    },
  ]);
  expect(await byReader("list", { workflow: "drawn", version: PROPOSED })).toMatchObject([{ conversations: [{ comments: [{ text: "on the proposal" }] }] }]);
  expect(await byReader("list", { workflow: "drawn", version: { kind: "proposal", ref: "pull/13" } })).toEqual([]);
});

describe("a member's reaction", () => {
  test("goes on once and comes off once", async () => {
    const { add, byAuthor, rowsOf } = await start(SERVER);
    const comment = await add("a plan");
    const react = (emoji: string, on: boolean) => byAuthor("react", { comment, emoji, on });
    expect(await react("🎉", true)).toEqual(NULL);
    await react("🎉", true);
    expect(await rowsOf("workflowCommentReactions")).toEqual([{ comment, emoji: "🎉", by: byAuthorKind, createdAt: AT }]);
    await react("👀", false);
    await react("🎉", false);
    await react("🎉", false);
    expect(await rowsOf("workflowCommentReactions")).toEqual([]);
  });

  test("makes a task when it is a 👍 newly put on, with a skin tone or without", async () => {
    const { add, byAuthor, tasks } = await start(SERVER);
    const comment = await add("a plan");
    tasks.length = 0;
    const task = { workflow: "answering", event: "task", fields: { source: "workflow-diagram", comment, event: "reaction" } };
    for (const [emoji, on, count] of [
      ["🎉", true, 0],
      [THUMBS_UP, true, 1],
      [THUMBS_UP, true, 1],
      [THUMBS_UP, false, 1],
      ["👍🏽", true, 2],
      ["👍👍", true, 2],
      [THUMBS_UP, true, 3],
    ] as const) {
      await byAuthor("react", { comment, emoji, on });
      expect(tasks).toHaveLength(count);
    }
    expect(tasks).toEqual([task, task, task]);
  });

  test("is one emoji of up to 16 characters, on a comment that is there", async () => {
    const { add, app, byAuthor, rowsOf } = await start(SERVER);
    const comment = await add("x");
    for (const emoji of ["", " ", THUMBS_UP.repeat(17)])
      await expect(byAuthor("react", { comment, emoji, on: true })).rejects.toMatchObject(refused("a reaction is one emoji of at most 16 characters"));
    await byAuthor("react", { comment, emoji: THUMBS_UP.repeat(16), on: true });
    await app.run(async ({ db }) => {
      for (const { _id } of await db.query("workflowComments").withIndex("by_creation_time").take(256)) await db.delete(_id);
    });
    await expect(byAuthor("react", { comment, emoji: "🎉", on: true })).rejects.toMatchObject(refusal("CommentNotFound", "there is no such comment"));
    expect(await rowsOf("workflowCommentReactions")).toHaveLength(1);
  });

  test("comes off alone: another person's and an agent's with the same emoji stay", async () => {
    const { add, byAuthor, byReader, byWorker, rowsOf } = await start(SERVER);
    const comment = await add("x");
    await byReader("react", { comment, emoji: "👀", on: true });
    await byWorker("commentReact", { run: "answering", comment, agent: "account-author", emoji: "👀", on: true });
    await byAuthor("react", { comment, emoji: "👀", on: true });
    await byAuthor("react", { comment, emoji: "👀", on: false });
    expect(await rowsOf("workflowCommentReactions")).toMatchObject([{ by: byReaderKind }, { by: { kind: "agent", agent: "account-author" } }]);
  });
});

test("a member edits their own comment, and no other's or an agent's", async () => {
  const { add, byAuthor, byReader, byWorker, rowsOf } = await start(SERVER);
  const comment = await add("before");
  const reply = idOf(await byWorker("commentReply", { run: "answering", conversation: comment, agent: "account-author", text: "done", key: "k" }));
  await expect(byReader("edit", { comment, text: "their words" })).rejects.toMatchObject(refused("only a comment's author may edit it"));
  await expect(byAuthor("edit", { comment: reply, text: "rewritten" })).rejects.toMatchObject(refused("only a comment's author may edit it"));
  await expect(byAuthor("edit", { comment, text: " " })).rejects.toMatchObject(refused("a comment has text"));
  expect(await byAuthor("edit", { comment, text: "after" })).toEqual(NULL);
  expect(await rowsOf("workflowComments")).toMatchObject([{ text: "after", editedAt: AT }, { text: "done" }]);
});

describe("a run that answers comments", () => {
  const CALLS = [
    { name: "commentGet", args: {} },
    { name: "commentReact", args: { agent: "helper", emoji: "👀", on: true } },
    { name: "commentReply", args: { agent: "helper", text: "x", key: "k" } },
    { name: "commentEdit", args: { text: "x" } },
  ];
  const OUTSIDE = [
    { run: "theirs", why: "another machine's", tag: "RunNotYours", message: "that run isn't this device's" },
    { run: "nobody's", why: "one no machine took", tag: "RunNotYours", message: "that run isn't this device's" },
    {
      run: "other",
      why: "one of another workflow",
      tag: "WorkerRefused",
      message: "only runs of the workflow that answers comments may use them, and other isn't it",
    },
    {
      run: "tallying",
      why: "one of a step that doesn't list the comments",
      tag: "WorkerRefused",
      message: "step tally of answering doesn't list WorkflowComments in its access",
    },
    { run: "plain", why: "one of a step that lists nothing", tag: "WorkerRefused", message: "step plain of answering doesn't list" },
    { run: "gone", why: "one of a step the workflow no longer has", tag: "WorkerRefused", message: "step removed of answering doesn't list" },
  ];
  const target = (name: string, comment: string) => (name === "commentReply" ? { conversation: comment } : { comment });
  test.each(CALLS.flatMap((call) => OUTSIDE.map((outside) => ({ ...call, ...outside }))))(
    "is never $why: $name refuses it",
    async ({ name, args, run, tag, message }) => {
      const { add, byWorker, rowsOf } = await start(SERVER);
      const comment = await add("x");
      await expect(byWorker(name, { ...args, ...target(name, comment), run })).rejects.toMatchObject(refusal(tag, message));
      expect([(await rowsOf("workflowComments")).length, await rowsOf("workflowCommentReactions")]).toEqual([1, []]);
    },
  );

  test.each(CALLS)("is asked for by an authorized worker session, which $name checks", async ({ name, args }) => {
    const { add, as } = await start(SERVER);
    const comment = await add("x");
    for (const identity of [{ ...legacyWorker, purpose: "intake" }, { ...worker, organization: "other" }, author]) {
      await expect(
        as(Option.some(identity))(name, {
          ...args,
          ...target(name, comment),
          run: "answering",
        }),
      ).rejects.toMatchObject(refusal("WorkerRefused", "This worker's token doesn't allow this."));
    }
  });

  test("reads a comment with its place, its link and its whole conversation, first comment first", async () => {
    const { add, byReader, byWorker } = await start(SERVER);
    const root = await add("root");
    const reply = await add("a reply", { conversation: root });
    await add("another conversation");
    await byReader("react", { comment: reply, emoji: THUMBS_UP, on: true });
    const view = (id: string, text: string, reactions: ReadonlyArray<object>) => ({ id, author: byAuthorKind, text, createdAt: AT, reactions });
    const [first, second] = [view(root, "root", []), view(reply, "a reply", [{ emoji: THUMBS_UP, by: byReaderKind }])];
    const place = (comment: string) => ({ ...PLACE, link: `acme drawn current step:verify ${comment}`, graph: NULL });
    expect(await byWorker("commentGet", { run: "answering", comment: reply })).toEqual({
      place: place(reply),
      conversation: root,
      comment: second,
      comments: [first, second],
    });
    expect(await byWorker("commentGet", { run: "answering", comment: root })).toEqual({
      place: place(root),
      conversation: root,
      comment: first,
      comments: [first, second],
    });
  });

  type App = Awaited<ReturnType<typeof start>>["app"];
  const graphOn = async (server: Server, more: object, seed: (app: App) => Promise<void> = () => Promise.resolve()) => {
    const { app, add, byWorker } = await start(server);
    await seed(app);
    const answer = await byWorker("commentGet", { run: "answering", comment: await add("x", more) });
    return Schema.decodeUnknownSync(Schema.Struct({ place: Schema.Struct({ graph: Schema.Unknown }) }))(answer).place.graph;
  };
  test("reads the graph of the version the comment is on, or none where there is none", async () => {
    expect(await graphOn(SERVER, { workflow: "answering" })).toEqual(listing.graph);
    expect(await graphOn({ ...SERVER, registered: { ...SERVER.registered, drawn: NULL } }, {})).toEqual(NULL);
    expect(await graphOn(SERVER, { version: PROPOSED })).toEqual(NULL);
    const proposals = async (app: App) => {
      for (const [workflow, ref, name] of [
        ["drawn", "pull/12", "first"],
        ["another", "pull/13", "second"],
      ] as const) {
        await app.run(({ db }) =>
          db.insert("workflowProposals", { workflow, ref, title: ref, source: "a test", graph: { ...reviewing.graph, name }, createdAt: 1, updatedAt: 1 }),
        );
      }
    };
    const keeping = { ...SERVER, keepsProposals: true };
    expect(await graphOn(keeping, { version: PROPOSED }, proposals)).toEqual({ ...reviewing.graph, name: "first" });
    expect(await graphOn(keeping, { version: { kind: "proposal", ref: "pull/13" } }, proposals)).toEqual(NULL);
  });

  test("fails when the graph can't be read for another reason", async () => {
    const failing = {
      ...SERVER.registered,
      get drawn(): unknown {
        throw new Error("no answer");
      },
    };
    await expect(graphOn({ ...SERVER, registered: failing }, {})).rejects.toThrow("no answer");
  });

  test("replies once for each key of a conversation, and makes no task", async () => {
    const { add, byWorker, rowsOf, tasks } = await start(SERVER);
    const conversation = await add("root");
    const elsewhere = await add("another", { element: "step:draft", version: PROPOSED });
    tasks.length = 0;
    const reply = (more: object) => byWorker("commentReply", { run: "answering", conversation, agent: "helper", text: "**Plan**", key: "plan-1", ...more });
    const first = await reply({});
    expect(first).toEqual({ comment: expect.any(String), created: true });
    expect(await reply({ text: "another text", agent: "another" })).toEqual({ comment: idOf(first), created: false });
    expect(await reply({ key: "done-1", text: "Done" })).toMatchObject({ created: true });
    expect(await reply({ conversation: elsewhere })).toMatchObject({ created: true });
    const agent = { kind: "agent", agent: "helper", workflow: "answering", run: "answering" };
    expect((await rowsOf("workflowComments")).slice(2)).toEqual([
      { ...PLACE, conversation, author: agent, text: "**Plan**", createdAt: AT, key: "plan-1" },
      { ...PLACE, conversation, author: agent, text: "Done", createdAt: AT, key: "done-1" },
      { ...PLACE, element: "step:draft", version: PROPOSED, conversation: elsewhere, author: agent, text: "**Plan**", createdAt: AT, key: "plan-1" },
    ]);
    expect(tasks).toEqual([]);
    await expect(reply({ conversation: idOf(first), key: "k" })).rejects.toMatchObject(refused("a reply names its conversation's first comment"));
  });

  const named = "an agent's name is lowercase letters, digits and hyphens";
  test.each([
    { name: "a capital in the agent's name", more: { agent: "Helper" }, message: named },
    { name: "a digit first", more: { agent: "9lives" }, message: named },
    { name: "an agent's name over 64 characters", more: { agent: "a".repeat(65) }, message: named },
    { name: "no key", more: { key: "" }, message: "a reply's key is 1 to 200 characters" },
    { name: "a key over 200 characters", more: { key: "k".repeat(201) }, message: "a reply's key is 1 to 200 characters" },
    { name: "no text", more: { text: " " }, message: "a comment has text" },
    { name: "text over 8000 characters", more: { text: "x".repeat(8001) }, message: "a comment is at most 8000 characters" },
  ])("is refused a reply with $name", async ({ more, message }) => {
    const { add, byWorker, rowsOf } = await start(SERVER);
    const call = { run: "answering", conversation: await add("root"), agent: "helper", text: "x", key: "k" };
    await expect(byWorker("commentReply", { ...call, ...more })).rejects.toMatchObject(refused(message));
    expect(await rowsOf("workflowComments")).toHaveLength(1);
    expect(await byWorker("commentReply", { ...call, agent: "a".repeat(64), key: "k".repeat(200), text: "x".repeat(8000) })).toMatchObject({ created: true });
  });

  test("reacts as an agent, once, and a 👍 from it makes no task", async () => {
    const { add, byReader, byWorker, rowsOf, tasks } = await start(SERVER);
    const comment = await add("x");
    tasks.length = 0;
    await byReader("react", { comment, emoji: "👀", on: true });
    const react = (emoji: string, on: boolean, agent = "helper") => byWorker("commentReact", { run: "answering", comment, agent, emoji, on });
    for (const on of [true, true]) expect(await react("👀", on)).toEqual(NULL);
    await react(THUMBS_UP, true);
    await react("👀", true, "another");
    await react("👀", false);
    expect(await rowsOf("workflowCommentReactions")).toMatchObject([
      { emoji: "👀", by: byReaderKind },
      { emoji: THUMBS_UP, by: { kind: "agent", agent: "helper" } },
      { emoji: "👀", by: { kind: "agent", agent: "another" } },
    ]);
    expect(tasks).toEqual([]);
    await expect(react("👀", true, "Helper")).rejects.toMatchObject(refused(named));
    await expect(react("x".repeat(17), true)).rejects.toMatchObject(refused("a reaction is one emoji"));
  });

  test("edits only what an agent of its own workflow posted", async () => {
    const { app, add, byWorker, rowsOf } = await start(SERVER);
    const conversation = await add("root");
    const edit = (comment: string, text = "Done in 3 minutes") => byWorker("commentEdit", { run: "answering", comment, text });
    const own = idOf(await byWorker("commentReply", { run: "answering", conversation, agent: "helper", text: "On it.", key: "k" }));
    expect(await edit(own)).toEqual(NULL);
    await expect(edit(own, "")).rejects.toMatchObject(refused("a comment has text"));
    await expect(edit(conversation)).rejects.toMatchObject(refused("a run edits only comments its own workflow's agents posted"));
    const another: GenericId<"workflowComments"> = await app.run(
      async ({ db }) =>
        await db.insert("workflowComments", {
          ...PLACE,
          conversation: NULL,
          author: { kind: "agent", agent: "helper", workflow: "other", run: "other" },
          text: "from another workflow",
          createdAt: 1,
        }),
    );
    await expect(edit(another)).rejects.toMatchObject(refused("a run edits only comments its own workflow's agents posted"));
    expect(await rowsOf("workflowComments")).toMatchObject([{ text: "root" }, { text: "Done in 3 minutes", editedAt: AT }, { text: "from another workflow" }]);
  });
});

test("an organization that names no workflow to answer comments stores them and makes no task, and no run reads them", async () => {
  const { add, byAuthor, byWorker, rowsOf, tasks } = await start({ ...SERVER, maybeAnsweredBy: Option.none() });
  const comment = await add("x");
  await byAuthor("react", { comment, emoji: THUMBS_UP, on: true });
  expect([(await rowsOf("workflowComments")).length, (await rowsOf("workflowCommentReactions")).length, tasks]).toEqual([1, 1, []]);
  await expect(byWorker("commentGet", { run: "answering", comment })).rejects.toMatchObject(
    refusal("WorkerRefused", "only runs of the workflow that answers comments may use them"),
  );
});

test("over the platform's real component, a worker takes a comment's task, and that run reads the comment and replies", async () => {
  const app = convexTest(endToEndSchema, {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/workflows.ts": () => import("./comments/convex/workflows"),
    "./convex/workers.ts": () => import("./comments/convex/workers"),
    "./convex/workflowComments.ts": () => import("./comments/convex/workflowComments"),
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
  });
  for (const name of ["commentAnswering", "reviewing"]) app.registerComponent(name, platformSchema, platformModules);
  await app.action(makeFunctionReference<"action">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});
  const authorToken = await seedSyncedCallerToken(app.run.bind(app), author, ORGANIZATION);
  const workerToken = await seedSyncedCallerToken(app.run.bind(app), worker, ORGANIZATION);
  const comment = idOf(
    await app.mutation(makeFunctionReference<"mutation">("workflowComments:add"), {
      ...PLACE,
      workflow: "commentAnswering",
      text: "Why this step?",
      sessionToken: authorToken,
    }),
  );
  const take = async (): Promise<unknown> =>
    await app.mutation(makeFunctionReference<"mutation">("workers:take"), {
      steps: [{ workflow: "commentAnswering", step: "answer" }],
      leaseMs: 60_000,
      sessionToken: workerToken,
    });
  const taken = await take();
  expect(taken).toMatchObject({ task: { fields: { source: "workflow-diagram", comment, event: "comment" } } });
  const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(taken);
  const registered: unknown = await app.query(makeFunctionReference<"query">("workflows:workflow"), { workflow: "commentAnswering" });
  const { graph } = Schema.decodeUnknownSync(Schema.Struct({ graph: Schema.Unknown }))(registered);
  expect(await app.query(makeFunctionReference<"query">("workflowComments:commentGet"), { run, comment, sessionToken: workerToken })).toMatchObject({
    comment: { id: comment, text: "Why this step?" },
    place: { graph },
  });
  expect(
    await app.mutation(makeFunctionReference<"mutation">("workflowComments:commentReply"), {
      run,
      conversation: comment,
      agent: "helper",
      text: "Because.",
      key: "k",
      sessionToken: workerToken,
    }),
  ).toMatchObject({ created: true });
  expect(await take()).toEqual(NULL);
});
