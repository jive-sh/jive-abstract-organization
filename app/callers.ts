import type { Auth } from "convex/server";
import { Option, Record } from "effect";
import { jobHolder, pipelineJobOf, type GateExpectation, type PipelineJob } from "./ci-gate/claims";
import { resolveSyncedSession, type SessionSyncAuthCtx, type SyncedSession } from "./session-sync/index";

/**
 * WHO IS CALLING the organization's functions, and the holder its grants name.
 *
 * Two callers may act on an organization server:
 * - A CI pipeline job verified through the CI gate (`ctx.auth.getUserIdentity()` + `pipelineJobOf`), acting as its repository.
 * - A signed-in person authenticated via a push-synced per-organization session token (`syncedSessions`), acting as
 *   their account (`account:<accountId>`). Strictly carries NO `role` claim — the organization checks local team
 *   memberships (`organizationTeamMemberships`) for authorization.
 */
export type Caller =
  | { readonly kind: "job"; readonly holder: string; readonly job: PipelineJob }
  | {
      readonly kind: "person";
      readonly holder: string;
      readonly account: string;
      readonly sessionId: string;
      readonly maybeDeviceId: Option.Option<string>;
    };

export type PersonCaller = Extract<Caller, { readonly kind: "person" }>;

export type CallerAnswer = { readonly status: "allowed"; readonly caller: Caller } | { readonly status: "refused"; readonly reason: string };

export type PersonCallerAnswer = { readonly status: "allowed"; readonly caller: PersonCaller } | { readonly status: "refused"; readonly reason: string };

/** Converts a verified push-synced session into a person caller (strictly without any central `role` claim). */
export const personCallerFromSession = (session: SyncedSession): PersonCaller => ({
  kind: "person",
  holder: `account:${session.accountId}`,
  account: session.accountId,
  sessionId: session.sessionId,
  maybeDeviceId: session.maybeDeviceId,
});

/**
 * Verifies a CI pipeline job identity from Convex `ctx.auth.getUserIdentity()`.
 *
 * People no longer authenticate via Jive-signed 10-minute JWTs; use `resolveCaller` or `resolvePersonCaller` with the
 * derived per-organization `sessionToken` instead.
 */
export const callerOf = (
  maybeIdentity: Option.Option<Readonly<Record<string, unknown>>>,
  expected: GateExpectation & { readonly organization: string },
): CallerAnswer => {
  if (Option.isNone(maybeIdentity)) return { status: "refused", reason: "the call carries no token for this organization" };
  const gate = pipelineJobOf(maybeIdentity, expected);
  return gate.status === "refused" ? gate : { status: "allowed", caller: { kind: "job", holder: jobHolder(gate.job), job: gate.job } };
};

/**
 * Authenticates a person caller from a derived per-organization `sessionToken` via `syncedSessions`.
 * Never accepts CI jobs or central JWTs.
 */
export const resolvePersonCaller = async (
  ctx: SessionSyncAuthCtx,
  input: {
    readonly organization: string;
    readonly maybeSessionToken: Option.Option<string>;
    readonly sessionSyncModule?: string;
    readonly now?: number;
  },
): Promise<PersonCallerAnswer> => {
  const resolved = await resolveSyncedSession(ctx, input);
  if (resolved.status !== "authenticated") return { status: "refused", reason: resolved.reason };
  return { status: "allowed", caller: personCallerFromSession(resolved.session) };
};

/**
 * Authenticates either a person (via derived per-organization `sessionToken` -> `syncedSessions`) or a CI pipeline job
 * (via `ctx.auth.getUserIdentity()` -> `pipelineJobOf`).
 */
export const resolveCaller = async (
  ctx: SessionSyncAuthCtx & { readonly auth: Auth },
  expected: GateExpectation & {
    readonly organization: string;
    readonly maybeSessionToken: Option.Option<string>;
    readonly sessionSyncModule?: string;
  },
): Promise<CallerAnswer> => {
  if (Option.isSome(expected.maybeSessionToken)) {
    return await resolvePersonCaller(ctx, {
      organization: expected.organization,
      maybeSessionToken: expected.maybeSessionToken,
      ...Record.getSomes({ sessionSyncModule: Option.fromUndefinedOr(expected.sessionSyncModule) }),
      now: expected.now,
    });
  }
  return callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), expected);
};
