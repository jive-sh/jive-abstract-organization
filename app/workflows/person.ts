import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import { callerOf } from "../callers";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";

/**
 * Refuses a call that isn't a person of `organization`, by the token Jive's server signed for them, or isn't authorized
 * by the organization's IaC team policy (falling back to `ownerOnly` when no `teams` policy is supplied).
 */
export const requireWorkflowPerson = async (
  ctx: TeamAuthCtx & { readonly auth: Auth },
  input: { readonly organization: string; readonly ownerOnly: boolean },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<void> => {
  const answer = callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), {
    organization: input.organization,
    maybeGithubOwnerId: Option.none(),
    now: Date.now(),
    pipelineIdentities: [],
  });
  const refusal = () =>
    new ConvexError({
      tag: "WorkflowAccessRefused",
      message: input.ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.",
    });
  if (answer.status !== "allowed" || answer.caller.kind !== "person") throw refusal();
  const allowed = await authorizePersonCapability(ctx, {
    organization: input.organization,
    person: answer.caller,
    teams,
    capability: input.ownerOnly ? "workflows:manage" : "workflows:read",
    ownerOnlyFallback: input.ownerOnly,
  });
  if (!allowed) throw refusal();
};
