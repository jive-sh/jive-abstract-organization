import { COMPUTE_SESSION_PREFIX } from "../session-sync/crypto";
import { findWorkerSession } from "../session-sync/worker";
import type { AuthorizeWorkerSession, AuthorizeWorkflowAccount, AuthorizeWorkflowPerson } from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { resolvePersonCaller } from "../callers";
import { DEFAULT_SESSION_SYNC_MODULE, resolveSyncedSession } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings } from "../teams/index";

export const authorizeWorkflowPerson =
  (organization: string, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS): AuthorizeWorkflowPerson =>
  async (ctx, { ownerOnly, sessionToken }) => {
    const reason = ownerOnly ? "Only an owner of this organization may change its workflows." : "Only a member of this organization may read its workflows.";
    const answer = await resolvePersonCaller(ctx, {
      organization,
      sessionToken,
    });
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
  async (ctx, { sessionToken }) => {
    const answer = await resolvePersonCaller(ctx, {
      organization,
      sessionToken,
    });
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

/** Local workers need team permission. Compute sessions authorize only the workflow of a live launch. */
export const authorizeWorkerSession =
  (teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS, sessionSyncModule: string = DEFAULT_SESSION_SYNC_MODULE): AuthorizeWorkerSession =>
  async (ctx, { organization, purpose, sessionToken }) => {
    if (sessionToken.startsWith(COMPUTE_SESSION_PREFIX)) {
      const maybeLaunch = purpose === "work" ? await findWorkerSession(ctx, organization, sessionToken, sessionSyncModule) : Option.none();
      return Option.isSome(maybeLaunch) ? { status: "allowed", session: maybeLaunch.value } : { status: "refused", reason: "Invalid compute session." };
    }
    const resolved = await resolveSyncedSession(
      ctx,
      {
        organization,
        sessionToken,
      },
      { sessionSyncModule, maybeNow: Option.none() },
    );
    if (resolved.status !== "authenticated") {
      return { status: "refused", reason: resolved.reason };
    }
    const { accountId, maybeDeviceId, maybeDeviceName } = resolved.session;
    const allowed = await authorizePersonCapability(ctx, {
      organization,
      person: { account: accountId },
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
        maybeDeviceName: Option.orElse(maybeDeviceName, () => maybeDeviceId),
      },
    };
  };
