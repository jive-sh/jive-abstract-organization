import { Option } from "effect";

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

/** Reads the unsigned byte at `index` if in range. */
export const byteAt = (bytes: Uint8Array, index: number): Option.Option<number> => Option.fromUndefinedOr(bytes[index]);

/** Encodes raw bytes as unpadded base64url. */
export const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  const urlSafe = base64.replaceAll("+", "-").replaceAll("/", "_");
  return urlSafe.replaceAll("=", "");
};

/** Decodes a base64url string (padded or unpadded) into bytes, or none if malformed. */
export const decodeBase64Url = (value: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (value.length === 0 || !BASE64URL_PATTERN.test(value)) return Option.none();
  const stripped = value.replaceAll("=", "");
  if (stripped.length % 4 === 1) return Option.none();
  const padLen = (4 - (stripped.length % 4)) % 4;
  const padded = stripped.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat(padLen);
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

/** Decodes a standard base64 or base64url string into bytes, or none if malformed. */
export const decodeBase64OrBase64Url = (value: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (value.length === 0) return Option.none();
  if (BASE64URL_PATTERN.test(value)) return decodeBase64Url(value);
  if (!BASE64_PATTERN.test(value)) return Option.none();
  const stripped = value.replaceAll("=", "");
  if (stripped.length % 4 === 1) return Option.none();
  const padLen = (4 - (stripped.length % 4)) % 4;
  const padded = stripped + "=".repeat(padLen);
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

// CBOR / COSE_Key decoding (RFC 8949 + RFC 9052)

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

// ASN.1 DER <-> IEEE P1363 raw ECDSA signature conversion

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

// Public key import (COSE_Key + SPKI)

export type ImportedWebAuthnKey =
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
      const jwk: JsonWebKey = {
        kty: "RSA",
        n: toBase64Url(stripLeadingZeros(maybeN.value)),
        e: toBase64Url(stripLeadingZeros(maybeE.value)),
        alg: "RS256",
        ext: true,
      };
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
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

/** Imports a COSE_Key or SPKI encoded passkey public key for Web Crypto signature verification. */
export const importWebAuthnPublicKey = async (encodedKey: string): Promise<Option.Option<ImportedWebAuthnKey>> => {
  const maybeBytes = decodeBase64OrBase64Url(encodedKey);
  if (Option.isNone(maybeBytes)) return Option.none();
  const keyBytes = maybeBytes.value;
  if (Option.contains(byteAt(keyBytes, 0), 0x30)) {
    return await importSpkiPublicKey(keyBytes);
  }
  return await importCosePublicKey(keyBytes);
};
