import type { Auth } from "convex/server"
import { ConvexError } from "convex/values"
import { callerOf } from "../callers"

/**
 * Refuses a call that isn't a person of `organization`, by the token Jive's server signed for them, or, with
 * `ownerOnly`, one that isn't an owner: a worker's or a CI job's token reads and changes nothing here.
 */
export const requireWorkflowAccount = async (ctx: { readonly auth: Auth }, input: { readonly organization: string; readonly ownerOnly: boolean }): Promise<string> => {
  const answer = callerOf(await ctx.auth.getUserIdentity(), { organization: input.organization, githubOwnerId: undefined, now: Date.now(), pipelineIdentities: [] })
  if (answer.status !== "allowed" || answer.caller.kind !== "person" || (input.ownerOnly && answer.caller.role !== "owner")) {
    throw new ConvexError({
      tag: "WorkflowAccessRefused",
      message: input.ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.",
    })
  }
  return answer.caller.account
}

export const requireWorkflowPerson = async (ctx: { readonly auth: Auth }, input: { readonly organization: string; readonly ownerOnly: boolean }): Promise<void> => {
  await requireWorkflowAccount(ctx, input)
}
