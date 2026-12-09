import { beforeEach, describe, expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { convexTest } from "convex-test"
import { makeFunctionReference } from "convex/server"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import schema from "./comments/convex/schema"
import schemaWithProposals from "./comments/convex/schema-with-proposals"
import { commentAnswering, reviewing } from "./comments/definitions"

/**
 * The workflow comments under convex-test, through the workflow platform's real component: members comment, reply,
 * react and edit; a comment or 👍 makes a task in `commentAnswering`, which a worker takes with `workers:take`, and that
 * run then reads and writes the comments as an agent.
 */
const platformComponent = fileURLToPath(new URL("../node_modules/@jive-sh/workflow-platform/component/", import.meta.url))
const componentModules: Record<string, () => Promise<any>> = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(platformComponent)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => [`./component/${path}`, () => import(platformComponent + path)]),
)
const platformSchema = (await import(platformComponent + "schema.ts")).default
const appModules: Record<string, () => Promise<any>> = {
  "./convex/_generated/api.ts": async () => ({}),
  "./convex/schema.ts": () => import("./comments/convex/schema"),
  "./convex/workflows.ts": () => import("./comments/convex/workflows"),
  "./convex/workers.ts": () => import("./comments/convex/workers"),
  "./convex/workflowComments.ts": () => import("./comments/convex/workflowComments"),
  "./convex/unansweredComments.ts": () => import("./comments/convex/unansweredComments"),
}

const fn = {
  list: makeFunctionReference<"query">("workflowComments:list"),
  add: makeFunctionReference<"mutation">("workflowComments:add"),
  react: makeFunctionReference<"mutation">("workflowComments:react"),
  edit: makeFunctionReference<"mutation">("workflowComments:edit"),
  commentGet: makeFunctionReference<"query">("workflowComments:commentGet"),
  commentReact: makeFunctionReference<"mutation">("workflowComments:commentReact"),
  commentReply: makeFunctionReference<"mutation">("workflowComments:commentReply"),
  commentEdit: makeFunctionReference<"mutation">("workflowComments:commentEdit"),
  unansweredAdd: makeFunctionReference<"mutation">("unansweredComments:add"),
  unansweredReact: makeFunctionReference<"mutation">("unansweredComments:react"),
  unansweredGet: makeFunctionReference<"query">("unansweredComments:commentGet"),
  take: makeFunctionReference<"mutation">("workers:take"),
  createTask: makeFunctionReference<"mutation">("workflows:createTask"),
  workflow: makeFunctionReference<"query">("workflows:workflow"),
}

const person = (account: string, role = "member", organization = "acme") => ({ issuer: WORKER_ISSUER, subject: account, organization, role })
const worker = (workflows: Array<string>, device = "device-1", purpose = "work") => ({
  issuer: WORKER_ISSUER, subject: device, organization: "acme", purpose, device, deviceName: `machine ${device}`, workflows,
})

const current = { kind: "current" as const }
const proposal = { kind: "proposal" as const, ref: "pull/12" }

let t: ReturnType<typeof convexTest>

const setUp = async (withSchema: typeof schema) => {
  t = convexTest(withSchema, appModules)
  for (const name of ["commentAnswering", "reviewing"]) t.registerComponent(name, platformSchema, componentModules)
  await t.action(makeFunctionReference<"action">("workflows:register"), {})
  await t.finishAllScheduledFunctions(() => {})
}

const alex = () => t.withIdentity(person("account-alex"))
const sam = () => t.withIdentity(person("account-sam", "owner"))
const answerer = (device = "device-1") => t.withIdentity(worker(["commentAnswering"], device))

/** Alex's comment on `step:verify` of the current `skillRefinement`, or a reply in `conversation`. */
const comment = async (text: string, extra: Record<string, unknown> = {}): Promise<string> =>
  (await alex().mutation(fn.add, { workflow: "skillRefinement", version: current, element: "step:verify", text, ...extra })).comment

/** The next task a worker takes at `step` of `commentAnswering`: its run and fields, or null when none waits. */
const takeAt = async (step: "answer" | "tally", device = "device-1"): Promise<{ readonly run: string; readonly task: { readonly fields: any } } | null> =>
  answerer(device).mutation(fn.take, { steps: [{ workflow: "commentAnswering", step }], leaseMs: 60_000 })

/** A run of the `answer` step, which lists the comments, made from a fresh comment. */
const answeringRun = async (device = "device-1"): Promise<string> => {
  await comment("a comment that starts a run")
  return (await takeAt("answer", device))!.run
}

const tagOf = async (call: Promise<unknown>): Promise<string> => {
  try {
    await call
  } catch (error) {
    return (error as { data?: { tag?: string } }).data?.tag ?? String(error)
  }
  return "allowed"
}

const rows = (table: "workflowComments" | "workflowCommentReactions") => t.run(async (ctx) => ctx.db.query(table).collect())

describe("a member", () => {
  beforeEach(() => setUp(schema))

  test("adds a comment, which makes a task at the answering workflow's task event in the same call", async () => {
    const id = await comment("Should verify run before drafting?")
    const taken = await takeAt("answer")
    expect(taken?.task.fields).toEqual({ source: "workflow-diagram", comment: id, event: "comment" })
    expect(await takeAt("tally")).toBeNull()
    expect(await takeAt("answer")).toBeNull()
  })

  test("lists each element's conversations on one version, each root first with its replies and reactions, oldest first", async () => {
    const first = await comment("first on verify")
    const second = await comment("second on verify")
    const onLine = (await alex().mutation(fn.add, { workflow: "skillRefinement", version: current, element: "line:verify-done", text: "on a line" })).comment
    const reply = (await sam().mutation(fn.add, { workflow: "skillRefinement", version: current, element: "step:verify", conversation: first, text: "a reply" })).comment
    await alex().mutation(fn.add, { workflow: "skillRefinement", version: proposal, element: "step:verify", text: "on the proposal" })
    await alex().mutation(fn.add, { workflow: "otherWorkflow", version: current, element: "step:verify", text: "on another workflow" })
    await sam().mutation(fn.react, { comment: first, emoji: "🎉", on: true })

    const listed = await alex().query(fn.list, { workflow: "skillRefinement", version: current })
    expect(listed.map((element: any) => ({ element: element.element, conversations: element.conversations.map((c: any) => ({ conversation: c.conversation, comments: c.comments.map((one: any) => one.id) })) }))).toEqual([
      { element: "step:verify", conversations: [{ conversation: first, comments: [first, reply] }, { conversation: second, comments: [second] }] },
      { element: "line:verify-done", conversations: [{ conversation: onLine, comments: [onLine] }] },
    ])
    expect(listed[0].conversations[0].comments[0]).toMatchObject({ author: { kind: "person", account: "account-alex" }, text: "first on verify", reactions: [{ emoji: "🎉", by: { kind: "person", account: "account-sam" } }] })
    expect(listed[0].conversations[0].comments[0].editedAt).toBeUndefined()

    const onProposal = await alex().query(fn.list, { workflow: "skillRefinement", version: proposal })
    expect(onProposal.map((element: any) => element.conversations[0].comments[0].text)).toEqual(["on the proposal"])
    expect(await alex().query(fn.list, { workflow: "skillRefinement", version: { kind: "proposal", ref: "pull/13" } })).toEqual([])
  })

  test("replies only to a conversation's root on the same workflow, version and element", async () => {
    const root = await comment("root")
    const reply = await comment("reply", { conversation: root })
    expect(await tagOf(comment("a reply to a reply", { conversation: reply }))).toBe("CommentRefused")
    expect(await tagOf(alex().mutation(fn.add, { workflow: "skillRefinement", version: current, element: "step:draft", conversation: root, text: "x" }))).toBe("CommentRefused")
    expect(await tagOf(alex().mutation(fn.add, { workflow: "skillRefinement", version: proposal, element: "step:verify", conversation: root, text: "x" }))).toBe("CommentRefused")
    expect(await tagOf(alex().mutation(fn.add, { workflow: "otherWorkflow", version: current, element: "step:verify", conversation: root, text: "x" }))).toBe("CommentRefused")
    expect((await rows("workflowComments")).length).toBe(2)
  })

  test.each([
    { name: "an unknown kind", element: "task:verify" },
    { name: "a step with no id", element: "step:" },
    { name: "an id with a space", element: "step:verify draft" },
    { name: "an end with no state", element: "end:" },
    { name: "no kind", element: "verify" },
    { name: "a key over 200 characters", element: `step:${"a".repeat(196)}` },
  ])("is refused a comment on $name", async ({ element }) => {
    expect(await tagOf(alex().mutation(fn.add, { workflow: "skillRefinement", version: current, element, text: "x" }))).toBe("CommentRefused")
    expect(await rows("workflowComments")).toEqual([])
    expect(await takeAt("answer")).toBeNull()
  })

  test.each([
    { name: "a step", element: "step:verify" },
    { name: "a decision", element: "decision:approved?" },
    { name: "an event", element: "event:feedback" },
    { name: "a line", element: "line:verify-done" },
    { name: "an end state with a space", element: "end:waiting on alex" },
    { name: "a key of exactly 200 characters", element: `step:${"a".repeat(195)}` },
  ])("comments on $name", async ({ element }) => {
    expect(await tagOf(alex().mutation(fn.add, { workflow: "skillRefinement", version: current, element, text: "x" }))).toBe("allowed")
  })

  test("is refused an empty or blank comment and one over 8000 characters, and adds one of exactly 8000 emoji", async () => {
    expect(await tagOf(comment(""))).toBe("CommentRefused")
    expect(await tagOf(comment("  \n "))).toBe("CommentRefused")
    expect(await tagOf(comment("a".repeat(8001)))).toBe("CommentRefused")
    expect(await tagOf(comment("👍".repeat(8000)))).toBe("allowed")
  })

  test.each([
    { name: "no token", identity: null },
    { name: "a worker's token", identity: worker(["commentAnswering"]) },
    { name: "another organization's member", identity: person("account-alex", "member", "other") },
    { name: "a person with no role here", identity: person("account-alex", "viewer") },
  ])("is not $name: every member function refuses it", async ({ identity }) => {
    const root = await comment("root")
    const caller = identity === null ? t : t.withIdentity(identity)
    expect(await tagOf(caller.query(fn.list, { workflow: "skillRefinement", version: current }))).toBe("CommentAccessRefused")
    expect(await tagOf(caller.mutation(fn.add, { workflow: "skillRefinement", version: current, element: "step:verify", text: "x" }))).toBe("CommentAccessRefused")
    expect(await tagOf(caller.mutation(fn.react, { comment: root, emoji: "👍", on: true }))).toBe("CommentAccessRefused")
    expect(await tagOf(caller.mutation(fn.edit, { comment: root, text: "changed" }))).toBe("CommentAccessRefused")
  })

  test("puts a 👍 on once, which makes one reaction task; on again, off when it isn't on, and off change nothing more", async () => {
    const id = await comment("a plan")
    await takeAt("answer")
    await alex().mutation(fn.react, { comment: id, emoji: "👍", on: true })
    expect((await takeAt("answer"))?.task.fields).toEqual({ source: "workflow-diagram", comment: id, event: "reaction" })
    await alex().mutation(fn.react, { comment: id, emoji: "👍", on: true })
    expect(await takeAt("answer")).toBeNull()
    expect((await rows("workflowCommentReactions")).length).toBe(1)
    await alex().mutation(fn.react, { comment: id, emoji: "🎉", on: false })
    await alex().mutation(fn.react, { comment: id, emoji: "👍", on: false })
    await alex().mutation(fn.react, { comment: id, emoji: "👍", on: false })
    expect(await rows("workflowCommentReactions")).toEqual([])
    expect(await takeAt("answer")).toBeNull()
    await alex().mutation(fn.react, { comment: id, emoji: "👍", on: true })
    expect((await takeAt("answer"))?.task.fields.event).toBe("reaction")
  })

  test("makes a task for a 👍 with a skin tone, and none for another emoji", async () => {
    const id = await comment("a plan")
    await takeAt("answer")
    await alex().mutation(fn.react, { comment: id, emoji: "🎉", on: true })
    expect(await takeAt("answer")).toBeNull()
    await alex().mutation(fn.react, { comment: id, emoji: "👍🏽", on: true })
    expect((await takeAt("answer"))?.task.fields.event).toBe("reaction")
  })

  test("is refused a reaction that is blank or over 16 characters, or on no comment", async () => {
    const id = await comment("x")
    expect(await tagOf(alex().mutation(fn.react, { comment: id, emoji: " ", on: true }))).toBe("CommentRefused")
    expect(await tagOf(alex().mutation(fn.react, { comment: id, emoji: "👍".repeat(17), on: true }))).toBe("CommentRefused")
    const gone = await comment("deleted next")
    await t.run(async (ctx) => ctx.db.delete(gone as any))
    expect(await tagOf(alex().mutation(fn.react, { comment: gone, emoji: "👍", on: true }))).toBe("CommentNotFound")
  })

  test("takes off only their own reaction: another person's and an agent's with the same emoji stay", async () => {
    const id = await comment("x")
    const run = (await takeAt("answer"))!.run
    await sam().mutation(fn.react, { comment: id, emoji: "👀", on: true })
    await answerer().mutation(fn.commentReact, { run, comment: id, agent: "clanker", emoji: "👀", on: true })
    await alex().mutation(fn.react, { comment: id, emoji: "👀", on: true })
    await alex().mutation(fn.react, { comment: id, emoji: "👀", on: false })
    expect((await rows("workflowCommentReactions")).map((row: any) => row.by)).toEqual([{ kind: "person", account: "account-sam" }, { kind: "agent", agent: "clanker" }])
  })

  test("edits only their own comment, which records when", async () => {
    const id = await comment("before")
    expect(await tagOf(sam().mutation(fn.edit, { comment: id, text: "sam's words" }))).toBe("CommentRefused")
    expect(await tagOf(alex().mutation(fn.edit, { comment: id, text: "" }))).toBe("CommentRefused")
    await alex().mutation(fn.edit, { comment: id, text: "after" })
    const [row] = (await rows("workflowComments")) as any[]
    expect(row.text).toBe("after")
    expect(typeof row.editedAt).toBe("number")
  })

  test("may not edit an agent's reply", async () => {
    const root = await comment("root")
    const run = (await takeAt("answer"))!.run
    const { comment: reply } = await answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: done", key: "reply-1" })
    expect(await tagOf(alex().mutation(fn.edit, { comment: reply, text: "rewritten" }))).toBe("CommentRefused")
  })
})

describe("an organization that names no workflow to answer comments", () => {
  beforeEach(() => setUp(schema))

  test("stores a comment and a 👍, and makes no task", async () => {
    const { comment: id } = await alex().mutation(fn.unansweredAdd, { workflow: "skillRefinement", version: current, element: "step:verify", text: "x" })
    await alex().mutation(fn.unansweredReact, { comment: id, emoji: "👍", on: true })
    expect((await rows("workflowComments")).length).toBe(1)
    expect((await rows("workflowCommentReactions")).length).toBe(1)
    expect(await takeAt("answer")).toBeNull()
    expect(await takeAt("tally")).toBeNull()
  })

  test("lets no run read the comments", async () => {
    const run = await answeringRun()
    const id = await comment("x")
    expect(await tagOf(answerer().query(fn.unansweredGet, { run, comment: id }))).toBe("WorkerRefused")
  })
})

describe("a run of the answering workflow", () => {
  beforeEach(() => setUp(schema))

  test("reads a comment's conversation root first, with where it is, its version's graph, a link and the reactions", async () => {
    const root = await comment("root")
    const run = (await takeAt("answer"))!.run
    const reply = await comment("a member's reply", { conversation: root })
    await sam().mutation(fn.react, { comment: reply, emoji: "👍", on: true })
    const answer = await answerer().query(fn.commentGet, { run, comment: reply })
    const registered = await t.query(fn.workflow, { workflow: "commentAnswering" })
    expect(answer).toEqual({
      place: {
        workflow: "skillRefinement",
        version: current,
        element: "step:verify",
        link: `https://jive.sh/acme/workflows/skillRefinement?version=current&element=step:verify&comment=${reply}`,
        graph: null,
      },
      conversation: root,
      comment: { id: reply, author: { kind: "person", account: "account-alex" }, text: "a member's reply", createdAt: expect.any(Number), reactions: [{ emoji: "👍", by: { kind: "person", account: "account-sam" } }] },
      comments: [
        { id: root, author: { kind: "person", account: "account-alex" }, text: "root", createdAt: expect.any(Number), reactions: [] },
        { id: reply, author: { kind: "person", account: "account-alex" }, text: "a member's reply", createdAt: expect.any(Number), reactions: [{ emoji: "👍", by: { kind: "person", account: "account-sam" } }] },
      ],
    })
    const onInstalled = (await alex().mutation(fn.add, { workflow: "commentAnswering", version: current, element: "step:answer", text: "on an installed workflow" })).comment
    expect((await answerer().query(fn.commentGet, { run, comment: onInstalled })).place.graph).toEqual(registered.graph)
  })

  test("reads a proposal's graph as null when the organization keeps no proposals", async () => {
    const run = await answeringRun()
    const id = (await alex().mutation(fn.add, { workflow: "skillRefinement", version: proposal, element: "step:verify", text: "x" })).comment
    expect((await answerer().query(fn.commentGet, { run, comment: id })).place).toMatchObject({ version: proposal, graph: null })
  })

  test("replies once per key: the same key again answers the first reply and writes nothing, and no reply makes a task", async () => {
    const root = await comment("root")
    const run = (await takeAt("answer"))!.run
    const first = await answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: **Plan**", key: "plan-1" })
    expect(first.created).toBe(true)
    const again = await answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: a different text", key: "plan-1" })
    expect(again).toEqual({ comment: first.comment, created: false })
    const other = await answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: Done", key: "done-1" })
    expect(other.created).toBe(true)
    const stored = (await rows("workflowComments")) as any[]
    expect(stored.map((row) => row.text)).toEqual(["root", "🤖: **Plan**", "🤖: Done"])
    expect(stored[1]).toMatchObject({
      workflow: "skillRefinement", version: current, element: "step:verify", conversation: root, key: "plan-1",
      author: { kind: "agent", agent: "clanker", workflow: "commentAnswering", run },
    })
    expect(await takeAt("answer")).toBeNull()
  })

  test("is refused a reply to a reply, and a reply's agent name, key and text outside their limits", async () => {
    const root = await comment("root")
    const run = (await takeAt("answer"))!.run
    const { comment: reply } = await answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: hi", key: "k" })
    const call = (args: Record<string, unknown>) => tagOf(answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: x", key: "k2", ...args }))
    expect(await call({ conversation: reply })).toBe("CommentRefused")
    expect(await call({ agent: "Clanker" })).toBe("CommentRefused")
    expect(await call({ agent: "9lives" })).toBe("CommentRefused")
    expect(await call({ agent: "a".repeat(65) })).toBe("CommentRefused")
    expect(await call({ key: "" })).toBe("CommentRefused")
    expect(await call({ key: "k".repeat(201) })).toBe("CommentRefused")
    expect(await call({ text: "x".repeat(8001) })).toBe("CommentRefused")
    expect(await call({ agent: "a".repeat(64), key: "k".repeat(200), text: "x".repeat(8000) })).toBe("allowed")
  })

  test("puts an agent's reaction on and takes it off, once each, and a 👍 from it makes no task", async () => {
    const id = await comment("x")
    const run = (await takeAt("answer"))!.run
    await sam().mutation(fn.react, { comment: id, emoji: "👀", on: true })
    for (const _ of [1, 2]) await answerer().mutation(fn.commentReact, { run, comment: id, agent: "clanker", emoji: "👀", on: true })
    await answerer().mutation(fn.commentReact, { run, comment: id, agent: "clanker", emoji: "👍", on: true })
    expect((await rows("workflowCommentReactions")).length).toBe(3)
    expect(await takeAt("answer")).toBeNull()
    for (const _ of [1, 2]) await answerer().mutation(fn.commentReact, { run, comment: id, agent: "clanker", emoji: "👀", on: false })
    expect((await rows("workflowCommentReactions")).map((row: any) => ({ emoji: row.emoji, by: row.by }))).toEqual([
      { emoji: "👀", by: { kind: "person", account: "account-sam" } },
      { emoji: "👍", by: { kind: "agent", agent: "clanker" } },
    ])
    expect(await tagOf(answerer().mutation(fn.commentReact, { run, comment: id, agent: "clanker", emoji: "x".repeat(17), on: true }))).toBe("CommentRefused")
  })

  test("edits only a comment its own workflow's agent posted", async () => {
    const root = await comment("root")
    const run = (await takeAt("answer"))!.run
    const { comment: reply } = await answerer().mutation(fn.commentReply, { run, conversation: root, agent: "clanker", text: "🤖: Plan is approved, working on it...", key: "k" })
    await answerer().mutation(fn.commentEdit, { run, comment: reply, text: "🤖: Done in 3 minutes" })
    const edited = (await rows("workflowComments")).find((row: any) => row._id === reply) as any
    expect(edited.text).toBe("🤖: Done in 3 minutes")
    expect(typeof edited.editedAt).toBe("number")
    expect(await tagOf(answerer().mutation(fn.commentEdit, { run, comment: root, text: "rewriting alex" }))).toBe("CommentRefused")
    const foreign = await t.run(async (ctx) =>
      ctx.db.insert("workflowComments", {
        workflow: "skillRefinement", version: current, element: "step:verify", conversation: root as any,
        author: { kind: "agent", agent: "clanker", workflow: "reviewing", run: "run-elsewhere" }, text: "🤖: from another workflow", createdAt: 1, key: "foreign",
      }),
    )
    expect(await tagOf(answerer().mutation(fn.commentEdit, { run, comment: foreign, text: "rewritten" }))).toBe("CommentRefused")
  })
})

describe("a worker", () => {
  beforeEach(() => setUp(schema))

  test("is refused another device's run", async () => {
    const run = await answeringRun("device-1")
    const id = await comment("x")
    expect(await tagOf(answerer("device-2").query(fn.commentGet, { run, comment: id }))).toBe("RunNotYours")
    expect(await tagOf(answerer("device-2").mutation(fn.commentReply, { run, conversation: id, agent: "clanker", text: "🤖: x", key: "k" }))).toBe("RunNotYours")
    expect(await tagOf(answerer().query(fn.commentGet, { run: "no-such-run", comment: id }))).toBe("RunNotYours")
  })

  test("of another workflow is refused, though its step lists the comments", async () => {
    await t.mutation(fn.createTask, { workflow: "reviewing", fields: { name: "a review" } })
    const reviewer = t.withIdentity(worker(["reviewing"]))
    const { run } = await reviewer.mutation(fn.take, { steps: [{ workflow: "reviewing", step: "review" }], leaseMs: 60_000 })
    const id = await comment("x")
    expect(await tagOf(reviewer.query(fn.commentGet, { run, comment: id }))).toBe("WorkerRefused")
    expect(await tagOf(reviewer.mutation(fn.commentReply, { run, conversation: id, agent: "clanker", text: "🤖: x", key: "k" }))).toBe("WorkerRefused")
    expect(await tagOf(reviewer.mutation(fn.commentReact, { run, comment: id, agent: "clanker", emoji: "👀", on: true }))).toBe("WorkerRefused")
  })

  test("is refused for a step of the answering workflow that doesn't list the comments", async () => {
    const id = await comment("x")
    await t.mutation(fn.createTask, { workflow: "commentAnswering", event: "counted", fields: { source: "workflow-diagram", comment: id, event: "comment" } })
    const { run } = (await takeAt("tally"))!
    expect(await tagOf(answerer().query(fn.commentGet, { run, comment: id }))).toBe("WorkerRefused")
    expect(await tagOf(answerer().mutation(fn.commentEdit, { run, comment: id, text: "x" }))).toBe("WorkerRefused")
  })

  test("whose token is for adding feedback items is refused", async () => {
    const run = await answeringRun()
    const id = await comment("x")
    expect(await tagOf(t.withIdentity(worker(["commentAnswering"], "device-1", "intake")).query(fn.commentGet, { run, comment: id }))).toBe("WorkerRefused")
  })
})

describe("a proposal's graph, where the organization keeps proposals", () => {
  beforeEach(() => setUp(schemaWithProposals as typeof schema))

  test("is the proposal row's graph, or null when no row is that workflow and ref", async () => {
    const run = await answeringRun()
    // Any valid graph stands in for a proposed one: `workflowProposals` checks it with the platform's `graphValidator`.
    const graph = reviewing.graph
    const row = (workflow: string, ref: string, proposed: unknown) => ({ workflow, ref, title: ref, source: "a test", graph: proposed, createdAt: 1, updatedAt: 1 })
    await t.run(async (ctx) => {
      await ctx.db.insert("workflowProposals" as any, row("skillRefinement", "pull/12", graph))
      await ctx.db.insert("workflowProposals" as any, row("otherWorkflow", "pull/13", commentAnswering.graph))
    })
    const on = async (version: unknown) =>
      (await answerer().query(fn.commentGet, { run, comment: (await alex().mutation(fn.add, { workflow: "skillRefinement", version, element: "step:verify", text: "x" })).comment })).place.graph
    expect(await on(proposal)).toEqual(graph)
    expect(await on({ kind: "proposal", ref: "pull/13" })).toBeNull()
  })
})
