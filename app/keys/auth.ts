import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";
import { Option, Record } from "effect";
import { resolvePersonCaller, type PersonCaller } from "../callers";
import { findLiveLaunch, type LaunchReader } from "../compute/launcher-tables";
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
import { workerOf, type Worker } from "../worker-access/claims";
import { ownIssuerOfServer } from "../worker-access/organization-tokens";

/**
 * Authorization for organization passkey and SSH key APIs:
 * - Signed-in people authenticate via derived per-organization `sessionToken` (`syncedSessions`) and are authorized
 *   locally via `organizationTeamMemberships` (`teams`).
 * - Compute workers (`jive-organization-worker:<org>`, purpose `work`, `device: "compute:..."`) authenticate via
 *   `ctx.auth.getUserIdentity()` + `workerOf` + live `computeLaunches` row, restricted strictly to `workerPasskeyRpIds`.
 * - Unauthenticated callers, wrong-org tokens, CI jobs, and unauthorized accounts are refused.
 */

export type AuthCtx = TeamAuthCtx & SessionSyncAuthCtx & { readonly auth: Auth };

export type KeyPersonCaller = PersonCaller;

export type PasskeyCaller =
  | { readonly kind: "person"; readonly caller: KeyPersonCaller }
  | { readonly kind: "worker"; readonly worker: Worker; readonly isCompute: boolean };

/** The sites (`rpId`) each workflow's `work` workers may use the organization's passkeys on, by the workflow's name. */
export type WorkerPasskeyRpIds = Readonly<Record<string, ReadonlyArray<string>>>;

const refuseAccess = (message: string): never => {
  throw new ConvexError({ tag: "KeyAccessRefused", message });
};

/**
 * Requires a signed-in person of `organization` via `syncedSessions`, authorized via local `organizationTeamMemberships`.
 */
export const requireKeyPerson = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly ownerOnly: boolean;
    readonly capability: OrgCapability;
    readonly sessionToken?: string;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<KeyPersonCaller> => {
  const answer = await resolvePersonCaller(ctx, {
    organization: input.organization,
    maybeSessionToken: Option.fromUndefinedOr(input.sessionToken),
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
 * Requires either a signed-in person of `organization` via `syncedSessions` (checked against local team memberships /
 * per-`rpId` passkey permissions), or an organization-signed compute worker authorized for `rpId`.
 */
export const requirePasskeyCaller = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly rpId: string;
    readonly allowMember: boolean;
    readonly workerPasskeyRpIds: WorkerPasskeyRpIds;
    readonly sessionToken?: string;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<PasskeyCaller> => {
  const maybeSessionToken = Option.fromUndefinedOr(input.sessionToken);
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
    if (Option.isSome(teams.maybeTeams)) {
      const policy = teams.maybeTeams.value;
      const effectiveTeams = await resolvePersonTeams(ctx, {
        organization: input.organization,
        person: answer.caller,
        policy,
        teamsModule: teams.teamsModule,
      });
      const action = input.allowMember ? "read" : "sign";
      if (!hasPasskeyPermission(policy, effectiveTeams, input.rpId, action)) {
        return refuseAccess(
          input.allowMember
            ? "You do not belong to a team permitted to read this passkey."
            : "You do not belong to a team permitted to sign with this passkey.",
        );
      }
    } else if (!input.allowMember) {
      const lookup = await lookupAccountTeams(ctx, {
        organization: input.organization,
        account: answer.caller.account,
        teamsModule: teams.teamsModule,
      });
      if (!lookup.teams.includes(ADMIN_TEAM)) {
        return refuseAccess("Only an owner of this organization may sign with its passkeys.");
      }
    }
    return { kind: "person", caller: answer.caller };
  }

  if (Record.isEmptyRecord(input.workerPasskeyRpIds)) {
    return refuseAccess(
      input.allowMember ? "Only a member of this organization may read its passkeys." : "Only an owner of this organization may sign with its passkeys.",
    );
  }

  const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity());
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
