import { ConvexError } from "convex/values";
import { Array, Option } from "effect";
import { openCredential, sealCredential, type SealedCredential } from "jive-abstract-connector";

/**
 * Cryptographic primitives, input checks and sealing bindings for an organization's P-256 passkey root key and
 * Ed25519 SSH key. Uses Web Crypto only (available in Convex's default runtime) and `jive-abstract-connector`'s
 * AES-256-GCM `sealCredential`/`openCredential` with explicit 3-tuple context bindings so ciphertexts cannot cross organizations, key
 * purposes or connector credential tables.
 */

const SSH_ALGORITHM = "ssh-ed25519";

/** The comment on every organization SSH public key line (`ssh-ed25519 <blob> jive.sh`). */
export const SSH_KEY_COMMENT = "jive.sh";

/** Upper bound on raw bytes accepted for a WebAuthn passkey assertion signature (`authenticatorData || sha256(clientDataJSON)`). */
export const MAX_PASSKEY_SIGNED_BYTES = 16_384;

/** Upper bound on raw bytes accepted for an SSH signature request. */
export const MAX_SSH_SIGN_BYTES = 65_536;

const MAX_RP_ID_LENGTH = 253;
const MAX_CHALLENGE_LENGTH = 1024;
const MAX_CREDENTIAL_ID_LENGTH = 1024;

/** Strict lowercase ASCII domain name for WebAuthn `rpId` (no scheme, port, path, whitespace or IPv4 literal). */
const RP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** Whitespace, DEL, or anything before the space in ASCII. */
const WHITESPACE_OR_CONTROL = /[\s\u007f]|[^\u0020-\uffff]/;
const CREDENTIAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,1024}$/;

const refuseInput = (message: string): never => {
  throw new ConvexError({ tag: "KeyInputRefused", message });
};

const refuseUnusable = (message: string): never => {
  throw new ConvexError({ tag: "KeyUnusable", message });
};

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const toBase64Url = (bytes: Uint8Array): string => toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

export const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

/** SSH's wire `string`: a uint32 big-endian length, then the bytes (RFC 4251 §5). */
const sshString = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
};

const concat = (...parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

/** Explicit AES-GCM context binding for the organization's P-256 passkey root key. */
export const passkeyKeyBinding = (organization: string): string => JSON.stringify(["jive-organization-key", "passkey", organization]);

/** Explicit AES-GCM context binding for the organization's Ed25519 SSH key. */
export const sshKeyBinding = (organization: string): string => JSON.stringify(["jive-organization-key", "ssh", organization]);

/** Seals a private key under the server's `CONNECTION_KEY`, bound to `binding`. Never logs or echoes plaintext. */
export const sealOrganizationKey = async (maybeConnectionKey: Option.Option<string>, privateKeyPkcs8: string, binding: string): Promise<SealedCredential> => {
  const result = await sealCredential(maybeConnectionKey, privateKeyPkcs8, binding);
  if (typeof result === "string") return refuseUnusable(`this server's CONNECTION_KEY can't seal organization keys (${result})`);
  return result;
};

/** Opens a sealed private key under `CONNECTION_KEY` and `binding`, failing closed on any mismatch or corruption. */
export const openOrganizationKey = async (maybeConnectionKey: Option.Option<string>, sealed: SealedCredential, binding: string): Promise<string> => {
  const result = await openCredential(maybeConnectionKey, sealed, binding);
  if (typeof result === "string") return refuseUnusable(`this server's CONNECTION_KEY can't open the organization key (${result})`);
  return result.plaintext;
};

export const isValidRpId = (rpId: string): boolean => rpId.length > 0 && rpId.length <= MAX_RP_ID_LENGTH && RP_ID_PATTERN.test(rpId) && !/^[0-9.]+$/.test(rpId);

/** Refuses any `rpId` that is not a canonical lowercase ASCII WebAuthn relying-party domain. */
export const refuseInvalidRpId = (rpId: string): void => {
  if (!isValidRpId(rpId)) return refuseInput("rpId must be a lowercase ASCII domain name without scheme, port or path.");
};

/**
 * Refuses an optional WebAuthn `origin` that is not an exact origin matching `rpId` (HTTPS for all domains, or HTTP
 * solely for `localhost` when `rpId === "localhost"`).
 */
export const refuseInvalidOrigin = (origin: string, rpId: string): void => {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return refuseInput("origin must be a valid URL origin matching rpId.");
  }
  if (parsed.origin !== origin) return refuseInput("origin must be a bare origin with no path, query, fragment or credentials.");
  const isLocalhostHttp = rpId === "localhost" && parsed.protocol === "http:" && parsed.hostname === "localhost";
  const isHttpsDomainMatch = parsed.protocol === "https:" && (parsed.hostname === rpId || parsed.hostname.endsWith(`.${rpId}`));
  if (!isLocalhostHttp && !isHttpsDomainMatch) {
    return refuseInput("origin must be an HTTPS origin matching rpId.");
  }
};

/** Refuses an optional WebAuthn `challenge` that is empty, oversized or contains whitespace/control characters. */
export const refuseInvalidChallenge = (challenge: string | ArrayBuffer): void => {
  if (typeof challenge === "string") {
    if (challenge.length === 0 || challenge.length > MAX_CHALLENGE_LENGTH || WHITESPACE_OR_CONTROL.test(challenge)) {
      refuseInput(`challenge must be 1 to ${MAX_CHALLENGE_LENGTH} non-whitespace characters.`);
    }
    return;
  }
  if (challenge.byteLength === 0 || challenge.byteLength > MAX_CHALLENGE_LENGTH) {
    refuseInput(`challenge must be 1 to ${MAX_CHALLENGE_LENGTH} bytes.`);
  }
};

/** Refuses a malformed passkey credential id. */
export const refuseInvalidCredentialId = (credentialId: string): void => {
  if (credentialId.length === 0 || credentialId.length > MAX_CREDENTIAL_ID_LENGTH || !CREDENTIAL_ID_PATTERN.test(credentialId)) {
    refuseInput("credentialId must be a non-empty base64url string.");
  }
};

/** Refuses empty or oversized assertion bytes to sign. */
export const refuseInvalidSignedBytes = (signedBytes: ArrayBuffer): void => {
  if (signedBytes.byteLength === 0 || signedBytes.byteLength > MAX_PASSKEY_SIGNED_BYTES) {
    refuseInput(`signedBytes must be 1 to ${MAX_PASSKEY_SIGNED_BYTES} bytes.`);
  }
};

/** authenticatorData is at least 37 bytes (https://www.w3.org/TR/webauthn-3/#sctn-authenticator-data), and sha256(clientDataJSON) follows it. */
const SMALLEST_ASSERTION_BYTES = 37 + 32;

/**
 * Refuses to sign an assertion for another site than `rpId`. Every passkey of the organization shares one key, so what a
 * signature is good for is decided by the signed bytes alone: they start with the site's SHA-256.
 */
export const refuseAnotherSitesAssertion = async ({ rpId, signedBytes }: { readonly rpId: string; readonly signedBytes: ArrayBuffer }): Promise<void> => {
  const site = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rpId)));
  const named = new Uint8Array(signedBytes).subarray(0, site.length);
  if (signedBytes.byteLength < SMALLEST_ASSERTION_BYTES || site.some((byte, index) => !Option.contains(Option.fromUndefinedOr(named[index]), byte))) {
    refuseInput(`signedBytes must be a WebAuthn assertion for ${rpId}.`);
  }
};

/** Refuses empty or oversized SSH payload bytes to sign. */
export const refuseInvalidSshData = (data: ArrayBuffer): void => {
  if (data.byteLength === 0 || data.byteLength > MAX_SSH_SIGN_BYTES) {
    refuseInput(`SSH signing data must be 1 to ${MAX_SSH_SIGN_BYTES} bytes.`);
  }
};

export interface GeneratedPasskeyRootKey {
  /** SPKI, base64. */
  readonly publicKeySpki: string;
  /** PKCS#8, base64: sealed immediately under `CONNECTION_KEY`, never returned. */
  readonly privateKeyPkcs8: string;
}

/** Generates the organization's single P-256 ECDSA key pair reused across all registered passkeys. */
export const generatePasskeyRootKey = async (): Promise<GeneratedPasskeyRootKey> => {
  const generated = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (!("privateKey" in generated)) throw new Error("P-256 key generation did not return a key pair");
  const publicKeySpki = new Uint8Array(await crypto.subtle.exportKey("spki", generated.publicKey));
  const privateKeyPkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  return { publicKeySpki: toBase64(publicKeySpki), privateKeyPkcs8: toBase64(privateKeyPkcs8) };
};

/** Generates a 16-byte random base64url WebAuthn credential id. */
export const generateCredentialId = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));

/** Signs `signedBytes` with the organization's P-256 key and returns the raw 64-byte ECDSA SHA-256 signature `r||s`. */
export const signPasskeyBytes = async (privateKeyPkcs8: string, signedBytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await crypto.subtle.importKey("pkcs8", fromBase64(privateKeyPkcs8), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, signedBytes));
};

/** `ssh-ed25519 <base64 key blob> jive.sh`, where key blob is `string "ssh-ed25519" || string <32 bytes>`. */
const openSshPublicKey = (rawPublicKey: Uint8Array): string => {
  const blob = concat(sshString(new TextEncoder().encode(SSH_ALGORITHM)), sshString(rawPublicKey));
  return `${SSH_ALGORITHM} ${toBase64(blob)} ${SSH_KEY_COMMENT}`;
};

/** An OpenSSH public key line with `SSH_KEY_COMMENT` in place of its own comment, or none when it isn't one. */
export const commentedPublicKey = (publicKey: string): Option.Option<string> => {
  const parts = publicKey.trim().split(/\s+/);
  return Option.map(Option.all([Array.get(parts, 0), Array.get(parts, 1)]), ([algorithm, blob]) => `${algorithm} ${blob} ${SSH_KEY_COMMENT}`);
};

export interface GeneratedSshKey {
  /** OpenSSH `authorized_keys` line (`ssh-ed25519 <blob> jive.sh`). */
  readonly publicKey: string;
  /** PKCS#8, base64: sealed immediately under `CONNECTION_KEY`, never returned. */
  readonly privateKeyPkcs8: string;
}

/** Generates the organization's Ed25519 SSH key pair. */
export const generateSshKey = async (): Promise<GeneratedSshKey> => {
  const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!("privateKey" in generated)) throw new Error("Ed25519 key generation did not return a key pair");
  const rawPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", generated.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", generated.privateKey));
  return { publicKey: openSshPublicKey(rawPublicKey), privateKeyPkcs8: toBase64(pkcs8) };
};

/**
 * Signs `data` with the organization's Ed25519 SSH key and returns the RFC 8709 wire signature
 * (`string "ssh-ed25519" || string <64-byte signature>`), matching `SSH_AGENT_SIGN_RESPONSE`.
 */
export const signSshBytes = async (privateKeyPkcs8: string, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await crypto.subtle.importKey("pkcs8", fromBase64(privateKeyPkcs8), { name: "Ed25519" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, data));
  return concat(sshString(new TextEncoder().encode(SSH_ALGORITHM)), sshString(signature));
};
