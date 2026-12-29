import { computeDevice, type WorkerSessionCtx } from "@jive-sh/workflow-platform";
import { COMPUTE_SESSION_PREFIX } from "../session-sync/crypto";
import { findWorkerSession } from "../session-sync/worker";
export { isLiveComputeLaunch } from "@jive-sh/workflow-platform";
import { ConvexError } from "convex/values";
import { Option, Record } from "effect";
import { resolvePersonCaller, type PersonCaller } from "../callers";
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

export type AuthCtx = TeamAuthCtx & SessionSyncAuthCtx;

export type KeyPersonCaller = PersonCaller;

export type PasskeyCaller =
  | { readonly kind: "person"; readonly caller: KeyPersonCaller }
  | {
      readonly kind: "worker";
      readonly worker: {
        readonly device: string;
        readonly workflows: string[];
      };
    };

/** The sites (`rpId`) each workflow's `work` workers may use the organization's passkeys on, by the workflow's name. */
export type WorkerPasskeyRpIds = Readonly<Record<string, ReadonlyArray<string>>>;

const refuseAccess = (message: string): never => {
  throw new ConvexError({ tag: "KeyAccessRefused", message });
};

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

export const requireKeyPerson = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly ownerOnly: boolean;
    readonly capability: OrgCapability;
    readonly sessionToken: string;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<KeyPersonCaller> => {
  const answer = await resolvePersonCaller(ctx, {
    organization: input.organization,
    sessionToken: input.sessionToken,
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

export const requirePasskeyCaller = async (
  ctx: AuthCtx & WorkerSessionCtx,
  input: {
    readonly organization: string;
    readonly rpId: string;
    readonly allowMember: boolean;
    readonly workerPasskeyRpIds: WorkerPasskeyRpIds;
    readonly sessionToken: string;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<PasskeyCaller> => {
  if (input.sessionToken.startsWith(COMPUTE_SESSION_PREFIX)) {
    const maybeLaunch = await findWorkerSession(ctx, input.organization, input.sessionToken);
    if (Option.isNone(maybeLaunch) || !Option.exists(Record.get(input.workerPasskeyRpIds, maybeLaunch.value.workflow), (sites) => sites.includes(input.rpId))) {
      return refuseAccess("This worker is not authorized to use passkeys for that relying party.");
    }
    return {
      kind: "worker",
      worker: {
        device: computeDevice(maybeLaunch.value.worker),
        workflows: [maybeLaunch.value.workflow],
      },
    };
  }
  const answer = await resolvePersonCaller(ctx, input);
  if (answer.status !== "allowed") return refuseAccess("This caller may not use organization passkeys.");
  await checkPasskeyPerson(ctx, answer.caller, input, teams);
  return { kind: "person", caller: answer.caller };
};
