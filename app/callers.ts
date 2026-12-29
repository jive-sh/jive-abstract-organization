import { WORKER_ISSUER } from "@jive-sh/workflow-platform";
import type { Auth } from "convex/server";
import { Option } from "effect";
import { jobHolder, pipelineJobOf, type GateExpectation, type PipelineJob } from "./ci-gate/claims";
import { DEFAULT_SESSION_SYNC_MODULE, resolveSyncedSession, type SessionSyncAuthCtx, type SyncedSession } from "./session-sync/index";

/**
 * WHO IS CALLING the organization's functions, and the holder its grants name.
 *
 * Phase 1 dual-accept:
 * - When a caller supplies a derived per-organization `sessionToken` (`jive_org_...`), it is authenticated strictly via
 *   `syncedSessions` (`resolveSyncedSession`) with zero central `role` claim and zero fallback to JWT on failure.
 * - When `sessionToken` is omitted, falls back to the identity Convex verified (`organizationAuthConfig`): a CI pipeline
 *   job (`pipelineJobOf`), or a person whose legacy ES256 access JWT Jive's server signed (`jive-organization-access:<org>`).
 *   A worker's JWT (it has no role) opens none of these functions.
 */
export type Caller =
  | { readonly kind: "job"; readonly holder: string; readonly job: PipelineJob }
  | {
      readonly kind: "person";
      readonly holder: string;
      readonly account: string;
      /**
       * `Option.some(...)` ONLY for legacy Jive-issued ES256 person JWTs when `sessionToken` is omitted.
       * Strictly `Option.none()` for push-synced sessions (`syncedSessions`), which carry zero central `role`.
       */
      readonly maybeRole: Option.Option<"owner" | "member">;
      readonly maybeSessionId: Option.Option<string>;
      readonly maybeDeviceId: Option.Option<string>;
    };

export type PersonCaller = Extract<Caller, { readonly kind: "person" }>;

export type CallerAnswer = { readonly status: "allowed"; readonly caller: Caller } | { readonly status: "refused"; readonly reason: string };

export type PersonCallerAnswer = { readonly status: "allowed"; readonly caller: PersonCaller } | { readonly status: "refused"; readonly reason: string };

const NOT_ALLOWED = "This caller may not use this organization's connectors.";

export interface ResolveCallerOptions {
  readonly sessionSyncModule: string;
  readonly maybeNow: Option.Option<number>;
}

export const RESOLVE_CALLER_DEFAULTS: ResolveCallerOptions = {
  sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE,
  maybeNow: Option.none(),
};

/** Converts a verified push-synced session into a person caller (strictly without any central `role` claim). */
export const personCallerFromSession = (session: SyncedSession): PersonCaller => ({
  kind: "person",
  holder: `account:${session.accountId}`,
  account: session.accountId,
  maybeRole: Option.none(),
  maybeSessionId: Option.some(session.sessionId),
  maybeDeviceId: session.maybeDeviceId,
});

/**
 * A person's legacy access token from Jive's server (audience `jive-organization-access:<organization>`, at most ten
 * minutes): Jive's issuer, this organization, their account (`sub`, which Convex gives as `subject`) and their role in
 * the organization as Jive read it when it signed the token. A worker's token, under its own audience, has no role.
 */
const personOf = (identity: Readonly<Record<string, unknown>>, organization: string): CallerAnswer => {
  const account = identity["subject"];
  const role = identity["role"];
  if (identity["organization"] !== organization || typeof account !== "string" || account.length === 0 || account.length > 200)
    return { status: "refused", reason: NOT_ALLOWED };
  // A worker's token (under the workers' own audience) names a device and a purpose; it is never a person's, whatever else it claims.
  if (["purpose", "device"].some((claim) => Option.isSome(Option.fromUndefinedOr(identity[claim])))) return { status: "refused", reason: NOT_ALLOWED };
  if (role !== "owner" && role !== "member") return { status: "refused", reason: NOT_ALLOWED };
  return {
    status: "allowed",
    caller: {
      kind: "person",
      holder: `account:${account}`,
      account,
      maybeRole: Option.some(role),
      maybeSessionId: Option.none(),
      maybeDeviceId: Option.none(),
    },
  };
};

/**
 * The caller an identity is, for this organization, or why it is none. `maybeGithubOwnerId` is this organization's GitHub
 * owner; `pipelineIdentities` are its installed git host connectors' (`pipelineIdentitiesOf`), the only pipelines a job
 * may come from.
 */
export const callerOf = (
  maybeIdentity: Option.Option<Readonly<Record<string, unknown>>>,
  expected: GateExpectation & { readonly organization: string },
): CallerAnswer => {
  if (Option.isNone(maybeIdentity))
    return {
      status: "refused",
      reason: "the call carries no token for this organization",
    };
  if (maybeIdentity.value["issuer"] === WORKER_ISSUER) return personOf(maybeIdentity.value, expected.organization);
  const gate = pipelineJobOf(maybeIdentity, expected);
  return gate.status === "refused"
    ? gate
    : {
        status: "allowed",
        caller: { kind: "job", holder: jobHolder(gate.job), job: gate.job },
      };
};

/**
 * Authenticates a person caller for `organization`:
 * - When `maybeSessionToken` is supplied, verifies strictly via `syncedSessions` (identity-only, zero central `role`).
 *   If invalid, expired, revoked, or stale, REFUSES immediately and NEVER falls back to JWT.
 * - Only when `maybeSessionToken` is omitted, falls back to legacy ES256 person JWT (`ctx.auth.getUserIdentity()`).
 *   Never accepts CI jobs or worker JWTs.
 */
export const resolvePersonCaller = async (
  ctx: SessionSyncAuthCtx & { readonly auth: Auth },
  input: {
    readonly organization: string;
    readonly maybeSessionToken: Option.Option<string>;
  },
  options: ResolveCallerOptions = RESOLVE_CALLER_DEFAULTS,
): Promise<PersonCallerAnswer> => {
  if (Option.isSome(input.maybeSessionToken)) {
    const resolved = await resolveSyncedSession(ctx, input, options);
    if (resolved.status !== "authenticated") return { status: "refused", reason: resolved.reason };
    return { status: "allowed", caller: personCallerFromSession(resolved.session) };
  }
  const now = Option.getOrElse(options.maybeNow, () => Date.now());
  const answer = callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), {
    organization: input.organization,
    maybeGithubOwnerId: Option.none(),
    now,
    pipelineIdentities: [],
  });
  if (answer.status !== "allowed" || answer.caller.kind !== "person") {
    return { status: "refused", reason: answer.status === "refused" ? answer.reason : NOT_ALLOWED };
  }
  return { status: "allowed", caller: answer.caller };
};

/**
 * Authenticates either a person (via derived per-organization `sessionToken` -> `syncedSessions`, or legacy ES256 JWT
 * only when `sessionToken` is omitted) or a CI pipeline job (via `ctx.auth.getUserIdentity()` -> `pipelineJobOf`, only
 * when `sessionToken` is omitted).
 *
 * CRITICAL: If an explicit `sessionToken` is supplied and fails verification, refuses immediately with zero fallback.
 */
export const resolveCaller = async (
  ctx: SessionSyncAuthCtx & { readonly auth: Auth },
  expected: GateExpectation & {
    readonly organization: string;
    readonly maybeSessionToken: Option.Option<string>;
  },
  sessionSyncModule: string = DEFAULT_SESSION_SYNC_MODULE,
): Promise<CallerAnswer> => {
  if (Option.isSome(expected.maybeSessionToken)) {
    return await resolvePersonCaller(
      ctx,
      {
        organization: expected.organization,
        maybeSessionToken: expected.maybeSessionToken,
      },
      { sessionSyncModule, maybeNow: Option.some(expected.now) },
    );
  }
  return callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), expected);
};
