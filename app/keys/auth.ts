import { findLiveLaunch, ownIssuerOfServer, workerOf, type LaunchReader, type Worker } from "@jive-sh/workflow-platform";
import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";
import { Option, Record } from "effect";
import { callerOf, resolvePersonCaller, type PersonCaller } from "../callers";
import type { SessionSyncAuthCtx } from "../session-sync/index";
import {
  ADMIN_TEAM,
  TEAM_AUTH_DEFAULTS,
  authorizePersonCapability,
  hasPasskeyPermission,
  lookupAccountTeams,
  resolvePersonTeams,
  type OrgCapability,
  type TeamAuthCtx,
  type TeamAuthSettings,
} from "../teams/index";

/**
 * Authorization for organization passkey and SSH key APIs (Phase 1 dual-accept):
 * - Signed-in people authenticate via derived per-organization `sessionToken` (`syncedSessions`), failing closed with
 *   zero JWT fallback whenever `sessionToken` is explicitly supplied, OR via legacy ES256 person JWT when `sessionToken`
 *   is omitted. Authorized locally via `organizationTeamMemberships` (`teams`).
 * - Automated workers (`jive-organization:<org>` or `jive-organization-worker:<org>`, purpose `work`) authenticate via
 *   `ctx.auth.getUserIdentity()` + `workerOf` (only when `sessionToken` is omitted), restricted strictly to
 *   `workerPasskeyRpIds`. Compute workers (`compute:<worker>`) must also have a live launch row in `computeLaunches`.
 * - Unauthenticated callers, wrong-org tokens, CI jobs and `intake` workers are refused on every public API.
 */

export type AuthCtx = TeamAuthCtx & SessionSyncAuthCtx & { readonly auth: Auth };

export type KeyPersonCaller = PersonCaller;

export type PasskeyCaller =
  { readonly kind: "person"; readonly caller: KeyPersonCaller } | { readonly kind: "worker"; readonly worker: Worker; readonly isCompute: boolean };

/** The sites (`rpId`) each workflow's `work` workers may use the organization's passkeys on, by the workflow's name. */
export type WorkerPasskeyRpIds = Readonly<Record<string, ReadonlyArray<string>>>;

const refuseAccess = (message: string): never => {
  throw new ConvexError({ tag: "KeyAccessRefused", message });
};

/** Who an identity is among the organization's people: no pipeline is trusted here, so a CI job is nobody. */
const personOrRefusal = (maybeIdentity: Parameters<typeof callerOf>[0], organization: string) =>
  callerOf(maybeIdentity, { organization, maybeGithubOwnerId: Option.none(), now: Date.now(), pipelineIdentities: [] });

const checkPasskeyPerson = async (
  ctx: AuthCtx,
  caller: KeyPersonCaller,
  input: { readonly organization: string; readonly rpId: string; readonly allowMember: boolean },
  teams: TeamAuthSettings,
): Promise<void> => {
  if (Option.isSome(teams.maybeTeams)) {
    const policy = teams.maybeTeams.value;
    const effectiveTeams = await resolvePersonTeams(ctx, {
      organization: input.organization,
      person: caller,
      policy,
      teamsModule: teams.teamsModule,
    });
    const action = input.allowMember ? "read" : "sign";
    if (!hasPasskeyPermission(policy, effectiveTeams, input.rpId, action)) {
      refuseAccess(
        input.allowMember ? "You do not belong to a team permitted to read this passkey." : "You do not belong to a team permitted to sign with this passkey.",
      );
    }
    return;
  }
  if (!input.allowMember) {
    if (Option.isSome(caller.maybeRole)) {
      if (caller.maybeRole.value !== "owner") {
        refuseAccess("Only an owner of this organization may sign with its passkeys.");
      }
      return;
    }
    const lookup = await lookupAccountTeams(ctx, {
      organization: input.organization,
      account: caller.account,
      teamsModule: teams.teamsModule,
    });
    if (!lookup.teams.includes(ADMIN_TEAM)) {
      refuseAccess("Only an owner of this organization may sign with its passkeys.");
    }
  }
};

/**
 * Requires a signed-in person of `organization` (preferring `sessionToken` via `syncedSessions` with zero JWT fallback
 * on failure, falling back to legacy ES256 person JWT only when `sessionToken` is omitted), authorized via `teams`.
 */
export const requireKeyPerson = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly ownerOnly: boolean;
    readonly capability: OrgCapability;
    readonly maybeSessionToken: Option.Option<string>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<KeyPersonCaller> => {
  const answer = await resolvePersonCaller(ctx, {
    organization: input.organization,
    maybeSessionToken: input.maybeSessionToken,
  });
  if (answer.status !== "allowed") {
    return refuseAccess(
      input.ownerOnly ? "Only an owner of this organization may use this key operation." : "Only a member of this organization may read its keys.",
    );
  }
  const allowed = await authorizePersonCapability(ctx, {
    organization: input.organization,
    person: answer.caller,
    teams,
    capability: input.capability,
    ownerOnlyFallback: input.ownerOnly,
  });
  if (!allowed) {
    return refuseAccess(
      input.ownerOnly
        ? "Only an authorized member of this organization may use this key operation."
        : "Only an authorized member of this organization may read its keys.",
    );
  }
  return answer.caller;
};

/**
 * Requires either a signed-in person of `organization` (preferring `sessionToken` via `syncedSessions` with zero JWT
 * fallback on failure, falling back to legacy ES256 person JWT only when `sessionToken` is omitted), or a `work` worker
 * authorized for `rpId` (when `sessionToken` is omitted).
 */
export const requirePasskeyCaller = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly rpId: string;
    readonly allowMember: boolean;
    readonly workerPasskeyRpIds: WorkerPasskeyRpIds;
    readonly maybeSessionToken: Option.Option<string>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<PasskeyCaller> => {
  const { maybeSessionToken } = input;
  if (Option.isSome(maybeSessionToken)) {
    const answer = await resolvePersonCaller(ctx, {
      organization: input.organization,
      maybeSessionToken,
    });
    if (answer.status !== "allowed") {
      return refuseAccess(
        input.allowMember ? "Only a member of this organization may read its passkeys." : "Only an owner of this organization may sign with its passkeys.",
      );
    }
    await checkPasskeyPerson(ctx, answer.caller, input, teams);
    return { kind: "person", caller: answer.caller };
  }

  const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity());
  const answer = personOrRefusal(maybeIdentity, input.organization);
  if (answer.status === "allowed") {
    if (answer.caller.kind !== "person") return refuseAccess("This caller may not use organization passkeys.");
    await checkPasskeyPerson(ctx, answer.caller, input, teams);
    return { kind: "person", caller: answer.caller };
  }

  if (Record.isEmptyRecord(input.workerPasskeyRpIds)) {
    return refuseAccess(
      input.allowMember ? "Only a member of this organization may read its passkeys." : "Only an owner of this organization may sign with its passkeys.",
    );
  }

  // workerOf refuses by throwing, and says the same to every caller: here a caller hears about passkeys instead.
  const maybeWorker = Option.liftThrowable(workerOf)(maybeIdentity, { organization: input.organization, purpose: "work", maybeOwnIssuer: ownIssuerOfServer() });
  if (Option.isNone(maybeWorker)) return refuseAccess("This caller may not use organization passkeys.");
  const worker = maybeWorker.value;

  const authorized = worker.workflows.some((workflow) => Option.exists(Record.get(input.workerPasskeyRpIds, workflow), (rpIds) => rpIds.includes(input.rpId)));
  if (!authorized) return refuseAccess("This worker is not authorized to use passkeys for that relying party.");
  return {
    kind: "worker",
    worker,
    isCompute: worker.issuedBy === "organization" && worker.device.startsWith("compute:"),
  };
};

/**
 * Checks whether an organization-signed `compute:` worker still has a live launch row for `organization`. Fails closed
 * when the organization does not install `computeLauncherTables` or when the launch is missing, ended or expired.
 */
export const isLiveComputeLaunch = async (db: LaunchReader, organization: string, device: string, workflows: ReadonlyArray<string>): Promise<boolean> => {
  try {
    const maybeLaunch = await findLiveLaunch(db, device, workflows);
    // A launch from before receipts names no organization: this server's own is the only one it can be of.
    return Option.exists(maybeLaunch, (launch) =>
      Option.match(Option.fromUndefinedOr(launch.receipt), { onNone: () => true, onSome: (receipt) => receipt.organization === organization }),
    );
  } catch {
    return false;
  }
};
