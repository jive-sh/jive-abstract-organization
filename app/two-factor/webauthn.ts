import { Option, Schema } from "effect";
import { constantTimeEqual } from "../session-sync/crypto";

/** Default WebAuthn relying party ID matching `@jive-sh/server` in production. */
export const DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID = "jive.sh";

/** Default WebAuthn origin matching `@jive-sh/server` in production. */
export const DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN = "https://jive.sh";

/** Optional deployment environment variable overriding the expected WebAuthn RP ID for 2FA approvals. */
export const TWO_FACTOR_WEBAUTHN_RP_ID_VARIABLE = "TWO_FACTOR_WEBAUTHN_RP_ID";

/** Optional deployment environment variable (comma-separated) overriding expected WebAuthn origins for 2FA approvals. */
export const TWO_FACTOR_WEBAUTHN_ORIGINS_VARIABLE = "TWO_FACTOR_WEBAUTHN_ORIGINS";

/** Relying-party verification policy for organization 2FA WebAuthn assertions. */
export interface TwoFactorWebAuthnConfig {
  readonly rpId: string;
  readonly expectedOrigins: ReadonlyArray<string>;
  readonly requireUserVerification: boolean;
}

/** Public passkey credential registered to an account (COSE base64url or SPKI base64/base64url). */
export interface RegisteredPasskey {
  readonly credentialId: string;
  readonly publicKey: string;
}

/** Decoded WebAuthn `AuthenticationResponseJSON` assertion. */
export interface WebAuthnAssertion {
  readonly id: string;
  readonly maybeRawId: Option.Option<string>;
  readonly type: "public-key";
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly maybeUserHandle: Option.Option<string>;
  };
}

/** Input to `verifyWebAuthnAssertion`. */
export interface VerifyWebAuthnAssertionInput {
  readonly assertion: WebAuthnAssertion;
  readonly credential: RegisteredPasskey;
  readonly expectedChallenge: string;
  readonly expectedRpId: string;
  readonly expectedOrigins: ReadonlyArray<string>;
  readonly requireUserVerification: boolean;
}

/** Outcome of cryptographic WebAuthn assertion verification. */
export type VerifyWebAuthnAssertionOutcome =
  | { readonly verified: true; readonly credentialId: string; readonly signCount: number }
  | { readonly verified: false; readonly reason: string };

const MIN_AUTHENTICATOR_DATA_BYTES = 37;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const COSE_KTY_OKP = 1;
const COSE_KTY_EC2 = 2;
const COSE_KTY_RSA = 3;
const COSE_ALG_ES256 = -7;
const COSE_ALG_EDDSA = -8;
const COSE_ALG_RS256 = -257;
const COSE_CRV_P256 = 1;
const COSE_CRV_ED25519 = 6;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const textEncoder = new TextEncoder();

const WebAuthnAssertionWireSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  rawId: Schema.OptionFromOptionalKey(Schema.String.check(Schema.isMinLength(1))),
  type: Schema.Literal("public-key"),
  response: Schema.Struct({
    clientDataJSON: Schema.String.check(Schema.isMinLength(1)),
    authenticatorData: Schema.String.check(Schema.isMinLength(1)),
    signature: Schema.String.check(Schema.isMinLength(1)),
    userHandle: Schema.OptionFromOptionalNullOr(Schema.String),
  }),
});

const ClientDataSchema = Schema.Struct({
  type: Schema.String,
  challenge: Schema.String,
  origin: Schema.String,
  crossOrigin: Schema.OptionFromOptionalKey(Schema.Boolean),
});

const byteAt = (bytes: Uint8Array, index: number): Option.Option<number> => Option.fromUndefinedOr(bytes[index]);

const constantTimeBytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    const left = Option.getOrElse(byteAt(a, i), () => 0);
    const right = Option.getOrElse(byteAt(b, i), () => 0);
    diff |= left ^ right;
  }
  return diff === 0;
};

/** Encodes raw bytes as unpadded base64url. */
export const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/[+/=]/g, (char) => (char === "+" ? "-" : char === "/" ? "_" : ""));
};

/** Decodes a base64url string (padded or unpadded) into bytes, or none if malformed. */
export const decodeBase64Url = (value: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (value.length === 0 || !BASE64URL_PATTERN.test(value)) return Option.none();
  const stripped = value.replaceAll("=", "");
  if (stripped.length % 4 === 1) return Option.none();
  const padded = stripped.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (stripped.length % 4)) % 4);
  try {
    const raw = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    return Option.some(bytes);
  } catch {
    return Option.none();
  }
};

const decodeBase64OrBase64Url = (value: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (value.length === 0) return Option.none();
  if (BASE64URL_PATTERN.test(value)) return decodeBase64Url(value);
  if (!BASE64_PATTERN.test(value)) return Option.none();
  const stripped = value.replaceAll("=", "");
  if (stripped.length % 4 === 1) return Option.none();
  const padded = stripped + "=".repeat((4 - (stripped.length % 4)) % 4);
  try {
    const raw = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    return Option.some(bytes);
  } catch {
    return Option.none();
  }
};

/** Generates a 32-byte (256-bit) cryptographically random base64url WebAuthn challenge nonce. */
export const generateWebAuthnChallengeNonce = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

const originForWebsiteDomain = (domain: string): string => {
  const local = domain === "localhost" || domain.startsWith("localhost:") || domain.startsWith("127.0.0.1");
  return `${local ? "http" : "https"}://${domain}`;
};

const rpIdForWebsiteDomain = (domain: string): string => domain.replace(/:.*$/s, "");

const readEnvTrimmed = (name: string): Option.Option<string> => {
  const maybeTrimmed = Option.map(Option.fromUndefinedOr(process.env[name]), (value) => value.trim());
  return Option.filter(maybeTrimmed, (value) => value.length > 0);
};

const parseOriginsList = (value: string): ReadonlyArray<string> =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

/**
 * Resolves the default WebAuthn relying-party configuration from deployment environment variables
 * (`TWO_FACTOR_WEBAUTHN_RP_ID`, `TWO_FACTOR_WEBAUTHN_ORIGINS`, `WEBSITE_DOMAIN`), falling back to `jive.sh` /
 * `https://jive.sh` with `requireUserVerification: true`.
 */
export const resolveDefaultWebAuthnConfig = (): TwoFactorWebAuthnConfig => {
  const maybeWebsiteDomain = readEnvTrimmed("WEBSITE_DOMAIN");
  const maybeEnvRpId = readEnvTrimmed(TWO_FACTOR_WEBAUTHN_RP_ID_VARIABLE);
  const maybeRawOrigins = readEnvTrimmed(TWO_FACTOR_WEBAUTHN_ORIGINS_VARIABLE);
  const maybeEnvOrigins = Option.filter(Option.map(maybeRawOrigins, parseOriginsList), (origins) => origins.length > 0);
  const defaultRpId = Option.match(maybeWebsiteDomain, { onNone: () => DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID, onSome: rpIdForWebsiteDomain });
  const defaultOrigin = Option.match(maybeWebsiteDomain, { onNone: () => DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN, onSome: originForWebsiteDomain });
  const rpId = Option.getOrElse(maybeEnvRpId, () => defaultRpId);
  const expectedOrigins = Option.getOrElse(maybeEnvOrigins, () => [defaultOrigin]);
  return { rpId, expectedOrigins, requireUserVerification: true };
};

/**
 * Extracts a structured `WebAuthnAssertion` from either the explicit `assertion` object or a JSON-encoded `proof`
 * string on a `TwoFactorVerification` payload.
 */
export const decodeWebAuthnAssertion = (input: {
  readonly maybeProof: Option.Option<string>;
  readonly maybeAssertion: Option.Option<{
    readonly id: string;
    readonly maybeRawId: Option.Option<string>;
    readonly type: "public-key";
    readonly response: {
      readonly clientDataJSON: string;
      readonly authenticatorData: string;
      readonly signature: string;
      readonly maybeUserHandle: Option.Option<string>;
    };
  }>;
}): Option.Option<WebAuthnAssertion> => {
  if (Option.isSome(input.maybeAssertion)) {
    const raw = input.maybeAssertion.value;
    const { response } = raw;
    if (raw.id.length === 0 || response.clientDataJSON.length === 0 || response.authenticatorData.length === 0 || response.signature.length === 0) {
      return Option.none();
    }
    if (Option.exists(raw.maybeRawId, (rawId) => rawId.length === 0)) return Option.none();
    return Option.some(raw);
  }
  return Option.flatMap(input.maybeProof, (proof) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(proof);
    } catch {
      return Option.none();
    }
    const maybeDecoded = Schema.decodeUnknownOption(WebAuthnAssertionWireSchema)(parsed);
    return Option.map(maybeDecoded, (decoded) => ({
      id: decoded.id,
      maybeRawId: decoded.rawId,
      type: decoded.type,
      response: {
        clientDataJSON: decoded.response.clientDataJSON,
        authenticatorData: decoded.response.authenticatorData,
        signature: decoded.response.signature,
        maybeUserHandle: decoded.response.userHandle,
      },
    }));
  });
};

// ---- CBOR / COSE_Key decoding (RFC 8949 + RFC 9052) -------------------------------------------------------------------

type CborValue =
  | { readonly kind: "int"; readonly value: number }
  | { readonly kind: "bytes"; readonly value: Uint8Array<ArrayBuffer> }
  | { readonly kind: "other" };

interface CborRead<T> {
  readonly value: T;
  readonly nextOffset: number;
}

const readCborUint = (bytes: Uint8Array, offset: number, additionalInfo: number): Option.Option<CborRead<number>> => {
  if (additionalInfo < 24) return Option.some({ value: additionalInfo, nextOffset: offset });
  if (additionalInfo === 24) return Option.map(byteAt(bytes, offset), (b0) => ({ value: b0, nextOffset: offset + 1 }));
  if (additionalInfo === 25) {
    const maybePair = Option.all([byteAt(bytes, offset), byteAt(bytes, offset + 1)]);
    return Option.map(maybePair, ([b0, b1]) => ({ value: b0 * 0x100 + b1, nextOffset: offset + 2 }));
  }
  if (additionalInfo === 26) {
    const maybeQuad = Option.all([byteAt(bytes, offset), byteAt(bytes, offset + 1), byteAt(bytes, offset + 2), byteAt(bytes, offset + 3)]);
    return Option.map(maybeQuad, ([b0, b1, b2, b3]) => ({ value: b0 * 0x1000000 + b1 * 0x10000 + b2 * 0x100 + b3, nextOffset: offset + 4 }));
  }
  return Option.none();
};

const readCborValue = (bytes: Uint8Array<ArrayBuffer>, offset: number, depth: number): Option.Option<CborRead<CborValue>> => {
  if (depth > 3) return Option.none();
  const maybeHeader = byteAt(bytes, offset);
  if (Option.isNone(maybeHeader)) return Option.none();
  const header = maybeHeader.value;
  const major = header >> 5;
  const additionalInfo = header & 0x1f;
  const maybeArg = readCborUint(bytes, offset + 1, additionalInfo);
  if (Option.isNone(maybeArg)) return Option.none();
  const { value: arg, nextOffset } = maybeArg.value;

  if (major === 0) {
    return Option.some({ value: { kind: "int", value: arg }, nextOffset });
  }
  if (major === 1) {
    return Option.some({ value: { kind: "int", value: -1 - arg }, nextOffset });
  }
  if (major === 2) {
    if (nextOffset + arg > bytes.length) return Option.none();
    return Option.some({ value: { kind: "bytes", value: bytes.slice(nextOffset, nextOffset + arg) }, nextOffset: nextOffset + arg });
  }
  if (major === 3) {
    if (nextOffset + arg > bytes.length) return Option.none();
    return Option.some({ value: { kind: "other" }, nextOffset: nextOffset + arg });
  }
  if (major === 4) {
    let cursor = nextOffset;
    for (let i = 0; i < arg; i += 1) {
      const maybeItem = readCborValue(bytes, cursor, depth + 1);
      if (Option.isNone(maybeItem)) return Option.none();
      cursor = maybeItem.value.nextOffset;
    }
    return Option.some({ value: { kind: "other" }, nextOffset: cursor });
  }
  return Option.none();
};

interface DecodedCoseMap {
  readonly ints: ReadonlyMap<number, number>;
  readonly bytes: ReadonlyMap<number, Uint8Array<ArrayBuffer>>;
}

const decodeCoseKeyMap = (bytes: Uint8Array<ArrayBuffer>): Option.Option<DecodedCoseMap> => {
  const maybeHeader = byteAt(bytes, 0);
  if (Option.isNone(maybeHeader)) return Option.none();
  const major = maybeHeader.value >> 5;
  const additionalInfo = maybeHeader.value & 0x1f;
  if (major !== 5) return Option.none();
  const maybeCount = readCborUint(bytes, 1, additionalInfo);
  if (Option.isNone(maybeCount)) return Option.none();
  const count = maybeCount.value.value;
  let cursor = maybeCount.value.nextOffset;
  const ints = new Map<number, number>();
  const byteFields = new Map<number, Uint8Array<ArrayBuffer>>();

  for (let i = 0; i < count; i += 1) {
    const maybeKey = readCborValue(bytes, cursor, 1);
    if (Option.isNone(maybeKey)) return Option.none();
    cursor = maybeKey.value.nextOffset;
    const maybeVal = readCborValue(bytes, cursor, 1);
    if (Option.isNone(maybeVal)) return Option.none();
    cursor = maybeVal.value.nextOffset;

    if (maybeKey.value.value.kind === "int") {
      const keyInt = maybeKey.value.value.value;
      if (ints.has(keyInt) || byteFields.has(keyInt)) return Option.none();
      if (maybeVal.value.value.kind === "int") {
        ints.set(keyInt, maybeVal.value.value.value);
      } else if (maybeVal.value.value.kind === "bytes") {
        byteFields.set(keyInt, maybeVal.value.value.value);
      }
    }
  }
  if (cursor !== bytes.length) return Option.none();
  return Option.some({ ints, bytes: byteFields });
};

/**
 * Encodes a 65-byte uncompressed SEC1 P-256 public key (`0x04 || x || y`) as a COSE_Key CBOR map (`kty: EC2`,
 * `alg: ES256`, `crv: P-256`), matching the exact format stored in `@jive-sh/server`'s `passkeys.publicKey`.
 */
export const encodeCoseEc2P256Key = (rawUncompressedPublicKey: Uint8Array): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (rawUncompressedPublicKey.length !== 65 || !Option.contains(byteAt(rawUncompressedPublicKey, 0), 0x04)) return Option.none();
  const x = rawUncompressedPublicKey.subarray(1, 33);
  const y = rawUncompressedPublicKey.subarray(33, 65);
  const out = new Uint8Array(new ArrayBuffer(77));
  out.set([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20], 0);
  out.set(x, 10);
  out.set([0x22, 0x58, 0x20], 42);
  out.set(y, 45);
  return Option.some(out);
};

// ---- ASN.1 DER <-> IEEE P1363 raw ECDSA signature conversion -----------------------------------------------------------

const stripLeadingZeros = (bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
  let start = 0;
  while (start < bytes.length - 1 && Option.contains(byteAt(bytes, start), 0x00)) {
    start += 1;
  }
  return bytes.slice(start);
};

const readDerPositiveInteger = (bytes: Uint8Array<ArrayBuffer>, offset: number): Option.Option<CborRead<Uint8Array<ArrayBuffer>>> => {
  const maybeTag = byteAt(bytes, offset);
  const maybeLen = byteAt(bytes, offset + 1);
  if (Option.isNone(maybeTag) || Option.isNone(maybeLen) || maybeTag.value !== 0x02) return Option.none();
  const len = maybeLen.value;
  if (len < 1 || len > 33 || offset + 2 + len > bytes.length) return Option.none();
  const contentStart = offset + 2;
  const maybeFirst = byteAt(bytes, contentStart);
  if (Option.isNone(maybeFirst)) return Option.none();
  const first = maybeFirst.value;
  if ((first & 0x80) !== 0) return Option.none();

  let valueStart = contentStart;
  let valueLen = len;
  if (first === 0x00) {
    if (len === 1) return Option.none();
    const maybeSecond = byteAt(bytes, contentStart + 1);
    if (Option.isNone(maybeSecond) || (maybeSecond.value & 0x80) === 0) return Option.none();
    valueStart = contentStart + 1;
    valueLen = len - 1;
  }
  if (valueLen < 1 || valueLen > 32) return Option.none();
  return Option.some({ value: bytes.slice(valueStart, valueStart + valueLen), nextOffset: contentStart + len });
};

/** Strictly decodes an ASN.1 DER-encoded P-256 ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`) to 64-byte raw `r||s`. */
export const derEcdsaToRawP256 = (derBytes: Uint8Array<ArrayBuffer>): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (derBytes.length < 8 || derBytes.length > 72) return Option.none();
  const maybeSeqTag = byteAt(derBytes, 0);
  const maybeSeqLen = byteAt(derBytes, 1);
  if (Option.isNone(maybeSeqTag) || Option.isNone(maybeSeqLen) || maybeSeqTag.value !== 0x30) return Option.none();
  if ((maybeSeqLen.value & 0x80) !== 0 || 2 + maybeSeqLen.value !== derBytes.length) return Option.none();

  const maybeR = readDerPositiveInteger(derBytes, 2);
  if (Option.isNone(maybeR)) return Option.none();
  const maybeS = readDerPositiveInteger(derBytes, maybeR.value.nextOffset);
  if (Option.isNone(maybeS) || maybeS.value.nextOffset !== derBytes.length) return Option.none();

  const raw = new Uint8Array(new ArrayBuffer(64));
  raw.set(maybeR.value.value, 32 - maybeR.value.value.length);
  raw.set(maybeS.value.value, 64 - maybeS.value.value.length);
  return Option.some(raw);
};

const encodeDerInteger = (rawCoordinate: Uint8Array): Uint8Array<ArrayBuffer> => {
  let start = 0;
  while (start < rawCoordinate.length - 1 && Option.contains(byteAt(rawCoordinate, start), 0x00)) {
    start += 1;
  }
  const trimmed = rawCoordinate.subarray(start);
  const needsZeroPrefix = Option.exists(byteAt(trimmed, 0), (first) => (first & 0x80) !== 0);
  const len = trimmed.length + (needsZeroPrefix ? 1 : 0);
  const out = new Uint8Array(new ArrayBuffer(2 + len));
  out[0] = 0x02;
  out[1] = len;
  if (needsZeroPrefix) {
    out[2] = 0x00;
    out.set(trimmed, 3);
  } else {
    out.set(trimmed, 2);
  }
  return out;
};

/** Encodes a 64-byte IEEE P1363 raw P-256 ECDSA signature (`r||s`) into ASN.1 DER format used by WebAuthn authenticators. */
export const rawP256SignatureToDer = (rawSignature: Uint8Array): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (rawSignature.length !== 64) return Option.none();
  const rEncoded = encodeDerInteger(rawSignature.subarray(0, 32));
  const sEncoded = encodeDerInteger(rawSignature.subarray(32, 64));
  const totalLen = rEncoded.length + sEncoded.length;
  const der = new Uint8Array(new ArrayBuffer(2 + totalLen));
  der[0] = 0x30;
  der[1] = totalLen;
  der.set(rEncoded, 2);
  der.set(sEncoded, 2 + rEncoded.length);
  return Option.some(der);
};

// ---- Public key import (COSE_Key + SPKI) ------------------------------------------------------------------------------

type ImportedWebAuthnKey =
  | { readonly algorithm: "ES256"; readonly key: CryptoKey }
  | { readonly algorithm: "RS256"; readonly key: CryptoKey }
  | { readonly algorithm: "EdDSA"; readonly key: CryptoKey };

const importCosePublicKey = async (keyBytes: Uint8Array<ArrayBuffer>): Promise<Option.Option<ImportedWebAuthnKey>> => {
  const maybeCose = decodeCoseKeyMap(keyBytes);
  if (Option.isNone(maybeCose)) return Option.none();
  const { ints, bytes } = maybeCose.value;
  const maybeKty = Option.fromUndefinedOr(ints.get(1));
  const maybeAlg = Option.fromUndefinedOr(ints.get(3));
  if (Option.isNone(maybeKty) || Option.isNone(maybeAlg)) return Option.none();
  const kty = maybeKty.value;
  const alg = maybeAlg.value;

  if (kty === COSE_KTY_EC2 && alg === COSE_ALG_ES256) {
    const maybeCrv = Option.fromUndefinedOr(ints.get(-1));
    const maybeX = Option.fromUndefinedOr(bytes.get(-2));
    const maybeY = Option.fromUndefinedOr(bytes.get(-3));
    if (!Option.contains(maybeCrv, COSE_CRV_P256) || Option.isNone(maybeX) || Option.isNone(maybeY)) return Option.none();
    if (maybeX.value.length !== 32 || maybeY.value.length !== 32) return Option.none();
    const rawPoint = new Uint8Array(new ArrayBuffer(65));
    rawPoint[0] = 0x04;
    rawPoint.set(maybeX.value, 1);
    rawPoint.set(maybeY.value, 33);
    try {
      const key = await crypto.subtle.importKey("raw", rawPoint, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      return Option.some({ algorithm: "ES256", key });
    } catch {
      return Option.none();
    }
  }

  if (kty === COSE_KTY_RSA && alg === COSE_ALG_RS256) {
    const maybeN = Option.fromUndefinedOr(bytes.get(-1));
    const maybeE = Option.fromUndefinedOr(bytes.get(-2));
    if (Option.isNone(maybeN) || Option.isNone(maybeE) || maybeN.value.length === 0 || maybeE.value.length === 0) return Option.none();
    try {
      const key = await crypto.subtle.importKey(
        "jwk",
        {
          kty: "RSA",
          n: toBase64Url(stripLeadingZeros(maybeN.value)),
          e: toBase64Url(stripLeadingZeros(maybeE.value)),
          alg: "RS256",
          ext: true,
        },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      return Option.some({ algorithm: "RS256", key });
    } catch {
      return Option.none();
    }
  }

  if (kty === COSE_KTY_OKP && alg === COSE_ALG_EDDSA) {
    const maybeCrv = Option.fromUndefinedOr(ints.get(-1));
    const maybeX = Option.fromUndefinedOr(bytes.get(-2));
    if (!Option.contains(maybeCrv, COSE_CRV_ED25519) || Option.isNone(maybeX) || maybeX.value.length !== 32) return Option.none();
    try {
      const key = await crypto.subtle.importKey("raw", maybeX.value, { name: "Ed25519" }, false, ["verify"]);
      return Option.some({ algorithm: "EdDSA", key });
    } catch {
      return Option.none();
    }
  }

  return Option.none();
};

const importSpkiPublicKey = async (keyBytes: Uint8Array<ArrayBuffer>): Promise<Option.Option<ImportedWebAuthnKey>> => {
  try {
    const key = await crypto.subtle.importKey("spki", keyBytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return Option.some({ algorithm: "ES256", key });
  } catch {
    // Fall through to RS256 / Ed25519 SPKI.
  }
  try {
    const key = await crypto.subtle.importKey("spki", keyBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return Option.some({ algorithm: "RS256", key });
  } catch {
    // Fall through to Ed25519 SPKI.
  }
  try {
    const key = await crypto.subtle.importKey("spki", keyBytes, { name: "Ed25519" }, false, ["verify"]);
    return Option.some({ algorithm: "EdDSA", key });
  } catch {
    return Option.none();
  }
};

const importWebAuthnPublicKey = async (encodedKey: string): Promise<Option.Option<ImportedWebAuthnKey>> => {
  const maybeBytes = decodeBase64OrBase64Url(encodedKey);
  if (Option.isNone(maybeBytes)) return Option.none();
  const keyBytes = maybeBytes.value;
  if (Option.contains(byteAt(keyBytes, 0), 0x30)) {
    return await importSpkiPublicKey(keyBytes);
  }
  return await importCosePublicKey(keyBytes);
};

const verifyImportedSignature = async (
  imported: ImportedWebAuthnKey,
  signatureBytes: Uint8Array<ArrayBuffer>,
  signedData: Uint8Array<ArrayBuffer>,
): Promise<boolean> => {
  try {
    if (imported.algorithm === "ES256") {
      return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, imported.key, signatureBytes, signedData);
    }
    if (imported.algorithm === "RS256") {
      return await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, imported.key, signatureBytes, signedData);
    }
    return await crypto.subtle.verify({ name: "Ed25519" }, imported.key, signatureBytes, signedData);
  } catch {
    return false;
  }
};

// ---- WebAuthn assertion verification (W3C WebAuthn Level 3 §7.2) ------------------------------------------------------

/**
 * Cryptographically verifies a WebAuthn `AuthenticationResponseJSON` assertion against `credential` using Web Crypto:
 * 1. Credential ID matches `credential.credentialId` (and `rawId` when present).
 * 2. `clientDataJSON` parses as UTF-8 JSON with `type === "webauthn.get"`, constant-time matching `challenge`,
 *    allowed `origin`, and `crossOrigin !== true`.
 * 3. `authenticatorData` is at least 37 bytes, starts with `SHA-256(expectedRpId)`, asserts User Present (`UP`),
 *    and asserts User Verified (`UV`) when `requireUserVerification` is `true`.
 * 4. Signature verifies under `credential.publicKey` (COSE_Key or SPKI: ES256, RS256, or Ed25519) over
 *    `authenticatorData || SHA-256(clientDataJSON)`.
 */
export const verifyWebAuthnAssertion = async (input: VerifyWebAuthnAssertionInput): Promise<VerifyWebAuthnAssertionOutcome> => {
  const { assertion, credential, expectedChallenge, expectedRpId, expectedOrigins, requireUserVerification } = input;
  if (expectedChallenge.length === 0 || expectedRpId.length === 0 || expectedOrigins.length === 0) {
    return { verified: false, reason: "WebAuthn verification parameters are incomplete." };
  }
  if (!constantTimeEqual(assertion.id, credential.credentialId)) {
    return { verified: false, reason: "WebAuthn credential ID does not match the registered passkey." };
  }
  if (Option.isSome(assertion.maybeRawId) && !constantTimeEqual(assertion.maybeRawId.value, assertion.id)) {
    return { verified: false, reason: "WebAuthn rawId does not match credential id." };
  }

  const maybeClientDataBytes = decodeBase64Url(assertion.response.clientDataJSON);
  if (Option.isNone(maybeClientDataBytes)) {
    return { verified: false, reason: "WebAuthn clientDataJSON is not valid base64url." };
  }
  const clientDataBytes = maybeClientDataBytes.value;

  let clientDataRaw: unknown;
  try {
    const clientDataText = new TextDecoder("utf-8", { fatal: true }).decode(clientDataBytes);
    clientDataRaw = JSON.parse(clientDataText);
  } catch {
    return { verified: false, reason: "WebAuthn clientDataJSON is not valid UTF-8 JSON." };
  }
  const maybeClientData = Schema.decodeUnknownOption(ClientDataSchema)(clientDataRaw);
  if (Option.isNone(maybeClientData)) {
    return { verified: false, reason: "WebAuthn clientDataJSON is missing required fields." };
  }
  const clientData = maybeClientData.value;
  if (clientData.type !== "webauthn.get") {
    return { verified: false, reason: "WebAuthn clientDataJSON type must be webauthn.get." };
  }
  if (!constantTimeEqual(clientData.challenge, expectedChallenge)) {
    return { verified: false, reason: "WebAuthn challenge mismatch." };
  }
  if (!expectedOrigins.includes(clientData.origin)) {
    return { verified: false, reason: `WebAuthn origin ${JSON.stringify(clientData.origin)} is not allowed.` };
  }
  if (Option.contains(clientData.crossOrigin, true)) {
    return { verified: false, reason: "Cross-origin WebAuthn assertions are not allowed." };
  }

  const maybeAuthData = decodeBase64Url(assertion.response.authenticatorData);
  if (Option.isNone(maybeAuthData) || maybeAuthData.value.byteLength < MIN_AUTHENTICATOR_DATA_BYTES) {
    return { verified: false, reason: "WebAuthn authenticatorData is missing or truncated." };
  }
  const authData = maybeAuthData.value;
  const expectedRpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(expectedRpId)));
  if (!constantTimeBytesEqual(authData.subarray(0, 32), expectedRpIdHash)) {
    return { verified: false, reason: `WebAuthn RP ID hash does not match ${JSON.stringify(expectedRpId)}.` };
  }
  const flags = Option.getOrElse(byteAt(authData, 32), () => 0);
  if ((flags & FLAG_USER_PRESENT) === 0) {
    return { verified: false, reason: "WebAuthn User Present (UP) flag is not set." };
  }
  if (requireUserVerification && (flags & FLAG_USER_VERIFIED) === 0) {
    return { verified: false, reason: "WebAuthn User Verified (UV) flag is required." };
  }
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);

  const maybeSignatureBytes = decodeBase64Url(assertion.response.signature);
  if (Option.isNone(maybeSignatureBytes) || maybeSignatureBytes.value.byteLength === 0) {
    return { verified: false, reason: "WebAuthn signature is not valid base64url." };
  }
  const signatureBytes = maybeSignatureBytes.value;

  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = new Uint8Array(new ArrayBuffer(authData.byteLength + clientDataHash.byteLength));
  signedData.set(authData, 0);
  signedData.set(clientDataHash, authData.byteLength);

  const maybeImported = await importWebAuthnPublicKey(credential.publicKey);
  if (Option.isNone(maybeImported)) {
    return { verified: false, reason: "Registered passkey public key could not be imported." };
  }
  const imported = maybeImported.value;

  if (imported.algorithm === "ES256") {
    const maybeRawSig = derEcdsaToRawP256(signatureBytes);
    if (Option.isNone(maybeRawSig)) {
      return { verified: false, reason: "WebAuthn ES256 signature is not valid ASN.1 DER." };
    }
    const signatureValid = await verifyImportedSignature(imported, maybeRawSig.value, signedData);
    if (!signatureValid) {
      return { verified: false, reason: "WebAuthn signature verification failed." };
    }
    return { verified: true, credentialId: credential.credentialId, signCount };
  }

  const signatureValid = await verifyImportedSignature(imported, signatureBytes, signedData);
  if (!signatureValid) {
    return { verified: false, reason: "WebAuthn signature verification failed." };
  }
  return { verified: true, credentialId: credential.credentialId, signCount };
};
