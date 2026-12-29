import type { AuthorizeWorkerSession, AuthorizeWorkflowAccount, AuthorizeWorkflowPerson } from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { resolvePersonCaller } from "../callers";
import { DEFAULT_SESSION_SYNC_MODULE, resolveSyncedSession } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings } from "../teams/index";

/**
 * Authorizes a person calling workflow, workflow-view, or proposal functions for `organization`:
 * - Prefers `maybeSessionToken` (`jive_org_...`) via `syncedSessions` (failing closed with zero JWT fallback on error).
 * - Falls back to legacy ES256 person JWT (`ctx.auth.getUserIdentity()`) only when `maybeSessionToken` is omitted.
 * - Authorizes via local `organizationTeamMemberships` + IaC `TeamPolicy` and returns `account` so `activityRuntime`
 *   and `modelGroups` attribute per-account model reports without reading `ctx.auth.getUserIdentity()`.
 */
export const authorizeWorkflowPerson =
  (organization: string, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS): AuthorizeWorkflowPerson =>
  async (ctx, { ownerOnly, maybeSessionToken }) => {
    const reason = ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.";
    const answer = await resolvePersonCaller(ctx, { organization, maybeSessionToken });
    if (answer.status !== "allowed") return { status: "refused", reason };
    const allowed = await authorizePersonCapability(ctx, {
      organization,
      person: answer.caller,
      teams,
      capability: ownerOnly ? "workflows:manage" : "workflows:read",
      ownerOnlyFallback: ownerOnly,
    });
    return allowed ? { status: "allowed", account: answer.caller.account } : { status: "refused", reason };
  };

/**
 * Authorizes a person calling workflow comment functions for `organization`, enforcing IaC team permissions when
 * `teams` is supplied (falling back to any authenticated org member otherwise).
 */
export const authorizeWorkflowCommentAccount =
  (organization: string, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS): AuthorizeWorkflowAccount =>
  async (ctx, { maybeSessionToken }) => {
    const answer = await resolvePersonCaller(ctx, { organization, maybeSessionToken });
    if (answer.status !== "allowed") {
      return {
        status: "refused",
        reason: "Only a member of this organization may read or write its workflow comments.",
      };
    }
    const allowed = await authorizePersonCapability(ctx, {
      organization,
      person: answer.caller,
      teams,
      capability: "workflows:comment",
      ownerOnlyFallback: false,
    });
    return allowed
      ? { status: "allowed", account: answer.caller.account }
      : {
          status: "refused",
          reason: "Only an authorized member of this organization may read or write its workflow comments.",
        };
  };

/**
 * Authorizes a local worker's derived per-organization `sessionToken` (`jive_org_...`) for `@jive-sh/workflow-platform`'s
 * `workerFunctions`, `workerHttp`, and `workflowCommentFunctions`.
 *
 * Strictly resolves the session via `syncedSessions` (zero central `role` claim, zero JWT fallback) and checks local
 * `organizationTeamMemberships` for `workflows:work` or `workflows:intake` (requiring `admin` when no IaC `TeamPolicy`
 * is configured).
 */
export const authorizeWorkerSession =
  (teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS, sessionSyncModule: string = DEFAULT_SESSION_SYNC_MODULE): AuthorizeWorkerSession =>
  async (ctx, { organization, purpose, sessionToken }) => {
    const resolved = await resolveSyncedSession(
      ctx,
      {
        organization,
        maybeSessionToken: Option.some(sessionToken),
      },
      { sessionSyncModule, maybeNow: Option.none() },
    );
    if (resolved.status !== "authenticated") {
      return { status: "refused", reason: resolved.reason };
    }
    const { accountId, maybeDeviceId } = resolved.session;
    const allowed = await authorizePersonCapability(ctx, {
      organization,
      person: { account: accountId, maybeRole: Option.none() },
      teams,
      capability: purpose === "work" ? "workflows:work" : "workflows:intake",
      ownerOnlyFallback: true,
    });
    if (!allowed) {
      return { status: "refused", reason: "That account is not authorized to run workers for this organization." };
    }
    return {
      status: "allowed",
      session: {
        accountId,
        maybeDeviceId,
        maybeDeviceName: maybeDeviceId,
      },
    };
  };
