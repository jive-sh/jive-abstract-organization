import {
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type DocumentByName,
  type GenericDatabaseReader,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { ConvexError, v, type GenericId } from "convex/values";
import { Array, Equal, Option, Order, Record, Schema } from "effect";
import { resolvePersonCaller } from "../callers";
import type { SessionSyncAuthCtx } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthCtx, type TeamAuthSettings, type TeamModel } from "../teams/index";
import type { proposalTables } from "../workflows/proposals";
import { workerChecks, type WorkerModel, type WorkerRun } from "../worker-access/checks";
import { servicesOfStep } from "../worker-access/registered";
import type { Reference } from "../worker-access/settings";
import { isThumbsUp, refuseAgentName, refuseCommentText, refuseElementKey, refuseEmoji, refuseReplyKey, refuseVersion, refuseWorkflowName } from "./checks";
import { type commentTables, type Reactor, type WorkflowVersion, workflowVersionValidator } from "./tables";

/**
 * The service key a step lists in `access.services` to use the comments (`@jive-sh/workflow-platform`'s
 * `WorkflowComments`, whose tag is made with this name); the registered graph keeps each service by its key.
 */
export const WORKFLOW_COMMENTS_SERVICE = "WorkflowComments";

/** The event of the workflow that answers comments which a comment's task starts at: its `task` event, as a feedback item's does. */
export const COMMENT_TASK_EVENT = "task";

/** The fields of the task a person's comment or 👍 makes in the workflow that answers comments. */
export interface CommentTaskFields {
  readonly source: "workflow-diagram";
  readonly comment: string;
  readonly event: "comment" | "reaction";
}

export interface WorkflowCommentsInput {
  /** The Jive organization whose server this is. */
  readonly organization: string;
  /** The organization's own workflow functions (`workflowFunctions`), as its app's generated `internal` names them. */
  readonly workflows: {
    readonly createTask: Reference<"mutation">;
    readonly workflow: Reference<"query">;
  };
  /** The installed workflow whose runs answer comments, and in which a person's comment or 👍 makes a task. With none, none is made, and no run reads a comment. */
  readonly maybeAnsweredBy: Option.Option<string>;
  /** Where a person opens a comment: the organization's page for that workflow, version and element. */
  readonly linkOf: (input: {
    readonly organization: string;
    readonly workflow: string;
    readonly version: WorkflowVersion;
    readonly element: string;
    readonly comment: string;
  }) => string;
}

type CommentTables = DataModelFromSchemaDefinition<SchemaDefinition<typeof commentTables, true>>;
type ProposalTables = DataModelFromSchemaDefinition<SchemaDefinition<typeof proposalTables, true>>;
/** The comments, what the workers' checks read, team memberships, and the proposals, whose table an organization's schema may leave out. */
type CommentModel = CommentTables & WorkerModel & ProposalTables & TeamModel;
type Comment = DocumentByName<CommentModel, "workflowComments">;
interface Reader {
  readonly db: GenericDatabaseReader<CommentModel>;
}
const query: QueryBuilder<CommentModel, "public"> = queryGeneric;
const mutation: MutationBuilder<CommentModel, "public"> = mutationGeneric;

const refusal = (tag: string, message: string) => new ConvexError({ tag, message });
const refuse = (message: string) => refusal("CommentRefused", message);

/** The proposal a version is, or none for the installed one. */
const findProposalRef = (version: WorkflowVersion): Option.Option<string> => (version.kind === "proposal" ? Option.some(version.ref) : Option.none());
const isSameVersion = (one: WorkflowVersion, other: WorkflowVersion): boolean => Equal.equals(findProposalRef(one), findProposalRef(other));
const isSameReactor = (one: Reactor, other: Reactor): boolean =>
  one.kind === "person" ? other.kind === "person" && one.account === other.account : other.kind === "agent" && one.agent === other.agent;

const oldestFirst = Order.mapInput(Order.Number, ({ _creationTime }: { readonly _creationTime: number }) => _creationTime);

/** What a call to the internal `workflow` says when the workflow isn't installed any more. */
const isNotRegistered = Schema.is(Schema.Struct({ data: Schema.Struct({ tag: Schema.Literal("WorkflowNotRegistered") }) }));
const Registered = Schema.Struct({ graph: Schema.Unknown });

/** What is stored of a comment that begins a conversation. */
const NO_CONVERSATION = Schema.encodeSync(Schema.Struct({ conversation: Schema.OptionFromNullOr(Schema.Never) }))({ conversation: Option.none() });

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

const commentOf = async ({ db }: Reader, comment: GenericId<"workflowComments">): Promise<Comment> =>
  Option.getOrThrowWith(Option.fromNullOr(await db.get(comment)), () => refusal("CommentNotFound", "there is no such comment"));
/** A conversation's first comment, which a reply names. */
const rootOf = async (ctx: Reader, conversation: GenericId<"workflowComments">): Promise<Comment> => {
  const root = await commentOf(ctx, conversation);
  if (Option.isSome(Option.fromNullOr(root.conversation))) throw refuse("a reply names its conversation's first comment");
  return root;
};

/** A comment as both callers read it, with its reactions in the order they were put on. */
const viewOf = async ({ db }: Reader, comment: Comment) => {
  const { _id, author, text, createdAt } = comment;
  const reactions = await db
    .query("workflowCommentReactions")
    .withIndex("by_comment_emoji", (q) => q.eq("comment", _id))
    .collect();
  return {
    id: _id,
    author,
    text,
    createdAt,
    ...Record.getSomes({ editedAt: Option.fromUndefinedOr(comment.editedAt) }),
    reactions: Array.sort(reactions, oldestFirst).map(({ emoji, by }) => ({ emoji, by })),
  };
};

/** Puts a reaction on, or takes it off; returns whether it newly went on. Doing either twice changes nothing. */
const setReaction = async (
  ctx: GenericMutationCtx<CommentModel>,
  { comment, emoji, by, on }: { readonly comment: GenericId<"workflowComments">; readonly emoji: string; readonly by: Reactor; readonly on: boolean },
): Promise<boolean> => {
  refuseEmoji(emoji);
  await commentOf(ctx, comment);
  const reactions = await ctx.db
    .query("workflowCommentReactions")
    .withIndex("by_comment_emoji", (q) => q.eq("comment", comment).eq("emoji", emoji))
    .collect();
  const maybeOwn = Array.findFirst(reactions, (reaction) => isSameReactor(reaction.by, by));
  if (on && Option.isNone(maybeOwn)) await ctx.db.insert("workflowCommentReactions", { comment, emoji, by, createdAt: Date.now() });
  if (!on && Option.isSome(maybeOwn)) await ctx.db.delete(maybeOwn.value._id);
  return on && Option.isNone(maybeOwn);
};

/**
 * The comments people leave on the elements of a workflow's diagram, and the functions over them. Members (a person's
 * token from Jive's server, owner or member) list, add, react to and edit their own comments; a comment or a newly put 👍
 * makes a task in `maybeAnsweredBy` in the same transaction. The steps of that workflow that list `WorkflowComments` read a
 * conversation and post, react and edit as named agents, with a worker's token for a run their device took. Each row is
 * written only by the person or agent it names.
 */
export const workflowCommentFunctions = (
  { organization, workflows, maybeAnsweredBy, linkOf }: WorkflowCommentsInput,
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) => {
  const { worker, ownRun } = workerChecks({ organization, teams });

  const person = async (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken?: string): Promise<string> => {
    const answer = await resolvePersonCaller(ctx, {
      organization,
      maybeSessionToken: Option.fromUndefinedOr(sessionToken),
    });
    if (answer.status !== "allowed") {
      throw refusal("CommentAccessRefused", "Only a member of this organization may read or write its workflow comments.");
    }
    const allowed = await authorizePersonCapability(ctx, {
      organization,
      person: answer.caller,
      teams,
      capability: "workflows:comment",
      ownerOnlyFallback: false,
    });
    if (!allowed) {
      throw refusal("CommentAccessRefused", "Only an authorized member of this organization may read or write its workflow comments.");
    }
    return answer.caller.account;
  };

  /**
   * The run a worker's call is made as, when all three hold: this device took it, it is a run of `maybeAnsweredBy`, and its
   * step lists `WorkflowComments` in the graph the workflow registered.
   */
  const commentingRun = async (
    ctx: Pick<GenericQueryCtx<CommentModel>, "auth" | "db" | "runQuery">,
    run: string,
    sessionToken?: string,
  ): Promise<WorkerRun> => {
    const own = await ownRun(ctx, await worker(ctx, "work", Option.fromUndefinedOr(sessionToken)), run);
    const { workflow, step } = own;
    if (!Option.contains(maybeAnsweredBy, workflow))
      throw refusal("WorkerRefused", `only runs of the workflow that answers comments may use them, and ${workflow} isn't it`);
    if (!servicesOfStep(await ctx.runQuery(workflows.workflow, { workflow }), step).includes(WORKFLOW_COMMENTS_SERVICE)) {
      throw refusal("WorkerRefused", `step ${step} of ${workflow} doesn't list ${WORKFLOW_COMMENTS_SERVICE} in its access`);
    }
    return own;
  };

  const createAnsweringTask = async (ctx: GenericMutationCtx<CommentModel>, asked: Pick<CommentTaskFields, "comment" | "event">): Promise<void> => {
    if (Option.isNone(maybeAnsweredBy)) return;
    const fields: CommentTaskFields = { source: "workflow-diagram", ...asked };
    await ctx.runMutation(workflows.createTask, { workflow: maybeAnsweredBy.value, event: COMMENT_TASK_EVENT, fields });
  };

  /** The graph the installed workflow registered. A comment outlives its workflow: one uninstalled since has none. */
  const findRegisteredGraph = async (ctx: Pick<GenericQueryCtx<CommentModel>, "runQuery">, workflow: string): Promise<Option.Option<unknown>> => {
    try {
      return Option.map(Schema.decodeUnknownOption(Registered)(await ctx.runQuery(workflows.workflow, { workflow })), ({ graph }) => graph);
    } catch (error) {
      if (isNotRegistered(error)) return Option.none();
      throw error;
    }
  };
  /**
   * The graph of a proposal. `workflowProposals` is `proposalTables`', which an organization's schema may leave out, and
   * then its index doesn't exist; read without the index, which works either way. A proposal per open branch or pull
   * request is a few rows.
   */
  const findProposedGraph = async ({ db }: Reader, { workflow, ref }: { readonly workflow: string; readonly ref: string }): Promise<Option.Option<unknown>> => {
    const maybeProposal = Option.fromNullOr(
      await db
        .query("workflowProposals")
        .filter((q) => q.and(q.eq(q.field("workflow"), workflow), q.eq(q.field("ref"), ref)))
        .first(),
    );
    return Option.map(maybeProposal, ({ graph }) => graph);
  };
  /** The graph of the version a comment is on, for the agent to read the element, or none where there is none any more. */
  const findGraph = (ctx: Pick<GenericQueryCtx<CommentModel>, "db" | "runQuery">, { workflow, version }: Pick<Comment, "workflow" | "version">) =>
    Option.match(findProposalRef(version), { onNone: () => findRegisteredGraph(ctx, workflow), onSome: (ref) => findProposedGraph(ctx, { workflow, ref }) });

  return {
    /** Each element's conversations on one version of a workflow, each with its comments root first and their reactions, oldest first. */
    list: query({
      args: { workflow: v.string(), version: workflowVersionValidator, sessionToken: v.optional(v.string()) },
      handler: async (ctx, { workflow, version, sessionToken }) => {
        await person(ctx, sessionToken);
        const rows = await ctx.db
          .query("workflowComments")
          .withIndex("by_place", (q) => {
            const ofKind = q.eq("workflow", workflow).eq("version.kind", version.kind);
            // Only a proposal has a ref: the installed version is all there is of its kind.
            return Option.match(findProposalRef(version), { onNone: () => ofKind, onSome: (ref) => ofKind.eq("version.ref", ref) });
          })
          .collect();
        const views = await Promise.all(Array.sort(rows, oldestFirst).map(async (row) => ({ row, comment: await viewOf(ctx, row) })));
        const roots = views.filter(({ row }) => Option.isNone(Option.fromNullOr(row.conversation)));
        const conversationOf = (conversation: GenericId<"workflowComments">) => ({
          conversation,
          comments: views
            .filter(({ row }) => row._id === conversation || Option.contains(Option.fromNullOr(row.conversation), conversation))
            .map(({ comment }) => comment),
        });
        return Array.dedupe(roots.map(({ row }) => row.element)).map((element) => ({
          element,
          conversations: roots.filter(({ row }) => row.element === element).map(({ row }) => conversationOf(row._id)),
        }));
      },
    }),
    /**
     * Adds the person's comment: a new conversation on an element, or a reply in one, whose root must be on the same
     * workflow, version and element. With `maybeAnsweredBy`, it makes the task in the same transaction, so a comment is never
     * stored without reaching the workflow that answers it.
     */
    add: mutation({
      args: {
        workflow: v.string(),
        version: workflowVersionValidator,
        element: v.string(),
        conversation: v.optional(v.id("workflowComments")),
        text: v.string(),
        sessionToken: v.optional(v.string()),
      },
      handler: async (ctx, args) => {
        const { workflow, version, element, text, sessionToken } = args;
        const account = await person(ctx, sessionToken);
        refuseWorkflowName(workflow);
        refuseVersion(version);
        refuseElementKey(element);
        refuseCommentText(text);
        const maybeConversation = Option.fromUndefinedOr(args.conversation);
        if (Option.isSome(maybeConversation)) {
          const root = await rootOf(ctx, maybeConversation.value);
          if (root.workflow !== workflow || !isSameVersion(root.version, version) || root.element !== element)
            throw refuse("a reply is on the same workflow, version and element as its conversation");
        }
        const comment = await ctx.db.insert("workflowComments", {
          workflow,
          version,
          element,
          ...Option.match(maybeConversation, { onNone: () => NO_CONVERSATION, onSome: (conversation) => ({ conversation }) }),
          author: { kind: "person", account },
          text,
          createdAt: Date.now(),
        });
        await createAnsweringTask(ctx, { comment, event: "comment" });
        return { comment };
      },
    }),
    /** Puts the person's own reaction on a comment or takes it off. A 👍 newly put on makes a task, with `maybeAnsweredBy`, in the same transaction. */
    react: mutation({
      args: { comment: v.id("workflowComments"), emoji: v.string(), on: v.boolean(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { comment, emoji, on, sessionToken }) => {
        const account = await person(ctx, sessionToken);
        const isNew = await setReaction(ctx, { comment, emoji, by: { kind: "person", account }, on });
        if (isNew && isThumbsUp(emoji)) await createAnsweringTask(ctx, { comment, event: "reaction" });
        return answerNull();
      },
    }),
    /** Replaces the text of the person's own comment. */
    edit: mutation({
      args: { comment: v.id("workflowComments"), text: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { comment, text, sessionToken }) => {
        const account = await person(ctx, sessionToken);
        const { author } = await commentOf(ctx, comment);
        if (author.kind !== "person" || author.account !== account) throw refuse("only a comment's author may edit it");
        refuseCommentText(text);
        await ctx.db.patch(comment, { text, editedAt: Date.now() });
        return answerNull();
      },
    }),

    // Worker functions: a run of `maybeAnsweredBy` whose step lists `WorkflowComments`, on the device that took it.

    /** One comment, where it is (with its version's graph and a link a person opens), and its whole conversation, root first. */
    commentGet: query({
      args: { run: v.string(), comment: v.id("workflowComments"), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { run, comment, sessionToken }) => {
        await commentingRun(ctx, run, sessionToken);
        const row = await commentOf(ctx, comment);
        const maybeConversation = Option.fromNullOr(row.conversation);
        const root = Option.isSome(maybeConversation) ? await commentOf(ctx, maybeConversation.value) : row;
        const replies = await ctx.db
          .query("workflowComments")
          .withIndex("by_conversation_key", (q) => q.eq("conversation", root._id))
          .collect();
        const comments = await Promise.all([root, ...Array.sort(replies, oldestFirst)].map((one) => viewOf(ctx, one)));
        const { workflow, version, element } = root;
        return {
          place: {
            workflow,
            version,
            element,
            link: linkOf({ organization, workflow, version, element, comment }),
            graph: Option.getOrNull(await findGraph(ctx, root)),
          },
          conversation: root._id,
          comment: await viewOf(ctx, row),
          comments,
        };
      },
    }),
    /** Puts the agent's reaction on a comment or takes it off. An agent's reaction never makes a task. */
    commentReact: mutation({
      args: { run: v.string(), comment: v.id("workflowComments"), agent: v.string(), emoji: v.string(), on: v.boolean(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { run, comment, agent, emoji, on, sessionToken }) => {
        await commentingRun(ctx, run, sessionToken);
        refuseAgentName(agent);
        await setReaction(ctx, { comment, emoji, by: { kind: "agent", agent }, on });
        return answerNull();
      },
    }),
    /**
     * Posts the agent's reply in a conversation once: the same `key` in the same conversation answers the reply already
     * posted, with `created: false`, and writes nothing. An agent's post never makes a task: it is not new work.
     */
    commentReply: mutation({
      args: { run: v.string(), conversation: v.id("workflowComments"), agent: v.string(), text: v.string(), key: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { run, conversation, agent, text, key, sessionToken }) => {
        const { workflow: ownWorkflow } = await commentingRun(ctx, run, sessionToken);
        refuseAgentName(agent);
        refuseReplyKey(key);
        refuseCommentText(text);
        const { workflow, version, element } = await rootOf(ctx, conversation);
        const maybeEarlier = Option.fromNullOr(
          await ctx.db
            .query("workflowComments")
            .withIndex("by_conversation_key", (q) => q.eq("conversation", conversation).eq("key", key))
            .first(),
        );
        if (Option.isSome(maybeEarlier)) return { comment: maybeEarlier.value._id, created: false };
        const author = { kind: "agent" as const, agent, workflow: ownWorkflow, run };
        const comment = await ctx.db.insert("workflowComments", { workflow, version, element, conversation, author, text, createdAt: Date.now(), key });
        return { comment, created: true };
      },
    }),
    /** Replaces the text of a comment an agent of the run's own workflow posted; any other comment is refused. */
    commentEdit: mutation({
      args: { run: v.string(), comment: v.id("workflowComments"), text: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { run, comment, text, sessionToken }) => {
        const own = await commentingRun(ctx, run, sessionToken);
        const { author } = await commentOf(ctx, comment);
        if (author.kind !== "agent" || author.workflow !== own.workflow) throw refuse("a run edits only comments its own workflow's agents posted");
        refuseCommentText(text);
        await ctx.db.patch(comment, { text, editedAt: Date.now() });
        return answerNull();
      },
    }),
  };
};
