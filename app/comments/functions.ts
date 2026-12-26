import { type Auth, type FunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { ConvexError, v } from "convex/values"
import { Option } from "effect"
import { callerOf } from "../callers"
import { workerChecks, type WorkerRun } from "../worker-access/checks"
import { refuseAgentName, refuseCommentText, refuseElementKey, refuseEmoji, refuseReplyKey, refuseVersion, isThumbsUp } from "./checks"
import { type CommentAuthor, type Reactor, type WorkflowVersion, workflowVersionValidator } from "./tables"

/**
 * The service key a step lists in `access.services` to use the comments (`@jive-sh/workflow-platform`'s
 * `WorkflowComments`, whose tag is made with this name); the registered graph keeps each service by its key.
 */
export const WORKFLOW_COMMENTS_SERVICE = "WorkflowComments"

/** The event of the workflow that answers comments which a comment's task starts at: its `task` event, as a feedback item's does. */
export const COMMENT_TASK_EVENT = "task"

/** The fields of the task a person's comment or 👍 makes in the workflow that answers comments. */
export interface CommentTaskFields {
  readonly source: "workflow-diagram"
  readonly comment: string
  readonly event: "comment" | "reaction"
}

export interface WorkflowCommentsInput {
  /** The Jive organization whose server this is. */
  readonly organization: string
  /** The organization's own workflow functions (`workflowFunctions`), as its app's generated `internal` names them. */
  readonly workflows: {
    readonly createTask: FunctionReference<"mutation", "internal", any, any>
    readonly workflow: FunctionReference<"query", "internal", any, any>
  }
  /** The installed workflow whose runs answer comments, and in which a person's comment or 👍 makes a task; absent, none is made. */
  readonly answeredBy?: string
  /** Where a person opens a comment: the organization's page for that workflow, version and element. */
  readonly linkOf: (input: { readonly organization: string; readonly workflow: string; readonly version: WorkflowVersion; readonly element: string; readonly comment: string }) => string
}

type CommentRow = {
  readonly _id: string
  readonly _creationTime: number
  readonly workflow: string
  readonly version: WorkflowVersion
  readonly element: string
  readonly conversation: string | null
  readonly author: CommentAuthor
  readonly text: string
  readonly createdAt: number
  readonly editedAt?: number
  readonly key?: string
}

type ReactionRow = { readonly _id: string; readonly comment: string; readonly emoji: string; readonly by: Reactor }

type WorkerCtx = { readonly db: any; readonly auth: Auth }
type Ctx = WorkerCtx & { readonly runQuery: any; readonly runMutation: any }

const refuse = (tag: string, message: string): never => {
  throw new ConvexError({ tag, message })
}

const sameVersion = (a: WorkflowVersion, b: WorkflowVersion): boolean => a.kind === b.kind && (a.kind === "current" || (b.kind === "proposal" && a.ref === b.ref))

const sameReactor = (a: Reactor, b: Reactor): boolean =>
  a.kind === "person" ? b.kind === "person" && a.account === b.account : b.kind === "agent" && a.agent === b.agent

const oldestFirst = (a: CommentRow, b: CommentRow): number => a._creationTime - b._creationTime

/**
 * The comments people leave on the elements of a workflow's diagram, and the functions over them. Members (a person's
 * token from Jive's server, owner or member) list, add, react to and edit their own comments; a comment or a newly put 👍
 * makes a task in `answeredBy` in the same transaction. The steps of `answeredBy` that list `WorkflowComments` read a
 * conversation and post, react and edit as named agents, with a worker's token for a run their device took. Each row is
 * written only by the person or agent it names.
 */
export const workflowCommentFunctions = (input: WorkflowCommentsInput) => {
  const { organization, workflows, answeredBy } = input
  const { worker, ownRun } = workerChecks({ organization })

  const person = async (ctx: WorkerCtx): Promise<string> => {
    const answer = callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization, maybeGithubOwnerId: Option.none(), now: Date.now(), pipelineIdentities: [] })
    if (answer.status !== "allowed" || answer.caller.kind !== "person") return refuse("CommentAccessRefused", "Only a member of this organization may read or write its workflow comments.")
    return answer.caller.account
  }

  /**
   * The run a worker's call is made as, when all three hold: this device took it, it is a run of `answeredBy`, and its
   * step lists `WorkflowComments` in the graph the workflow registered.
   */
  const commentingRun = async (ctx: Ctx, run: string): Promise<WorkerRun> => {
    const row = await ownRun(ctx, await worker(ctx, "work"), run)
    if (answeredBy === undefined || row.workflow !== answeredBy) return refuse("WorkerRefused", `only runs of the workflow that answers comments may use them, and ${row.workflow} isn't it`)
    const registered = await ctx.runQuery(workflows.workflow, { workflow: row.workflow })
    const services: ReadonlyArray<string> = registered?.graph?.steps?.find((step: { id: string }) => step.id === row.step)?.access?.services ?? []
    if (!services.includes(WORKFLOW_COMMENTS_SERVICE)) return refuse("WorkerRefused", `step ${row.step} of ${row.workflow} doesn't list ${WORKFLOW_COMMENTS_SERVICE} in its access`)
    return row
  }

  const commentOf = async (ctx: WorkerCtx, comment: string): Promise<CommentRow> => {
    const row = (await ctx.db.get(comment)) as CommentRow | null
    return row === null ? refuse("CommentNotFound", "there is no such comment") : row
  }

  const reactionsOf = async (ctx: WorkerCtx, comment: string): Promise<ReadonlyArray<ReactionRow>> =>
    ctx.db.query("workflowCommentReactions").withIndex("by_comment_emoji", (q: any) => q.eq("comment", comment)).collect()

  /** A comment as both callers read it, with its reactions in the order they were put on. */
  const viewOf = async (ctx: WorkerCtx, row: CommentRow) => ({
    id: row._id,
    author: row.author,
    text: row.text,
    createdAt: row.createdAt,
    ...(row.editedAt !== undefined ? { editedAt: row.editedAt } : {}),
    reactions: [...(await reactionsOf(ctx, row._id))].sort((a: any, b: any) => a._creationTime - b._creationTime).map((reaction) => ({ emoji: reaction.emoji, by: reaction.by })),
  })

  /** Puts a reaction on, or takes it off; returns whether it newly went on. Doing either twice changes nothing. */
  const setReaction = async (ctx: WorkerCtx, input: { readonly comment: string; readonly emoji: string; readonly by: Reactor; readonly on: boolean }): Promise<boolean> => {
    refuseEmoji(input.emoji)
    await commentOf(ctx, input.comment)
    const rows: ReadonlyArray<ReactionRow> = await ctx.db
      .query("workflowCommentReactions")
      .withIndex("by_comment_emoji", (q: any) => q.eq("comment", input.comment).eq("emoji", input.emoji))
      .collect()
    const mine = rows.find((row) => sameReactor(row.by, input.by))
    if (input.on && mine === undefined) {
      await ctx.db.insert("workflowCommentReactions", { comment: input.comment, emoji: input.emoji, by: input.by, createdAt: Date.now() })
      return true
    }
    if (!input.on && mine !== undefined) await ctx.db.delete(mine._id)
    return false
  }

  const createAnsweringTask = async (ctx: Ctx, fields: CommentTaskFields): Promise<void> => {
    if (answeredBy === undefined) return
    await ctx.runMutation(workflows.createTask, { workflow: answeredBy, event: COMMENT_TASK_EVENT, fields })
  }

  /**
   * The graph of the version a comment is on, for the agent to read the element: the registered graph for the current
   * version, the `graph` of the `workflowProposals` row `{ workflow, ref }` for a proposal, or null when neither exists.
   */
  const graphOf = async (ctx: Ctx, place: { readonly workflow: string; readonly version: WorkflowVersion }): Promise<unknown> => {
    if (place.version.kind === "current") {
      try {
        const registered = await ctx.runQuery(workflows.workflow, { workflow: place.workflow })
        return registered?.graph ?? null
      } catch (error) {
        // A comment outlives its workflow: one uninstalled since has no graph.
        if ((error as { readonly data?: { readonly tag?: unknown } }).data?.tag === "WorkflowNotRegistered") return null
        throw error
      }
    }
    const ref = place.version.ref
    // `workflowProposals` is `proposalTables`', which an organization's schema may leave out, and then its index doesn't
    // exist; read without the index, which works either way. A proposal per open branch or pull request is a few rows.
    const proposal = await ctx.db
      .query("workflowProposals")
      .filter((q: any) => q.and(q.eq(q.field("workflow"), place.workflow), q.eq(q.field("ref"), ref)))
      .first()
    return proposal?.graph ?? null
  }

  return {
    /** Each element's conversations on one version of a workflow, each with its comments root first and their reactions, oldest first. */
    list: queryGeneric({
      args: { workflow: v.string(), version: workflowVersionValidator },
      handler: async (ctx: any, args) => {
        await person(ctx)
        const rows: ReadonlyArray<CommentRow> = await ctx.db
          .query("workflowComments")
          .withIndex("by_place", (q: any) =>
            q.eq("workflow", args.workflow).eq("version.kind", args.version.kind).eq("version.ref", args.version.kind === "proposal" ? args.version.ref : undefined),
          )
          .collect()
        const sorted = [...rows].sort(oldestFirst)
        const elements: Array<{ element: string; conversations: Array<{ conversation: string; comments: Array<Awaited<ReturnType<typeof viewOf>>> }> }> = []
        const conversations = new Map<string, Array<Awaited<ReturnType<typeof viewOf>>>>()
        for (const row of sorted.filter((one) => one.conversation === null)) {
          const comments = [await viewOf(ctx, row)]
          conversations.set(row._id, comments)
          const element = elements.find((one) => one.element === row.element)
          if (element === undefined) elements.push({ element: row.element, conversations: [{ conversation: row._id, comments }] })
          else element.conversations.push({ conversation: row._id, comments })
        }
        for (const row of sorted.filter((one) => one.conversation !== null)) conversations.get(row.conversation!)?.push(await viewOf(ctx, row))
        return elements
      },
    }),
    /**
     * Adds the person's comment: a new conversation on an element, or a reply in one, whose root must be on the same
     * workflow, version and element. With `answeredBy`, it makes the task in the same transaction, so a comment is never
     * stored without reaching the workflow that answers it.
     */
    add: mutationGeneric({
      args: { workflow: v.string(), version: workflowVersionValidator, element: v.string(), conversation: v.optional(v.id("workflowComments")), text: v.string() },
      handler: async (ctx: any, args) => {
        const account = await person(ctx)
        if (args.workflow.length === 0 || args.workflow.length > 200) refuse("CommentRefused", "a workflow's name is 1 to 200 characters")
        refuseVersion(args.version)
        refuseElementKey(args.element)
        refuseCommentText(args.text)
        if (args.conversation !== undefined) {
          const root = await commentOf(ctx, args.conversation)
          if (root.conversation !== null) refuse("CommentRefused", "a reply names its conversation's first comment")
          if (root.workflow !== args.workflow || !sameVersion(root.version, args.version) || root.element !== args.element) refuse("CommentRefused", "a reply is on the same workflow, version and element as its conversation")
        }
        const comment: string = await ctx.db.insert("workflowComments", {
          workflow: args.workflow,
          version: args.version,
          element: args.element,
          conversation: args.conversation ?? null,
          author: { kind: "person", account },
          text: args.text,
          createdAt: Date.now(),
        })
        await createAnsweringTask(ctx, { source: "workflow-diagram", comment, event: "comment" })
        return { comment }
      },
    }),
    /** Puts the person's own reaction on a comment or takes it off. A 👍 newly put on makes a task, with `answeredBy`, in the same transaction. */
    react: mutationGeneric({
      args: { comment: v.id("workflowComments"), emoji: v.string(), on: v.boolean() },
      handler: async (ctx: any, args) => {
        const account = await person(ctx)
        const added = await setReaction(ctx, { comment: args.comment, emoji: args.emoji, by: { kind: "person", account }, on: args.on })
        if (added && isThumbsUp(args.emoji)) await createAnsweringTask(ctx, { source: "workflow-diagram", comment: args.comment, event: "reaction" })
        return null
      },
    }),
    /** Replaces the text of the person's own comment. */
    edit: mutationGeneric({
      args: { comment: v.id("workflowComments"), text: v.string() },
      handler: async (ctx: any, args) => {
        const account = await person(ctx)
        const row = await commentOf(ctx, args.comment)
        if (row.author.kind !== "person" || row.author.account !== account) refuse("CommentRefused", "only a comment's author may edit it")
        refuseCommentText(args.text)
        await ctx.db.patch(args.comment, { text: args.text, editedAt: Date.now() })
        return null
      },
    }),

    // Worker functions: a run of `answeredBy` whose step lists `WorkflowComments`, on the device that took it.

    /** One comment, where it is (with its version's graph and a link a person opens), and its whole conversation, root first. */
    commentGet: queryGeneric({
      args: { run: v.string(), comment: v.id("workflowComments") },
      handler: async (ctx: any, args) => {
        await commentingRun(ctx, args.run)
        const row = await commentOf(ctx, args.comment)
        const rootId = row.conversation ?? row._id
        const root = row.conversation === null ? row : await commentOf(ctx, row.conversation)
        const replies: ReadonlyArray<CommentRow> = await ctx.db.query("workflowComments").withIndex("by_conversation_key", (q: any) => q.eq("conversation", rootId)).collect()
        const comments = []
        for (const one of [root, ...[...replies].sort(oldestFirst)]) comments.push(await viewOf(ctx, one))
        return {
          place: {
            workflow: root.workflow,
            version: root.version,
            element: root.element,
            link: input.linkOf({ organization, workflow: root.workflow, version: root.version, element: root.element, comment: row._id }),
            graph: await graphOf(ctx, root),
          },
          conversation: rootId,
          comment: await viewOf(ctx, row),
          comments,
        }
      },
    }),
    /** Puts the agent's reaction on a comment or takes it off. An agent's reaction never makes a task. */
    commentReact: mutationGeneric({
      args: { run: v.string(), comment: v.id("workflowComments"), agent: v.string(), emoji: v.string(), on: v.boolean() },
      handler: async (ctx: any, args) => {
        await commentingRun(ctx, args.run)
        refuseAgentName(args.agent)
        await setReaction(ctx, { comment: args.comment, emoji: args.emoji, by: { kind: "agent", agent: args.agent }, on: args.on })
        return null
      },
    }),
    /**
     * Posts the agent's reply in a conversation once: the same `key` in the same conversation answers the reply already
     * posted, with `created: false`, and writes nothing. An agent's post never makes a task: it is not new work.
     */
    commentReply: mutationGeneric({
      args: { run: v.string(), conversation: v.id("workflowComments"), agent: v.string(), text: v.string(), key: v.string() },
      handler: async (ctx: any, args) => {
        const run = await commentingRun(ctx, args.run)
        refuseAgentName(args.agent)
        refuseReplyKey(args.key)
        refuseCommentText(args.text)
        const root = await commentOf(ctx, args.conversation)
        if (root.conversation !== null) refuse("CommentRefused", "a reply names its conversation's first comment")
        const earlier = await ctx.db
          .query("workflowComments")
          .withIndex("by_conversation_key", (q: any) => q.eq("conversation", args.conversation).eq("key", args.key))
          .first()
        if (earlier !== null) return { comment: earlier._id as string, created: false }
        const comment: string = await ctx.db.insert("workflowComments", {
          workflow: root.workflow,
          version: root.version,
          element: root.element,
          conversation: args.conversation,
          author: { kind: "agent", agent: args.agent, workflow: run.workflow, run: args.run },
          text: args.text,
          createdAt: Date.now(),
          key: args.key,
        })
        return { comment, created: true }
      },
    }),
    /** Replaces the text of a comment an agent of the run's own workflow posted; any other comment is refused. */
    commentEdit: mutationGeneric({
      args: { run: v.string(), comment: v.id("workflowComments"), text: v.string() },
      handler: async (ctx: any, args) => {
        const run = await commentingRun(ctx, args.run)
        const row = await commentOf(ctx, args.comment)
        if (row.author.kind !== "agent" || row.author.workflow !== run.workflow) refuse("CommentRefused", "a run edits only comments its own workflow's agents posted")
        refuseCommentText(args.text)
        await ctx.db.patch(args.comment, { text: args.text, editedAt: Date.now() })
        return null
      },
    }),
  }
}
