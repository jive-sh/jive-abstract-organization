import { Option, Schema } from "effect";
import { constantTimeEqual } from "../session-sync/crypto";
import {
  byteAt,
  decodeBase64Url,
  derEcdsaToRawP256,
  encodeCoseEc2P256Key,
  importWebAuthnPublicKey,
  rawP256SignatureToDer,
  toBase64Url,
  type ImportedWebAuthnKey,
} from "./webauthn-encoding";

export { decodeBase64Url, derEcdsaToRawP256, encodeCoseEc2P256Key, rawP256SignatureToDer, toBase64Url };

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

const parseOriginsList = (value: string): ReadonlyArray<string> => {
  const origins: Array<string> = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) origins.push(trimmed);
  }
  return origins;
};

/**
 * Resolves the default WebAuthn relying-party configuration from deployment environment variables
 * (`TWO_FACTOR_WEBAUTHN_RP_ID`, `TWO_FACTOR_WEBAUTHN_ORIGINS`, `WEBSITE_DOMAIN`), falling back to `jive.sh` /
 * `https://jive.sh` with `requireUserVerification: true`.
 */
export const resolveDefaultWebAuthnConfig = (): TwoFactorWebAuthnConfig => {
  const maybeWebsiteDomain = readEnvTrimmed("WEBSITE_DOMAIN");
  const maybeEnvRpId = readEnvTrimmed(TWO_FACTOR_WEBAUTHN_RP_ID_VARIABLE);
  const maybeRawOrigins = readEnvTrimmed(TWO_FACTOR_WEBAUTHN_ORIGINS_VARIABLE);
  const maybeParsedOrigins = Option.map(maybeRawOrigins, parseOriginsList);
  const maybeEnvOrigins = Option.filter(maybeParsedOrigins, (origins) => origins.length > 0);
  const defaultRpId = Option.match(maybeWebsiteDomain, { onNone: () => DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID, onSome: rpIdForWebsiteDomain });
  const defaultOrigin = Option.match(maybeWebsiteDomain, { onNone: () => DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN, onSome: originForWebsiteDomain });
  const rpId = Option.getOrElse(maybeEnvRpId, () => defaultRpId);
  const expectedOrigins = Option.getOrElse(maybeEnvOrigins, () => [defaultOrigin]);
  return { rpId, expectedOrigins, requireUserVerification: true };
};

export interface DecodeWebAuthnAssertionInput {
  readonly maybeProof: Option.Option<string>;
  readonly maybeAssertion: Option.Option<WebAuthnAssertion>;
}

/**
 * Extracts a structured `WebAuthnAssertion` from either the explicit `assertion` object or a JSON-encoded `proof`
 * string on a `TwoFactorVerification` payload.
 */
export const decodeWebAuthnAssertion = (input: DecodeWebAuthnAssertionInput): Option.Option<WebAuthnAssertion> => {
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

interface VerifyImportedSignatureInput {
  readonly imported: ImportedWebAuthnKey;
  readonly signatureBytes: Uint8Array<ArrayBuffer>;
  readonly signedData: Uint8Array<ArrayBuffer>;
}

const verifyImportedSignature = async (input: VerifyImportedSignatureInput): Promise<boolean> => {
  const { imported, signatureBytes, signedData } = input;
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
    const signatureValid = await verifyImportedSignature({ imported, signatureBytes: maybeRawSig.value, signedData });
    if (!signatureValid) {
      return { verified: false, reason: "WebAuthn signature verification failed." };
    }
    return { verified: true, credentialId: credential.credentialId, signCount };
  }

  const signatureValid = await verifyImportedSignature({ imported, signatureBytes, signedData });
  if (!signatureValid) {
    return { verified: false, reason: "WebAuthn signature verification failed." };
  }
  return { verified: true, credentialId: credential.credentialId, signCount };
};
