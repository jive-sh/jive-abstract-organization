import {
  defineTable,
  internalMutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import { Option, Record } from "effect";
import { graphValidator, problemsOf } from "@jive-sh/workflow-platform";
import type { sessionSyncTables } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings, type teamTables } from "../teams/index";
import { requireWorkflowPerson } from "./person";

/**
 * PROPOSED VERSIONS of the organization's workflows: another definition of a workflow, kept beside the one it runs so a
 * member can see the two side by side and comment on either. A proposal is only drawn, never run. Each is one workflow's
 * graph under a `ref`, a branch name or `pull/<number>`, and a proposal may name a workflow the organization doesn't
 * install yet, such as a new sub-workflow. Comments on a proposal (`version: { kind: "proposal", ref }`) name the row by
 * `{ workflow, ref }`.
 *
 * Proposals are written only by the internal `put`, with the deployment's own key: where they come from (a pull
 * request's build, a branch the server reads, an agent's design) is still open, and each of those ends in `put`.
 */
export const proposalTables = {
  workflowProposals: defineTable({
    workflow: v.string(),
    ref: v.string(),
    /** What a person sees it as, such as the pull request's title. */
    title: v.string(),
    /** Where it came from, in words or as a link, such as the pull request's address. */
    source: v.string(),
    graph: graphValidator,
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_workflow_ref", ["workflow", "ref"]),
};

type ProposalModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof proposalTables & typeof teamTables & typeof sessionSyncTables, true>>;
type Reads = Pick<GenericQueryCtx<ProposalModel>, "db">;
const query: QueryBuilder<ProposalModel, "public"> = queryGeneric;
const internalMutation: MutationBuilder<ProposalModel, "internal"> = internalMutationGeneric;

const findProposal = async (ctx: Reads, { workflow, ref }: { readonly workflow: string; readonly ref: string }) =>
  Option.fromNullOr(
    await ctx.db
      .query("workflowProposals")
      .withIndex("by_workflow_ref", (q) => q.eq("workflow", workflow).eq("ref", ref))
      .unique(),
  );

/** A ref names a branch or a pull request: no spaces or control characters, at most 200 characters. */
const isRef = (ref: string): boolean => ref.length > 0 && ref.length <= 200 && !/[\s\p{Cc}]/u.test(ref);

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

const proposalSummary = v.object({ workflow: v.string(), ref: v.string(), title: v.string(), source: v.string(), updatedAt: v.number() });

/** The member reads and the internal writes over `workflowProposals`; the app exports them from its `proposals` module. */
export const proposalFunctions = (input: { readonly organization: string }, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) => {
  const member = (ctx: Parameters<typeof requireWorkflowPerson>[0], sessionToken?: string) =>
    requireWorkflowPerson(
      ctx,
      { organization: input.organization, ownerOnly: false, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) },
      teams,
    );
  return {
    /** A workflow's proposals, newest first, without their graphs. */
    list: query({
      args: { workflow: v.string(), sessionToken: v.optional(v.string()) },
      returns: v.array(proposalSummary),
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const rows = await ctx.db
          .query("workflowProposals")
          .withIndex("by_workflow_ref", (q) => q.eq("workflow", args.workflow))
          .take(200);
        return rows
          .map((row) => ({ workflow: row.workflow, ref: row.ref, title: row.title, source: row.source, updatedAt: row.updatedAt }))
          .sort((a, b) => b.updatedAt - a.updatedAt);
      },
    }),
    /** One proposal with its graph, or null when there is none. */
    get: query({
      args: { workflow: v.string(), ref: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        await member(ctx, args.sessionToken);
        const maybeProposal = await findProposal(ctx, args);
        if (Option.isNone(maybeProposal)) return answerNull();
        const { workflow, ref, title, source, graph, updatedAt } = maybeProposal.value;
        return { workflow, ref, title, source, graph, updatedAt };
      },
    }),
    /** Adds a proposal, or replaces the one under the same workflow and ref. A graph the platform would refuse to run is refused. */
    put: internalMutation({
      args: { workflow: v.string(), ref: v.string(), title: v.string(), source: v.string(), graph: graphValidator },
      returns: v.null(),
      handler: async (ctx, args) => {
        const problems = [
          ...(args.graph.name === args.workflow ? [] : [`the graph is ${args.graph.name}'s, not ${args.workflow}'s`]),
          ...(isRef(args.ref) ? [] : [`a proposal's ref is a branch name or pull/<number>, not ${JSON.stringify(args.ref.slice(0, 60))}`]),
          ...problemsOf(args.graph),
        ];
        if (problems.length > 0) throw new ConvexError({ tag: "ProposalRefused", message: problems.join("; ") });
        const now = Date.now();
        await Option.match(await findProposal(ctx, args), {
          onNone: () => ctx.db.insert("workflowProposals", { ...args, createdAt: now, updatedAt: now }),
          onSome: ({ _id, createdAt }) => ctx.db.replace(_id, { ...args, createdAt, updatedAt: now }),
        });
        return answerNull();
      },
    }),
    /** Removes a proposal; its comments stay, readable under its ref. */
    remove: internalMutation({
      args: { workflow: v.string(), ref: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const maybeExisting = await findProposal(ctx, args);
        if (Option.isSome(maybeExisting)) await ctx.db.delete(maybeExisting.value._id);
        return answerNull();
      },
    }),
  };
};
