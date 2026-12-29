import { Option } from "effect";
import { SESSION_SYNC_SECRET_VARIABLE } from "../../src/shared/session-sync";

export { SESSION_SYNC_SECRET_VARIABLE };

/**
 * Domain-separated per-organization session credentials and signed session-sync pushes.
 *
 * Matches `@jive-sh/server` byte-for-byte:
 * 1. `orgMaster    = HMAC-SHA256(key = UTF8(sessionToken), data = UTF8("jive-org-master-v1"))`
 * 2. `orgToken     = "jive_org_" + base64url(HMAC-SHA256(key = orgMaster, data = UTF8("jive-org-session-v1:" + organization)))`
 * 3. `orgTokenHash = sha256Hex(orgToken)`
 */

export const ORG_MASTER_LABEL = "jive-org-master-v1";
export const ORG_SESSION_LABEL_PREFIX = "jive-org-session-v1:";
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

export const SESSION_SYNC_PATH = "/jive/session-sync";
export const SESSION_SYNC_TIMESTAMP_HEADER = "x-jive-sync-timestamp";
export const SESSION_SYNC_SIGNATURE_HEADER = "x-jive-sync-signature";
export const SESSION_SYNC_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;
/** Fail closed if no sync event or heartbeat has arrived from `@jive-sh/server` within 5 minutes. */
export const STALE_SYNC_CUTOFF_MS = 5 * 60 * 1000;

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const fromBase64Url = (encoded: string): Uint8Array<ArrayBuffer> => {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
};

const hmacSha256 = async (keyBytes: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
};

export const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
};

/** Computes lowercase hex SHA-256 of UTF-8 `value`. */
export const sha256Hex = async (value: string): Promise<string> => toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));

/** Derives the intermediate organization master secret (base64url) from a raw Jive session token. */
export const deriveOrgMaster = async (sessionToken: string): Promise<string> => toBase64Url(await hmacSha256(encoder.encode(sessionToken), ORG_MASTER_LABEL));

/** Derives the per-organization bearer credential (`jive_org_...`) from a raw Jive session token. */
export const deriveOrgSessionToken = async (sessionToken: string, organization: string): Promise<string> => {
  const orgMaster = await deriveOrgMaster(sessionToken);
  const derived = await hmacSha256(fromBase64Url(orgMaster), ORG_SESSION_LABEL_PREFIX + organization);
  return ORG_SESSION_TOKEN_PREFIX + toBase64Url(derived);
};

/** Computes `sha256Hex(deriveOrgSessionToken(sessionToken, organization))`. */
export const deriveOrgSessionTokenHash = async (sessionToken: string, organization: string): Promise<string> =>
  sha256Hex(await deriveOrgSessionToken(sessionToken, organization));

/** Signs a session-sync push body with the shared secret (`v1=<hex>`). */
export const signSessionSyncPush = async (input: { readonly secret: string; readonly timestamp: number; readonly rawBody: string }): Promise<string> => {
  const mac = await hmacSha256(encoder.encode(input.secret), `${input.timestamp}.${input.rawBody}`);
  return `v1=${toHex(mac)}`;
};

/** Verifies a signed session-sync HTTP push within the ±5m replay window using constant-time comparison. */
export const verifySessionSyncPush = async (input: {
  readonly secret: string;
  readonly timestamp: number;
  readonly rawBody: string;
  readonly signature: string;
  readonly now: number;
}): Promise<boolean> => {
  if (input.secret.length === 0 || !Number.isSafeInteger(input.timestamp)) return false;
  if (Math.abs(input.now - input.timestamp) > SESSION_SYNC_SIGNATURE_WINDOW_MS) return false;
  const expected = await signSessionSyncPush({ secret: input.secret, timestamp: input.timestamp, rawBody: input.rawBody });
  return constantTimeEqual(expected, input.signature);
};

/** Extracts a bearer token from an HTTP `Authorization` header, if present and non-empty. */
export const bearerTokenFromRequest = (request: Request): Option.Option<string> =>
  Option.flatMap(Option.fromNullOr(request.headers.get("authorization")), (header) =>
    Option.flatMap(Option.fromNullOr(/^Bearer\s+(\S+)$/i.exec(header.trim())), (match) => Option.fromUndefinedOr(match[1])),
  );

/** A compute credential has a separate domain from both sync pushes and account sessions. */
export const COMPUTE_SESSION_PREFIX = ORG_SESSION_TOKEN_PREFIX + "compute.";

export const getWorkerSessionToken = async (input: {
  readonly organization: string;
  readonly worker: string;
  readonly workflow: string;
  readonly expiresAt: number;
}): Promise<string> => {
  const secret = Option.getOrThrowWith(
    Option.filter(Option.fromUndefinedOr(process.env[SESSION_SYNC_SECRET_VARIABLE]), (value) => value.length > 0),
    () => new Error("Session sync secret is not configured."),
  );
  const { organization, worker, workflow, expiresAt } = input;
  const message = "jive-compute-session-v1:" + JSON.stringify([organization, worker, workflow, expiresAt]);
  const mac = await hmacSha256(encoder.encode(secret), message);
  return COMPUTE_SESSION_PREFIX + toBase64Url(encoder.encode(JSON.stringify([worker, workflow]))) + "." + toBase64Url(mac);
};

export const decodeWorkerScope = (encoded: string): unknown => JSON.parse(new TextDecoder().decode(fromBase64Url(encoded)));
