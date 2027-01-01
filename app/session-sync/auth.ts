import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import { CI_SESSION_PREFIX } from "./ci-session";
import { COMPUTE_SESSION_PREFIX, bearerTokenFromRequest, ORG_SESSION_TOKEN_PREFIX, sha256Hex, STALE_SYNC_CUTOFF_MS } from "./crypto";
import { DEFAULT_SESSION_SYNC_MODULE, type SessionSyncAuthCtx, type SessionSyncDbReader } from "./tables";

/**
 * Authenticated session resolved from `syncedSessions`.
 *
 * Strictly contains ONLY identity/session metadata — never `role` or resource permissions.
 */
export interface SyncedSession {
  readonly sessionId: string;
  readonly accountId: string;
  readonly maybeDeviceId: Option.Option<string>;
  readonly maybeDeviceName: Option.Option<string>;
  readonly expiresAt: number;
}

export type SyncedSessionResolution =
  { readonly status: "authenticated"; readonly session: SyncedSession } | { readonly status: "unauthenticated"; readonly reason: string };

export interface ResolveSyncedSessionOptions {
  readonly sessionSyncModule: string;
  readonly maybeNow: Option.Option<number>;
}

export const RESOLVE_SYNCED_SESSION_DEFAULTS: ResolveSyncedSessionOptions = {
  sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE,
  maybeNow: Option.none(),
};

const ResolvedSessionWire = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("authenticated"),
    session: Schema.Struct({
      sessionId: Schema.String,
      accountId: Schema.String,
      deviceId: Schema.OptionFromOptionalKey(Schema.String),
      deviceName: Schema.OptionFromOptionalKey(Schema.String),
      expiresAt: Schema.Number,
    }),
  }),
  Schema.Struct({
    status: Schema.Literal("unauthenticated"),
    reason: Schema.String,
  }),
]);

/**
 * O(1) indexed database lookup of a hashed per-organization session token, enforcing:
 * 1. Fresh session sync state (fails closed if `lastSyncAt` is missing or older than `STALE_SYNC_CUTOFF_MS`).
 * 2. Exact `orgTokenHash` match via `by_token_hash` index and matching `organization`.
 * 3. Non-expired session (`expiresAt > now`).
 * 4. Not present in `revokedSyncedSessions` (`by_session_id`).
 */
export const resolveSyncedSessionHashInDb = async (
  ctx: SessionSyncDbReader,
  input: {
    readonly organization: string;
    readonly orgTokenHash: string;
    readonly now: number;
  },
): Promise<SyncedSessionResolution> => {
  const { now } = input;
  try {
    const [maybeState, maybeSession] = await Promise.all([
      ctx.db
        .query("sessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organization", input.organization))
        .unique()
        .then(Option.fromNullOr),
      ctx.db
        .query("syncedSessions")
        .withIndex("by_token_hash", (q) => q.eq("orgTokenHash", input.orgTokenHash))
        .unique()
        .then(Option.fromNullOr),
    ]);

    if (Option.isNone(maybeState)) {
      return { status: "unauthenticated", reason: "Session sync is not active for this organization." };
    }
    if (now - maybeState.value.lastSyncAt > STALE_SYNC_CUTOFF_MS) {
      return { status: "unauthenticated", reason: "Session sync with Jive is stale; try again shortly." };
    }
    if (Option.isNone(maybeSession)) {
      return { status: "unauthenticated", reason: "That session token is not valid for this organization." };
    }
    const session = maybeSession.value;
    if (session.organization !== input.organization) {
      return { status: "unauthenticated", reason: "That session token is not valid for this organization." };
    }
    if (session.expiresAt <= now) {
      return { status: "unauthenticated", reason: "That session has expired." };
    }
    const maybeRevoked = Option.fromNullOr(
      await ctx.db
        .query("revokedSyncedSessions")
        .withIndex("by_session_id", (q) => q.eq("sessionId", session.sessionId))
        .unique(),
    );
    if (Option.isSome(maybeRevoked)) {
      return { status: "unauthenticated", reason: "That session has been revoked." };
    }
    return {
      status: "authenticated",
      session: {
        sessionId: session.sessionId,
        accountId: session.accountId,
        maybeDeviceId: Option.fromUndefinedOr(session.deviceId),
        maybeDeviceName: Option.fromUndefinedOr(session.deviceName),
        expiresAt: session.expiresAt,
      },
    };
  } catch {
    return { status: "unauthenticated", reason: "Session sync is unavailable on this organization server." };
  }
};

/**
 * Resolves a derived per-organization session token (`jive_org_...`) in any Convex query, mutation, action, or HTTP action.
 *
 * In queries/mutations, reads `syncedSessions` directly via `ctx.db` (automatically subscribing reactive queries to
 * immediate revocation!). In actions/HTTP actions, hashes the token first and queries `sessionSync:_resolveSession` so
 * the plaintext derived token never crosses the internal query boundary.
 */
export const resolveSyncedSession = async (
  ctx: SessionSyncAuthCtx,
  input: {
    readonly organization: string;
    readonly sessionToken: string;
  },
  options: ResolveSyncedSessionOptions = RESOLVE_SYNCED_SESSION_DEFAULTS,
): Promise<SyncedSessionResolution> => {
  const token = input.sessionToken;
  if (
    typeof token !== "string" ||
    /\s/.test(token) ||
    token.startsWith(COMPUTE_SESSION_PREFIX) ||
    token.startsWith(CI_SESSION_PREFIX) ||
    !token.startsWith(ORG_SESSION_TOKEN_PREFIX) ||
    token.length <= ORG_SESSION_TOKEN_PREFIX.length
  ) {
    return {
      status: "unauthenticated",
      reason: "That session token is not valid for this organization.",
    };
  }
  const orgTokenHash = await sha256Hex(token);
  const now = Option.getOrElse(options.maybeNow, () => Date.now());
  if ("db" in ctx) {
    return await resolveSyncedSessionHashInDb(ctx, { organization: input.organization, orgTokenHash, now });
  }
  const ref = makeFunctionReference<"query", { readonly orgTokenHash: string; readonly now: number }, unknown>(`${options.sessionSyncModule}:_resolveSession`);
  try {
    const raw = await ctx.runQuery(ref, { orgTokenHash, now });
    const maybeDecoded = Schema.decodeUnknownOption(ResolvedSessionWire)(raw);
    if (Option.isNone(maybeDecoded)) {
      return { status: "unauthenticated", reason: "Session sync could not verify this session." };
    }
    const decoded = maybeDecoded.value;
    if (decoded.status !== "authenticated") return decoded;
    return {
      status: "authenticated",
      session: {
        sessionId: decoded.session.sessionId,
        accountId: decoded.session.accountId,
        maybeDeviceId: decoded.session.deviceId,
        maybeDeviceName: decoded.session.deviceName,
        expiresAt: decoded.session.expiresAt,
      },
    };
  } catch {
    return { status: "unauthenticated", reason: "Session sync is unavailable on this organization server." };
  }
};

/** Resolves a synced session from an HTTP request's `Authorization: Bearer <derivedOrgToken>` header. */
export const resolveBearerSyncedSession = async (
  ctx: SessionSyncAuthCtx,
  request: Request,
  input: { readonly organization: string },
  options: ResolveSyncedSessionOptions = RESOLVE_SYNCED_SESSION_DEFAULTS,
): Promise<SyncedSessionResolution> =>
  resolveSyncedSession(
    ctx,
    {
      organization: input.organization,
      sessionToken: Option.getOrElse(bearerTokenFromRequest(request), () => ""),
    },
    options,
  );
