import { httpActionGeneric, makeFunctionReference, type HttpRouter } from "convex/server";
import { Option, Predicate, Record, Schema } from "effect";
import { SESSION_SYNC_PATH, SESSION_SYNC_SECRET_VARIABLE, SESSION_SYNC_SIGNATURE_HEADER, SESSION_SYNC_TIMESTAMP_HEADER, verifySessionSyncPush } from "./crypto";
import type { SessionSyncEvent, SyncedSessionPayload } from "./functions";
import { DEFAULT_SESSION_SYNC_MODULE } from "./tables";

const MAX_SYNC_BODY_BYTES = 2 * 1024 * 1024;

export interface SessionSyncHttpOptions {
  readonly module: string;
  readonly findSecret: () => Option.Option<string>;
  readonly now: () => number;
}

export const SESSION_SYNC_HTTP_DEFAULTS: SessionSyncHttpOptions = {
  module: DEFAULT_SESSION_SYNC_MODULE,
  findSecret: () => Option.filter(Option.fromUndefinedOr(process.env[SESSION_SYNC_SECRET_VARIABLE]), (s) => s.length > 0),
  now: Date.now,
};

const SyncedPasskeySchema = Schema.Struct({
  credentialId: Schema.String.check(Schema.isMinLength(1)),
  publicKey: Schema.String.check(Schema.isMinLength(1)),
});

const SyncedSessionSchema = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMinLength(1)),
  accountId: Schema.String.check(Schema.isMinLength(1)),
  orgTokenHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  deviceId: Schema.OptionFromOptionalKey(Schema.String.check(Schema.isMinLength(1))),
  deviceName: Schema.OptionFromOptionalKey(Schema.String.check(Schema.isMinLength(1))),
  expiresAt: Schema.Number,
  passkeys: Schema.OptionFromOptionalKey(Schema.Array(SyncedPasskeySchema)),
});

const PushEnvelopeSchema = Schema.Struct({
  organization: Schema.String.check(Schema.isMinLength(1)),
  seq: Schema.Number,
  sentAt: Schema.Number,
  event: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("upsert"), session: SyncedSessionSchema }),
    Schema.Struct({ kind: Schema.Literal("revoke"), sessionId: Schema.String.check(Schema.isMinLength(1)), revokedAt: Schema.Number }),
    Schema.Struct({ kind: Schema.Literal("revokeAccount"), accountId: Schema.String.check(Schema.isMinLength(1)), revokedAt: Schema.Number }),
    Schema.Struct({ kind: Schema.Literal("heartbeat") }),
    Schema.Struct({ kind: Schema.Literal("snapshot"), sessions: Schema.Array(SyncedSessionSchema) }),
    Schema.Struct({ kind: Schema.Literal("syncPasskeys"), accountId: Schema.String.check(Schema.isMinLength(1)), passkeys: Schema.Array(SyncedPasskeySchema) }),
  ]),
});

const jsonResponse = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** Rejects any synced payload containing forbidden authorization claims (`role`, `permissions`, `capabilities`). */
const containsForbiddenAuthClaim = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(containsForbiddenAuthClaim);
  if (!Predicate.isObject(value)) return false;
  for (const [key, entry] of Object.entries(value)) {
    if (key === "role" || key === "permissions" || key === "capabilities" || key === "sessionToken") return true;
    if (containsForbiddenAuthClaim(entry)) return true;
  }
  return false;
};

const toWireSession = (session: typeof SyncedSessionSchema.Type): SyncedSessionPayload => ({
  sessionId: session.sessionId,
  accountId: session.accountId,
  orgTokenHash: session.orgTokenHash,
  ...Record.getSomes({ deviceId: session.deviceId, deviceName: session.deviceName }),
  expiresAt: session.expiresAt,
  ...Record.getSomes({ passkeys: Option.map(session.passkeys, (list) => [...list]) }),
});

const toWireEvent = (event: (typeof PushEnvelopeSchema.Type)["event"]): SessionSyncEvent => {
  switch (event.kind) {
    case "upsert":
      return { kind: "upsert", session: toWireSession(event.session) };
    case "revoke":
      return { kind: "revoke", sessionId: event.sessionId, revokedAt: event.revokedAt };
    case "revokeAccount":
      return { kind: "revokeAccount", accountId: event.accountId, revokedAt: event.revokedAt };
    case "heartbeat":
      return { kind: "heartbeat" };
    case "snapshot":
      return { kind: "snapshot", sessions: event.sessions.map(toWireSession) };
    case "syncPasskeys":
      return { kind: "syncPasskeys", accountId: event.accountId, passkeys: [...event.passkeys] };
  }
};

/**
 * Authenticated HTTP endpoint `POST /jive/session-sync` receiving session lifecycle pushes from `@jive-sh/server`.
 */
export const sessionSyncHttp = (input: { readonly organization: string }, options: SessionSyncHttpOptions = SESSION_SYNC_HTTP_DEFAULTS) => {
  const { module: moduleName, findSecret, now: nowOf } = options;
  const applyEvent = makeFunctionReference<"mutation", { readonly seq: number; readonly sentAt: number; readonly event: SessionSyncEvent }>(
    `${moduleName}:_applyEvent`,
  );

  return httpActionGeneric(async (ctx, request) => {
    const maybeSecret = findSecret();
    if (Option.isNone(maybeSecret)) {
      return jsonResponse(503, { error: "Session sync secret is not configured." });
    }
    const maybeTimestamp = Option.fromNullOr(request.headers.get(SESSION_SYNC_TIMESTAMP_HEADER));
    const maybeSignature = Option.fromNullOr(request.headers.get(SESSION_SYNC_SIGNATURE_HEADER));
    if (Option.isNone(maybeTimestamp) || Option.isNone(maybeSignature)) {
      return jsonResponse(401, { error: "Missing session sync signature headers." });
    }
    const timestamp = Number(maybeTimestamp.value);
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_SYNC_BODY_BYTES) {
      return jsonResponse(413, { error: "Session sync payload is too large." });
    }
    const valid = await verifySessionSyncPush({
      secret: maybeSecret.value,
      timestamp,
      rawBody,
      signature: maybeSignature.value,
      now: nowOf(),
    });
    if (!valid) {
      return jsonResponse(401, { error: "Invalid session sync signature." });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse(400, { error: "Session sync body must be valid JSON." });
    }
    if (containsForbiddenAuthClaim(parsed)) {
      return jsonResponse(400, { error: "Session sync payloads may not carry role, permissions, or raw session tokens." });
    }
    const maybeEnvelope = Schema.decodeUnknownOption(PushEnvelopeSchema)(parsed);
    if (Option.isNone(maybeEnvelope)) {
      return jsonResponse(400, { error: "Malformed session sync envelope." });
    }
    const envelope = maybeEnvelope.value;
    if (envelope.organization !== input.organization) {
      return jsonResponse(403, { error: "Organization mismatch." });
    }
    await ctx.runMutation(applyEvent, {
      seq: envelope.seq,
      sentAt: envelope.sentAt,
      event: toWireEvent(envelope.event),
    });
    return jsonResponse(200, { ok: true });
  });
};

/** Mounts `POST /jive/session-sync` on an organization's Convex `httpRouter`. */
export const installSessionSyncHttp = (
  http: HttpRouter,
  input: { readonly organization: string },
  options: SessionSyncHttpOptions = SESSION_SYNC_HTTP_DEFAULTS,
): void => {
  http.route({
    path: SESSION_SYNC_PATH,
    method: "POST",
    handler: sessionSyncHttp(input, options),
  });
};
