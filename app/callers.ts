import { Option } from "effect";
import { jobHolder, pipelineJobOf, type GateExpectation, type PipelineIdentity, type PipelineJob } from "./ci-gate/claims";
import { verifiedPipelineIdentity } from "./ci-gate/http";
import { isCiSessionToken, verifyCiSessionToken } from "./session-sync/ci-session";
import { DEFAULT_SESSION_SYNC_MODULE, resolveSyncedSession, type SessionSyncAuthCtx, type SyncedSession } from "./session-sync/index";

export type Caller =
  | { readonly kind: "job"; readonly holder: string; readonly job: PipelineJob }
  | {
      readonly kind: "person";
      readonly holder: string;
      readonly account: string;
      readonly sessionId: string;
      readonly maybeDeviceId: Option.Option<string>;
      readonly maybeDeviceName: Option.Option<string>;
    };

export type PersonCaller = Extract<Caller, { readonly kind: "person" }>;

export type CallerAnswer = { readonly status: "allowed"; readonly caller: Caller } | { readonly status: "refused"; readonly reason: string };

export type PersonCallerAnswer = { readonly status: "allowed"; readonly caller: PersonCaller } | { readonly status: "refused"; readonly reason: string };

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
  sessionId: session.sessionId,
  maybeDeviceId: session.maybeDeviceId,
  maybeDeviceName: session.maybeDeviceName,
});

/** Classify a verified pipeline identity. Only synced sessions can identify people. */
export const callerOf = (
  maybeIdentity: Option.Option<Readonly<Record<string, unknown>>>,
  expected: GateExpectation & { readonly organization: string },
): CallerAnswer => {
  if (Option.isNone(maybeIdentity))
    return {
      status: "refused",
      reason: "the call carries no token for this organization",
    };
  const gate = pipelineJobOf(maybeIdentity, expected);
  return gate.status === "refused"
    ? gate
    : {
        status: "allowed",
        caller: { kind: "job", holder: jobHolder(gate.job), job: gate.job },
      };
};

export const resolvePersonCaller = async (
  ctx: SessionSyncAuthCtx,
  input: { readonly organization: string; readonly sessionToken: string },
  options: ResolveCallerOptions = RESOLVE_CALLER_DEFAULTS,
): Promise<PersonCallerAnswer> => {
  const resolved = await resolveSyncedSession(ctx, input, options);
  if (resolved.status !== "authenticated") return { status: "refused", reason: resolved.reason };
  return {
    status: "allowed",
    caller: personCallerFromSession(resolved.session),
  };
};

/**
 * Credential presented to organization APIs: a human synced session (`jive_org_...`), a stateless CI session
 * (`jive_org_ci....`) minted by `POST /ci/session`, or — strictly inside the `@deprecated` `/ci/connectors/*`
 * `installCiHttp` cutover shim — `{ ci: true }` verified via `pipelineContext`'s private Symbol.
 */
export type CallerCredential = { readonly sessionToken: string } | { readonly ci: true };

export type ResolveCallerExpected = Pick<GateExpectation, "maybeGithubOwnerId" | "now"> &
  (
    | {
        readonly organization: string;
        readonly credential: CallerCredential;
      }
    | {
        readonly organization: string;
        readonly credential: CallerCredential;
        readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
      }
  );

export const resolveCaller = async (
  ctx: SessionSyncAuthCtx,
  expected: ResolveCallerExpected,
  sessionSyncModule: string = DEFAULT_SESSION_SYNC_MODULE,
): Promise<CallerAnswer> => {
  const { credential, organization, maybeGithubOwnerId, now } = expected;
  if ("ci" in credential) {
    return callerOf("runQuery" in ctx ? verifiedPipelineIdentity(ctx) : Option.none(), {
      organization,
      maybeGithubOwnerId,
      now,
      pipelineIdentities: "pipelineIdentities" in expected ? expected.pipelineIdentities : [],
    });
  }
  if (isCiSessionToken(credential.sessionToken)) {
    const verified = await verifyCiSessionToken({
      organization,
      token: credential.sessionToken,
      maybeGithubOwnerId,
      now,
      maybeSecret: Option.none(),
    });
    if (verified.status !== "allowed") return verified;
    if (verified.kind !== "job") {
      return { status: "refused", reason: "Only a deploy job or organization member may call this action." };
    }
    return { status: "allowed", caller: { kind: "job", holder: verified.holder, job: verified.job } };
  }
  return resolvePersonCaller(ctx, { organization, sessionToken: credential.sessionToken }, { sessionSyncModule, maybeNow: Option.some(now) });
};
