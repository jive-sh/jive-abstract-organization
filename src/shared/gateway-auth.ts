import { Option } from "effect";

/**
 * Mutual request authentication between Jive organizations and the Connector Gateway.
 *
 * Pure Web Crypto (`crypto.subtle`) with zero Node-specific imports so the exact same implementation runs in
 * Cloudflare Workers, Convex actions/HTTP handlers, and Bun tests. Byte-for-byte compatible with
 * `jive-abstract-connector` v1 gateway auth: supports both HMAC-SHA256 and Ed25519 signing/verification, explicit
 * directional domain separation (`org->gateway` vs `gateway->org`) to prevent reflection attacks, query-string
 * canonicalization, constant-time body SHA-256 verification, dual-key rotation (`active` / `retiring` / `revoked`),
 * ±5 minute clock-skew bounds, atomic replay protection via `GatewayNonceStore`, and optional Cloudflare Access
 * service token headers.
 */

export const GATEWAY_AUTH_VERSION = "1";
export const GATEWAY_MAX_CLOCK_SKEW_MS = 300_000;
export const GATEWAY_NONCE_TTL_MS = 600_000;

export const GATEWAY_HEADERS = {
  version: "X-Jive-Auth-Version",
  scheme: "X-Jive-Auth-Scheme",
  orgId: "X-Jive-Org-Id",
  keyId: "X-Jive-Key-Id",
  timestamp: "X-Jive-Timestamp",
  nonce: "X-Jive-Nonce",
  bodySha256: "X-Jive-Body-SHA256",
  signature: "X-Jive-Signature",
} as const;

export const CF_ACCESS_HEADERS = {
  clientId: "CF-Access-Client-Id",
  clientSecret: "CF-Access-Client-Secret",
} as const;

export const GATEWAY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const GATEWAY_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const GATEWAY_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const HTTP_METHOD_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const TIMESTAMP_MS_PATTERN = /^(?:0|[1-9][0-9]{0,15})$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const HMAC_SIGNATURE_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const ED25519_RAW_PUBLIC_KEY_BYTES = 32;
const ED25519_SPKI_PUBLIC_KEY_BYTES = 44;
const GENERATED_NONCE_BYTES = 16;

export type GatewayHeaderName = (typeof GATEWAY_HEADERS)[keyof typeof GATEWAY_HEADERS];
export type GatewayAuthHeaders = Readonly<Record<GatewayHeaderName, string>>;
export type GatewayAuthDirection = "org->gateway" | "gateway->org";
export type GatewayAuthScheme = "hmac-sha256" | "ed25519";
export type GatewayKeyStatus = "active" | "retiring" | "revoked";

export interface CloudflareAccessServiceToken {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface HmacGatewaySigningKey {
  readonly keyId: string;
  readonly scheme: "hmac-sha256";
  /** Raw HMAC-SHA256 secret bytes or a pre-imported Web Crypto `CryptoKey`. */
  readonly key: CryptoKey | Uint8Array;
}

export interface Ed25519GatewaySigningKey {
  readonly keyId: string;
  readonly scheme: "ed25519";
  /** PKCS#8 DER-encoded Ed25519 private key bytes or a pre-imported Web Crypto `CryptoKey`. */
  readonly key: CryptoKey | Uint8Array;
}

export type GatewaySigningKey = HmacGatewaySigningKey | Ed25519GatewaySigningKey;

export interface HmacGatewayVerificationKey {
  readonly keyId: string;
  readonly scheme: "hmac-sha256";
  /** Raw HMAC-SHA256 secret bytes or a pre-imported Web Crypto `CryptoKey`. */
  readonly key: CryptoKey | Uint8Array;
  readonly status: GatewayKeyStatus;
  readonly maybeExpiresAtMs: Option.Option<number>;
}

export interface Ed25519GatewayVerificationKey {
  readonly keyId: string;
  readonly scheme: "ed25519";
  /** 32-byte raw or 44-byte SPKI Ed25519 public key bytes, or a pre-imported Web Crypto `CryptoKey`. */
  readonly key: CryptoKey | Uint8Array;
  readonly status: GatewayKeyStatus;
  readonly maybeExpiresAtMs: Option.Option<number>;
}

export type GatewayVerificationKey = HmacGatewayVerificationKey | Ed25519GatewayVerificationKey;

export type GatewayNonceRecord = {
  readonly orgUuid: string;
  readonly direction: GatewayAuthDirection;
  readonly keyId: string;
  readonly nonce: string;
  readonly expiresAtMs: number;
  readonly nowMs: number;
};

export interface GatewayNonceStore {
  /** Atomically records `nonce` if unseen/unexpired and returns `true`; returns `false` on replay. */
  readonly recordIfFresh: (record: GatewayNonceRecord) => Promise<boolean> | boolean;
}

export interface GatewayKeyLookupInput {
  readonly orgUuid: string;
  readonly keyId: string;
  readonly direction: GatewayAuthDirection;
}

export type GatewayKeyResolver = (input: GatewayKeyLookupInput) => Promise<Option.Option<GatewayVerificationKey>> | Option.Option<GatewayVerificationKey>;

export interface GatewayCanonicalSigningInput {
  readonly version: string;
  readonly direction: GatewayAuthDirection;
  readonly method: string;
  readonly pathAndQuery: string;
  readonly orgUuid: string;
  readonly keyId: string;
  readonly timestampMs: number;
  readonly nonce: string;
  readonly bodySha256: string;
}

export interface SignGatewayRequestInput {
  readonly direction: GatewayAuthDirection;
  readonly method: string;
  readonly url: string | URL;
  readonly orgUuid: string;
  readonly body: Uint8Array | string;
  readonly signingKey: GatewaySigningKey;
  readonly maybeTimestampMs: Option.Option<number>;
  readonly maybeNonce: Option.Option<string>;
}

export interface VerifyGatewayRequestInput {
  readonly expectedDirection: GatewayAuthDirection;
  readonly method: string;
  readonly url: string | URL;
  readonly headers: Headers | Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
  readonly resolveKey: GatewayKeyResolver;
  readonly nonceStore: GatewayNonceStore;
  readonly maybeNowMs: Option.Option<number>;
  readonly maybeMaxClockSkewMs: Option.Option<number>;
  readonly maybeNonceTtlMs: Option.Option<number>;
}

export type GatewayAuthRejectionCode =
  | "missing_header"
  | "unsupported_version"
  | "unsupported_scheme"
  | "invalid_org_id"
  | "invalid_key_id"
  | "invalid_timestamp"
  | "timestamp_out_of_range"
  | "invalid_nonce"
  | "invalid_body_hash"
  | "body_hash_mismatch"
  | "invalid_signature_format"
  | "unknown_key"
  | "key_revoked"
  | "key_expired"
  | "scheme_mismatch"
  | "invalid_signature"
  | "replayed_nonce";

export interface GatewayAuthVerifiedResult {
  readonly status: "verified";
  readonly orgUuid: string;
  readonly keyId: string;
  readonly direction: GatewayAuthDirection;
  readonly scheme: GatewayAuthScheme;
  readonly timestampMs: number;
  readonly nonce: string;
}

export interface GatewayAuthRejectedResult {
  readonly status: "rejected";
  readonly code: GatewayAuthRejectionCode;
  readonly reason: string;
}

export type GatewayAuthVerificationResult = GatewayAuthVerifiedResult | GatewayAuthRejectedResult;

const textEncoder = new TextEncoder();

const toArrayBufferBytes = (input: Uint8Array | string): Uint8Array<ArrayBuffer> => {
  return typeof input === "string" ? textEncoder.encode(input) : Uint8Array.from(input);
};

/** Encodes raw bytes into unpadded RFC 4648 base64url text. */
export function gatewayEncodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strictly decodes unpadded canonical base64url text into raw bytes. */
export function gatewayDecodeBase64Url(text: string): Option.Option<Uint8Array<ArrayBuffer>> {
  if (!BASE64URL_PATTERN.test(text) || text.length % 4 === 1) {
    return Option.none();
  }
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const decoded = Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
    return gatewayEncodeBase64Url(decoded) === text ? Option.some(decoded) : Option.none();
  } catch {
    return Option.none();
  }
}

/** Compares two byte arrays in constant time (always scanning the maximum length of both inputs). */
export function gatewayConstantTimeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  let diff = left.byteLength ^ right.byteLength;
  const maxLength = Math.max(left.byteLength, right.byteLength);
  for (let index = 0; index < maxLength; index += 1) {
    const leftByte = Option.getOrElse(Option.fromUndefinedOr(left[index]), () => 0);
    const rightByte = Option.getOrElse(Option.fromUndefinedOr(right[index]), () => 0);
    diff |= leftByte ^ rightByte;
  }
  return diff === 0;
}

const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const readHeader = (headers: Headers | Readonly<Record<string, string>>, name: string): Option.Option<string> => {
  if (headers instanceof Headers) {
    return Option.fromNullOr(headers.get(name));
  }
  const target = name.toLowerCase();
  let maybeMatched = Option.none<string>();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Option.isSome(maybeMatched)) {
        return Option.none();
      }
      maybeMatched = Option.some(value);
    }
  }
  return maybeMatched;
};

const parseScheme = (value: string): Option.Option<GatewayAuthScheme> => (value === "hmac-sha256" || value === "ed25519" ? Option.some(value) : Option.none());

const expectedSignatureBytesFor = (scheme: GatewayAuthScheme): number => (scheme === "hmac-sha256" ? HMAC_SIGNATURE_BYTES : ED25519_SIGNATURE_BYTES);

const importSigningCryptoKey = async (signingKey: GatewaySigningKey): Promise<CryptoKey> => {
  if (!(signingKey.key instanceof Uint8Array)) {
    return signingKey.key;
  }
  if (signingKey.scheme === "hmac-sha256") {
    if (signingKey.key.byteLength === 0) {
      throw new Error("HMAC-SHA256 signing key must not be empty");
    }
    return await crypto.subtle.importKey("raw", Uint8Array.from(signingKey.key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }
  if (signingKey.key.byteLength === 0) {
    throw new Error("Ed25519 signing key must not be empty");
  }
  return await crypto.subtle.importKey("pkcs8", Uint8Array.from(signingKey.key), { name: "Ed25519" }, false, ["sign"]);
};

const importVerificationCryptoKey = async (verificationKey: GatewayVerificationKey): Promise<Option.Option<CryptoKey>> => {
  if (!(verificationKey.key instanceof Uint8Array)) {
    return Option.some(verificationKey.key);
  }
  try {
    if (verificationKey.scheme === "hmac-sha256") {
      if (verificationKey.key.byteLength === 0) {
        return Option.none();
      }
      return Option.some(await crypto.subtle.importKey("raw", Uint8Array.from(verificationKey.key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]));
    }
    if (verificationKey.key.byteLength === ED25519_RAW_PUBLIC_KEY_BYTES) {
      return Option.some(await crypto.subtle.importKey("raw", Uint8Array.from(verificationKey.key), { name: "Ed25519" }, false, ["verify"]));
    }
    if (verificationKey.key.byteLength === ED25519_SPKI_PUBLIC_KEY_BYTES) {
      return Option.some(await crypto.subtle.importKey("spki", Uint8Array.from(verificationKey.key), { name: "Ed25519" }, false, ["verify"]));
    }
    return Option.none();
  } catch {
    return Option.none();
  }
};

const rejected = (code: GatewayAuthRejectionCode, reason: string): GatewayAuthVerificationResult => {
  return {
    status: "rejected",
    code,
    reason,
  };
};

/** Generates a 128-bit cryptographically random base64url request nonce. */
export function generateGatewayNonce(): string {
  return gatewayEncodeBase64Url(crypto.getRandomValues(new Uint8Array(GENERATED_NONCE_BYTES)));
}

/**
 * Returns the canonical pathname and lexicographically sorted query string for `url`.
 * Duplicate query parameter keys are tie-broken lexicographically by value (code-unit order).
 */
export function canonicalPathAndQuery(url: string | URL): string {
  const parsed = url instanceof URL ? url : new URL(url, "https://gateway.invalid");
  const sortedEntries = [...parsed.searchParams.entries()].sort(([leftKey, leftValue], [rightKey, rightValue]) => {
    const keyOrder = compareCodeUnits(leftKey, rightKey);
    return keyOrder !== 0 ? keyOrder : compareCodeUnits(leftValue, rightValue);
  });
  const canonicalParams = new URLSearchParams();
  for (const [key, value] of sortedEntries) {
    canonicalParams.append(key, value);
  }
  const query = canonicalParams.toString();
  return query.length > 0 ? `${parsed.pathname}?${query}` : parsed.pathname;
}

/** Computes the lowercase 64-character hexadecimal SHA-256 digest of `bytes`. */
export async function gatewaySha256Hex(bytes: Uint8Array | string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBufferBytes(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Builds the exact 9-line LF-joined v1 canonical signing string:
 * 1. Auth version (`"1"`)
 * 2. Direction (`"org->gateway"` | `"gateway->org"`)
 * 3. Uppercase HTTP method
 * 4. Canonical path and sorted query string
 * 5. Organization UUID
 * 6. Key ID
 * 7. Request timestamp (Unix epoch milliseconds)
 * 8. Request nonce
 * 9. Lowercase hex SHA-256 of the raw request body
 */
export function canonicalSigningString(input: GatewayCanonicalSigningInput): string {
  return [
    input.version,
    input.direction,
    input.method.toUpperCase(),
    input.pathAndQuery,
    input.orgUuid,
    input.keyId,
    String(input.timestampMs),
    input.nonce,
    input.bodySha256,
  ].join("\n");
}

/** In-memory `GatewayNonceStore` with TTL expiry pruning, suitable for tests and single-isolate runtimes. */
export function inMemoryGatewayNonceStore(): GatewayNonceStore {
  const seen = new Map<string, number>();
  return {
    recordIfFresh: (record) => {
      for (const [key, expiresAtMs] of seen.entries()) {
        if (expiresAtMs <= record.nowMs) {
          seen.delete(key);
        }
      }
      const cacheKey = `${record.orgUuid}:${record.direction}:${record.nonce}`;
      const maybeExisting = Option.fromUndefinedOr(seen.get(cacheKey));
      if (Option.isSome(maybeExisting) && maybeExisting.value > record.nowMs) {
        return false;
      }
      seen.set(cacheKey, record.expiresAtMs);
      return true;
    },
  };
}

/** Builds optional Cloudflare Access service token HTTP headers when configured. */
export function cloudflareAccessHeaders(maybeToken: Option.Option<CloudflareAccessServiceToken>): Readonly<Record<string, string>> {
  if (Option.isNone(maybeToken)) {
    return {};
  }
  const clientId = maybeToken.value.clientId.trim();
  const clientSecret = maybeToken.value.clientSecret.trim();
  if (clientId.length === 0 || clientSecret.length === 0) {
    throw new Error("Cloudflare Access service token clientId and clientSecret must be non-empty");
  }
  return {
    [CF_ACCESS_HEADERS.clientId]: clientId,
    [CF_ACCESS_HEADERS.clientSecret]: clientSecret,
  };
}

/** Signs an outbound HTTP request with the v1 Gateway mutual-authentication headers (`hmac-sha256` or `ed25519`). */
export async function signGatewayRequest(input: SignGatewayRequestInput): Promise<GatewayAuthHeaders> {
  const method = input.method.trim().toUpperCase();
  if (!HTTP_METHOD_PATTERN.test(method)) {
    throw new Error(`Invalid HTTP method ${JSON.stringify(input.method)}`);
  }
  if (!GATEWAY_UUID_PATTERN.test(input.orgUuid)) {
    throw new Error(`Invalid organization UUID ${JSON.stringify(input.orgUuid)}`);
  }
  if (!GATEWAY_KEY_ID_PATTERN.test(input.signingKey.keyId)) {
    throw new Error(`Invalid signing key ID ${JSON.stringify(input.signingKey.keyId)}`);
  }
  const timestampMs = Option.getOrElse(input.maybeTimestampMs, () => Date.now());
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {
    throw new Error(`Invalid timestampMs ${String(timestampMs)}`);
  }
  const nonce = Option.getOrElse(input.maybeNonce, () => generateGatewayNonce());
  if (!GATEWAY_NONCE_PATTERN.test(nonce)) {
    throw new Error(`Invalid nonce ${JSON.stringify(nonce)}`);
  }

  const bodySha256 = await gatewaySha256Hex(input.body);
  const pathAndQuery = canonicalPathAndQuery(input.url);
  const signingPayload = canonicalSigningString({
    version: GATEWAY_AUTH_VERSION,
    direction: input.direction,
    method,
    pathAndQuery,
    orgUuid: input.orgUuid,
    keyId: input.signingKey.keyId,
    timestampMs,
    nonce,
    bodySha256,
  });

  const cryptoKey = await importSigningCryptoKey(input.signingKey);
  const algorithm = input.signingKey.scheme === "hmac-sha256" ? "HMAC" : { name: "Ed25519" };
  const signatureBuffer = await crypto.subtle.sign(algorithm, cryptoKey, toArrayBufferBytes(signingPayload));
  const signature = gatewayEncodeBase64Url(new Uint8Array(signatureBuffer));

  return {
    [GATEWAY_HEADERS.version]: GATEWAY_AUTH_VERSION,
    [GATEWAY_HEADERS.scheme]: input.signingKey.scheme,
    [GATEWAY_HEADERS.orgId]: input.orgUuid,
    [GATEWAY_HEADERS.keyId]: input.signingKey.keyId,
    [GATEWAY_HEADERS.timestamp]: String(timestampMs),
    [GATEWAY_HEADERS.nonce]: nonce,
    [GATEWAY_HEADERS.bodySha256]: bodySha256,
    [GATEWAY_HEADERS.signature]: signature,
  };
}

/**
 * Verifies an inbound signed Gateway HTTP request.
 *
 * Enforces header presence/format, org UUID and key ID validation, ±5m clock skew (configurable), constant-time raw
 * body SHA-256 matching, key status (`active` / `retiring` before expiry, rejecting `revoked` or expired keys),
 * cryptographic signature verification bound to `expectedDirection`, and atomic replay protection via `nonceStore`
 * (checked only after signature verification succeeds so unauthenticated traffic cannot pollute the nonce store).
 */
export async function verifyGatewayRequest(input: VerifyGatewayRequestInput): Promise<GatewayAuthVerificationResult> {
  const maybeVersion = readHeader(input.headers, GATEWAY_HEADERS.version);
  if (Option.isNone(maybeVersion)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.version}`);
  }
  if (maybeVersion.value !== GATEWAY_AUTH_VERSION) {
    return rejected("unsupported_version", `Unsupported auth version ${JSON.stringify(maybeVersion.value)}`);
  }

  const maybeSchemeHeader = readHeader(input.headers, GATEWAY_HEADERS.scheme);
  if (Option.isNone(maybeSchemeHeader)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.scheme}`);
  }
  const maybeScheme = parseScheme(maybeSchemeHeader.value);
  if (Option.isNone(maybeScheme)) {
    return rejected("unsupported_scheme", `Unsupported auth scheme ${JSON.stringify(maybeSchemeHeader.value)}`);
  }
  const scheme = maybeScheme.value;

  const maybeOrgUuid = readHeader(input.headers, GATEWAY_HEADERS.orgId);
  if (Option.isNone(maybeOrgUuid)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.orgId}`);
  }
  const orgUuid = maybeOrgUuid.value;
  if (!GATEWAY_UUID_PATTERN.test(orgUuid)) {
    return rejected("invalid_org_id", `Invalid organization UUID in ${GATEWAY_HEADERS.orgId}`);
  }

  const maybeKeyId = readHeader(input.headers, GATEWAY_HEADERS.keyId);
  if (Option.isNone(maybeKeyId)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.keyId}`);
  }
  const keyId = maybeKeyId.value;
  if (!GATEWAY_KEY_ID_PATTERN.test(keyId)) {
    return rejected("invalid_key_id", `Invalid key ID in ${GATEWAY_HEADERS.keyId}`);
  }

  const maybeTimestampHeader = readHeader(input.headers, GATEWAY_HEADERS.timestamp);
  if (Option.isNone(maybeTimestampHeader)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.timestamp}`);
  }
  if (!TIMESTAMP_MS_PATTERN.test(maybeTimestampHeader.value)) {
    return rejected("invalid_timestamp", `Invalid Unix millisecond timestamp in ${GATEWAY_HEADERS.timestamp}`);
  }
  const timestampMs = Number(maybeTimestampHeader.value);
  if (!Number.isSafeInteger(timestampMs)) {
    return rejected("invalid_timestamp", `Timestamp in ${GATEWAY_HEADERS.timestamp} is out of safe integer range`);
  }

  const nowMs = Option.getOrElse(input.maybeNowMs, () => Date.now());
  const maxClockSkewMs = Option.getOrElse(input.maybeMaxClockSkewMs, () => GATEWAY_MAX_CLOCK_SKEW_MS);
  if (Math.abs(nowMs - timestampMs) > maxClockSkewMs) {
    return rejected("timestamp_out_of_range", `Request timestamp is outside the allowed ±${maxClockSkewMs}ms clock-skew window`);
  }

  const maybeNonce = readHeader(input.headers, GATEWAY_HEADERS.nonce);
  if (Option.isNone(maybeNonce)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.nonce}`);
  }
  const nonce = maybeNonce.value;
  if (!GATEWAY_NONCE_PATTERN.test(nonce)) {
    return rejected("invalid_nonce", `Invalid nonce format in ${GATEWAY_HEADERS.nonce}`);
  }

  const maybeBodySha256 = readHeader(input.headers, GATEWAY_HEADERS.bodySha256);
  if (Option.isNone(maybeBodySha256)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.bodySha256}`);
  }
  const bodySha256Header = maybeBodySha256.value;
  if (!SHA256_HEX_PATTERN.test(bodySha256Header)) {
    return rejected("invalid_body_hash", `Invalid SHA-256 hex digest in ${GATEWAY_HEADERS.bodySha256}`);
  }

  const maybeSignatureHeader = readHeader(input.headers, GATEWAY_HEADERS.signature);
  if (Option.isNone(maybeSignatureHeader)) {
    return rejected("missing_header", `Missing required header ${GATEWAY_HEADERS.signature}`);
  }
  const maybeSignatureBytes = gatewayDecodeBase64Url(maybeSignatureHeader.value);
  if (Option.isNone(maybeSignatureBytes) || maybeSignatureBytes.value.byteLength !== expectedSignatureBytesFor(scheme)) {
    return rejected("invalid_signature_format", `Malformed signature in ${GATEWAY_HEADERS.signature}`);
  }
  const signatureBytes = maybeSignatureBytes.value;

  const actualBodySha256 = await gatewaySha256Hex(input.body);
  if (!gatewayConstantTimeEqualBytes(toArrayBufferBytes(bodySha256Header), toArrayBufferBytes(actualBodySha256))) {
    return rejected("body_hash_mismatch", `Request body SHA-256 does not match ${GATEWAY_HEADERS.bodySha256}`);
  }

  const maybeKey = await input.resolveKey({ orgUuid, keyId, direction: input.expectedDirection });
  if (Option.isNone(maybeKey)) {
    return rejected("unknown_key", `Unknown verification key ${JSON.stringify(keyId)}`);
  }
  const verificationKey = maybeKey.value;
  if (verificationKey.status === "revoked") {
    return rejected("key_revoked", `Verification key ${JSON.stringify(keyId)} has been revoked`);
  }
  if (Option.isSome(verificationKey.maybeExpiresAtMs) && nowMs >= verificationKey.maybeExpiresAtMs.value) {
    return rejected("key_expired", `Verification key ${JSON.stringify(keyId)} has expired`);
  }
  if (verificationKey.scheme !== scheme) {
    return rejected("scheme_mismatch", `Auth scheme ${JSON.stringify(scheme)} does not match registered key scheme`);
  }

  const maybeCryptoKey = await importVerificationCryptoKey(verificationKey);
  if (Option.isNone(maybeCryptoKey)) {
    return rejected("invalid_signature", `Verification key ${JSON.stringify(keyId)} material is unusable`);
  }

  const signingPayload = canonicalSigningString({
    version: GATEWAY_AUTH_VERSION,
    direction: input.expectedDirection,
    method: input.method.trim().toUpperCase(),
    pathAndQuery: canonicalPathAndQuery(input.url),
    orgUuid,
    keyId,
    timestampMs,
    nonce,
    bodySha256: bodySha256Header,
  });

  const algorithm = scheme === "hmac-sha256" ? "HMAC" : { name: "Ed25519" };
  let isSignatureValid: boolean;
  try {
    isSignatureValid = await crypto.subtle.verify(algorithm, maybeCryptoKey.value, signatureBytes, toArrayBufferBytes(signingPayload));
  } catch {
    return rejected("invalid_signature", "Cryptographic signature verification failed");
  }
  if (!isSignatureValid) {
    return rejected("invalid_signature", "Request signature is invalid");
  }

  const nonceTtlMs = Option.getOrElse(input.maybeNonceTtlMs, () => GATEWAY_NONCE_TTL_MS);
  const isFresh = await input.nonceStore.recordIfFresh({
    orgUuid,
    direction: input.expectedDirection,
    keyId,
    nonce,
    expiresAtMs: timestampMs + nonceTtlMs,
    nowMs,
  });
  if (!isFresh) {
    return rejected("replayed_nonce", `Request nonce ${JSON.stringify(nonce)} has already been used`);
  }

  return {
    status: "verified",
    orgUuid,
    keyId,
    direction: input.expectedDirection,
    scheme,
    timestampMs,
    nonce,
  };
}
