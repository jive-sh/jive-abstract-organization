import { ConvexError } from "convex/values";
import { Option } from "effect";
import { resolvePersonCaller, type PersonCaller } from "../callers";
import type { SessionSyncAuthCtx } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";

/**
 * Refuses a call that isn't a person of `organization` authenticated via `syncedSessions`, or isn't authorized by the
 * organization's local team memberships (`organizationTeamMemberships`).
 */
export const requireWorkflowPerson = async (
  ctx: TeamAuthCtx & SessionSyncAuthCtx,
  input: { readonly organization: string; readonly ownerOnly: boolean; readonly sessionToken?: string },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<PersonCaller> => {
  const answer = await resolvePersonCaller(ctx, {
    organization: input.organization,
    maybeSessionToken: Option.fromUndefinedOr(input.sessionToken),
  });
  const refusal = () =>
    new ConvexError({
      tag: "WorkflowAccessRefused",
      message: input.ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.",
    });
  if (answer.status !== "allowed") throw refusal();
  const allowed = await authorizePersonCapability(ctx, {
    organization: input.organization,
    person: answer.caller,
    teams,
    capability: input.ownerOnly ? "workflows:manage" : "workflows:read",
    ownerOnlyFallback: input.ownerOnly,
  });
  if (!allowed) throw refusal();
  return answer.caller;
};
