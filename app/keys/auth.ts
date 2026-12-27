import type { Auth } from "convex/server";
import { ConvexError } from "convex/values";
import { Option, Record } from "effect";
import { callerOf, type Caller } from "../callers";
import { findLiveLaunch, type LaunchReader } from "../compute/launcher-tables";
import {
  TEAM_AUTH_DEFAULTS,
  authorizePersonCapability,
  hasPasskeyPermission,
  resolvePersonTeams,
  type OrgCapability,
  type TeamAuthCtx,
  type TeamAuthSettings,
} from "../teams/index";
import { workerOf, type Worker } from "../worker-access/claims";
import { ownIssuerOfServer } from "../worker-access/organization-tokens";

/**
 * Authorization for organization passkey and SSH key APIs. Reuses the organization's existing `callerOf` and
 * `workerOf` JWT verification (from `organizationAuthConfig`) with zero new auth schemes, and enforces IaC team
 * permissions when `teams` is supplied:
 * - Signed-in people (`organizations:accessToken`, `jive-organization-access:<org>`):
 *   - Without `teams` (legacy): `owner` may create/list/sign passkeys and read/sign SSH; `member` may read metadata.
 *   - With `teams`: authorized via org Convex team memberships (`keys:read`, `keys:manage`, `keys:signPasskey`,
 *     `keys:signSsh`, or per-`rpId` `orgPermissions.keys.passkey(rpId, "read" | "sign")`).
 * - Automated workers (`jive-organization:<org>` or `jive-organization-worker:<org>`, purpose `work`):
 *   - Never allowed to create passkeys, list all passkeys, read the SSH key, or sign SSH.
 *   - Allowed to call `lookupPasskey` and `signPasskeyAssertion` ONLY for an `rpId` explicitly granted to one of the
 *     worker's workflows via `workerPasskeyRpIds`. Compute workers (`compute:<worker>`) must also have a live launch
 *     row in `computeLaunches` for this organization.
 * - Unauthenticated callers, wrong-org tokens, CI jobs and `intake` workers are refused on every public API.
 */

export type AuthCtx = TeamAuthCtx & { readonly auth: Auth };

export type KeyPersonCaller = Extract<Caller, { readonly kind: "person" }>;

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

/**
 * Requires a signed-in person of `organization` via `callerOf`, authorized via `teams` when provided (or `ownerOnly`
 * fallback for legacy organizations without `teams`).
 */
export const requireKeyPerson = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly ownerOnly: boolean;
    readonly capability: OrgCapability;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<KeyPersonCaller> => {
  const answer = personOrRefusal(Option.fromNullOr(await ctx.auth.getUserIdentity()), input.organization);
  if (answer.status !== "allowed" || answer.caller.kind !== "person") {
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
 * Requires either a signed-in person of `organization` via `callerOf` (checked against `teams` when supplied, including
 * per-`rpId` passkey permissions, or `allowMember` fallback), or a `work` worker authorized for `rpId`.
 */
export const requirePasskeyCaller = async (
  ctx: AuthCtx,
  input: {
    readonly organization: string;
    readonly rpId: string;
    readonly allowMember: boolean;
    readonly workerPasskeyRpIds: WorkerPasskeyRpIds;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
): Promise<PasskeyCaller> => {
  const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity());
  const answer = personOrRefusal(maybeIdentity, input.organization);
  if (answer.status === "allowed") {
    if (answer.caller.kind !== "person") return refuseAccess("This caller may not use organization passkeys.");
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
    } else if (!input.allowMember && answer.caller.role !== "owner") {
      return refuseAccess("Only an owner of this organization may sign with its passkeys.");
    }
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
