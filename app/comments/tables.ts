import { defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

/** Which version of a workflow a comment is on: the installed one, or a proposal by its ref (a row of `workflowProposals`). */
export const workflowVersionValidator = v.union(v.object({ kind: v.literal("current") }), v.object({ kind: v.literal("proposal"), ref: v.string() }));
export type WorkflowVersion = Infer<typeof workflowVersionValidator>;

/** Who wrote a comment: a member of the organization, or an agent posting from one run of a workflow. */
export const commentAuthorValidator = v.union(
  v.object({ kind: v.literal("person"), account: v.string() }),
  v.object({ kind: v.literal("agent"), agent: v.string(), workflow: v.string(), run: v.string() }),
);
export type CommentAuthor = Infer<typeof commentAuthorValidator>;

/** Who put a reaction on: a member, or an agent by its name. */
export const reactorValidator = v.union(
  v.object({ kind: v.literal("person"), account: v.string() }),
  v.object({ kind: v.literal("agent"), agent: v.string() }),
);
export type Reactor = Infer<typeof reactorValidator>;

/**
 * The tables the workflow comment functions keep, which an organization's schema spreads:
 * `defineSchema({ ...commentTables })`. Every row has one writer, the person or agent it names: a person's comments and
 * reactions are written only by that person's calls, an agent's only by the runs of the workflow that answers comments.
 */
export const commentTables = {
  /** A comment on one element of a workflow's diagram: a conversation's root, or a reply in one. */
  workflowComments: defineTable({
    /** The installed workflow's name. */
    workflow: v.string(),
    version: workflowVersionValidator,
    /** A graph key: `step:<id>`, `decision:<id>`, `event:<id>`, `line:<id>` or `end:<state>`. */
    element: v.string(),
    /** The root comment's id; null on the root itself. */
    conversation: v.union(v.id("workflowComments"), v.null()),
    author: commentAuthorValidator,
    text: v.string(),
    createdAt: v.number(),
    editedAt: v.optional(v.number()),
    /** On an agent's reply only: unique in its conversation, so a reply sent twice is stored once. */
    key: v.optional(v.string()),
  })
    .index("by_place", ["workflow", "version.kind", "version.ref", "element"])
    .index("by_conversation_key", ["conversation", "key"]),
  /** One reaction of one person or agent on one comment, with one emoji. */
  workflowCommentReactions: defineTable({
    comment: v.id("workflowComments"),
    emoji: v.string(),
    by: reactorValidator,
    createdAt: v.number(),
  }).index("by_comment_emoji", ["comment", "emoji"]),
};
