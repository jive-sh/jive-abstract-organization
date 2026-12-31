import { verifiedPipelineIdentity } from "./ci-gate/http";
import { Option } from "effect";
import { jobHolder, pipelineJobOf, type GateExpectation, type PipelineJob } from "./ci-gate/claims";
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

export type CallerCredential = { readonly sessionToken: string } | { readonly ci: true };

export const resolveCaller = async (
  ctx: SessionSyncAuthCtx,
  expected: GateExpectation & {
    readonly organization: string;
    readonly credential: CallerCredential;
  },
  sessionSyncModule: string = DEFAULT_SESSION_SYNC_MODULE,
): Promise<CallerAnswer> => {
  const { credential, organization } = expected;
  if ("sessionToken" in credential) {
    return resolvePersonCaller(ctx, { organization, sessionToken: credential.sessionToken }, { sessionSyncModule, maybeNow: Option.some(expected.now) });
  }
  return callerOf("runQuery" in ctx ? verifiedPipelineIdentity(ctx) : Option.none(), expected);
};
