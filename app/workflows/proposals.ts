import { type DataModelFromSchemaDefinition, defineSchema, defineTable, type GenericQueryCtx, internalMutationGeneric, queryGeneric } from "convex/server"
import { ConvexError, v } from "convex/values"
import { graphValidator, problemsOf } from "@jive-sh/workflow-platform"
import { requireWorkflowPerson } from "./person"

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
  })
    .index("by_workflow_ref", ["workflow", "ref"]),
}

const proposalSchema = defineSchema(proposalTables)
type Reads = Pick<GenericQueryCtx<DataModelFromSchemaDefinition<typeof proposalSchema>>, "db">

/** A workflow's proposal under `ref`, or all of its proposals when `ref` is absent. */
const proposalsOf = (ctx: Reads, input: { readonly workflow: string; readonly ref?: string }) =>
  ctx.db
    .query("workflowProposals")
    .withIndex("by_workflow_ref", (q) => (input.ref === undefined ? q.eq("workflow", input.workflow) : q.eq("workflow", input.workflow).eq("ref", input.ref)))

/** A ref names a branch or a pull request: no spaces or control characters, at most 200 characters. */
const refProblem = (ref: string): string | undefined =>
  ref.length === 0 || ref.length > 200 || /[\s\u0000-\u001f]/.test(ref) ? `a proposal's ref is a branch name or pull/<number>, not ${JSON.stringify(ref.slice(0, 60))}` : undefined

const proposalSummary = v.object({ workflow: v.string(), ref: v.string(), title: v.string(), source: v.string(), updatedAt: v.number() })

/** The member reads and the internal writes over `workflowProposals`; the app exports them from its `proposals` module. */
export const proposalFunctions = (input: { readonly organization: string }) => {
  const member = (ctx: Parameters<typeof requireWorkflowPerson>[0]) => requireWorkflowPerson(ctx, { organization: input.organization, ownerOnly: false })
  return {
    /** A workflow's proposals, newest first, without their graphs. */
    list: queryGeneric({
      args: { workflow: v.string() },
      returns: v.array(proposalSummary),
      handler: async (ctx, args) => {
        await member(ctx)
        const rows = await proposalsOf(ctx, { workflow: args.workflow }).collect()
        return rows
          .map((row) => ({ workflow: row.workflow, ref: row.ref, title: row.title, source: row.source, updatedAt: row.updatedAt }))
          .sort((a, b) => b.updatedAt - a.updatedAt)
      },
    }),
    /** One proposal with its graph, or null when there is none. */
    get: queryGeneric({
      args: { workflow: v.string(), ref: v.string() },
      handler: async (ctx, args) => {
        await member(ctx)
        const row = await proposalsOf(ctx, args).unique()
        return row === null ? null : { workflow: row.workflow, ref: row.ref, title: row.title, source: row.source, graph: row.graph, updatedAt: row.updatedAt }
      },
    }),
    /** Adds a proposal, or replaces the one under the same workflow and ref. A graph the platform would refuse to run is refused. */
    put: internalMutationGeneric({
      args: { workflow: v.string(), ref: v.string(), title: v.string(), source: v.string(), graph: graphValidator },
      returns: v.null(),
      handler: async (ctx, args) => {
        const problems = [
          ...(args.graph.name === args.workflow ? [] : [`the graph is ${args.graph.name}'s, not ${args.workflow}'s`]),
          ...(refProblem(args.ref) === undefined ? [] : [refProblem(args.ref)!]),
          ...problemsOf(args.graph),
        ]
        if (problems.length > 0) throw new ConvexError({ tag: "ProposalRefused", message: problems.join("; ") })
        const now = Date.now()
        const existing = await proposalsOf(ctx, args).unique()
        if (existing === null) await ctx.db.insert("workflowProposals", { ...args, createdAt: now, updatedAt: now })
        else await ctx.db.replace(existing._id, { ...args, createdAt: existing.createdAt, updatedAt: now })
        return null
      },
    }),
    /** Removes a proposal; its comments stay, readable under its ref. */
    remove: internalMutationGeneric({
      args: { workflow: v.string(), ref: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const existing = await proposalsOf(ctx, args).unique()
        if (existing !== null) await ctx.db.delete(existing._id)
        return null
      },
    }),
  }
}
