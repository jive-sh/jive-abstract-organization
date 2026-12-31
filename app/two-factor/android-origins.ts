import { Option, Schema } from "effect";
import type { WebAuthnAssertion } from "./webauthn";
import { decodeBase64Url, toBase64Url } from "./webauthn-encoding";

/** Prefix Android Credential Manager puts before the unpadded base64url SHA-256 hash of an app's signing certificate. */
export const ANDROID_ORIGIN_PREFIX = "android:apk-key-hash:";

/** Digital Asset Links relation granting an Android app access to a website's passkeys. */
export const ANDROID_GET_LOGIN_CREDS_RELATION = "delegate_permission/common.get_login_creds";

/** Optional environment variable overriding the `/.well-known/assetlinks.json` URL (primarily for tests). */
export const ASSET_LINKS_URL_VARIABLE = "ASSET_LINKS_URL";

const HEX_FINGERPRINT_PATTERN = /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2})*$/;

const AssetLinksSchema = Schema.Array(
  Schema.Struct({
    relation: Schema.Array(Schema.String),
    target: Schema.Struct({
      namespace: Schema.String,
      sha256_cert_fingerprints: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
    }),
  }),
);

const OriginOnlyClientDataSchema = Schema.Struct({
  origin: Schema.String,
});

/** Minimal HTTP response surface required to fetch `/.well-known/assetlinks.json`. */
export interface AssetLinksHttpResponse {
  readonly ok: boolean;
  readonly json: () => Promise<unknown>;
}

/** Injectable fetch function for Digital Asset Links lookups. */
export type FetchAssetLinks = (url: string) => Promise<AssetLinksHttpResponse>;

/** Input to `resolveAllowedOriginsForAssertion`. */
export interface ResolveAllowedOriginsInput {
  readonly expectedOrigins: ReadonlyArray<string>;
  readonly assertion: WebAuthnAssertion;
  readonly maybeFetch: Option.Option<FetchAssetLinks>;
}

/** Outcome of resolving allowed WebAuthn origins (including Android apps from `assetlinks.json` when needed). */
export type ResolveAllowedOriginsOutcome = { readonly ok: true; readonly origins: ReadonlyArray<string> } | { readonly ok: false; readonly reason: string };

/** Converts a colon-separated hex SHA-256 certificate fingerprint (`AA:BB:...`) to `android:apk-key-hash:<base64url>`. */
export const androidOriginOfFingerprint = (fingerprint: string): string => {
  const bytes = Uint8Array.from(fingerprint.split(":").map((pair) => Number.parseInt(pair, 16)));
  return `${ANDROID_ORIGIN_PREFIX}${toBase64Url(bytes)}`;
};

/**
 * Returns `true` when the assertion's `clientDataJSON` decodes cleanly and carries an `android:apk-key-hash:` origin.
 * Unreadable payloads return `false` so verification proceeds with no extra network call and fails closed.
 */
export const claimsAndroidOrigin = (assertion: WebAuthnAssertion): boolean => {
  const maybeClientDataBytes = decodeBase64Url(assertion.response.clientDataJSON);
  if (Option.isNone(maybeClientDataBytes)) return false;
  let parsed: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(maybeClientDataBytes.value);
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  return Option.exists(Schema.decodeUnknownOption(OriginOnlyClientDataSchema)(parsed), ({ origin }) => origin.startsWith(ANDROID_ORIGIN_PREFIX));
};

const readAssetLinksUrlOverride = (): Option.Option<string> => {
  const maybeTrimmed = Option.map(Option.fromUndefinedOr(process.env[ASSET_LINKS_URL_VARIABLE]), (value) => value.trim());
  return Option.filter(maybeTrimmed, (value) => value.length > 0);
};

const assetLinksUrlsForOrigins = (expectedOrigins: ReadonlyArray<string>): ReadonlyArray<string> => {
  const maybeOverride = readAssetLinksUrlOverride();
  if (Option.isSome(maybeOverride)) return [maybeOverride.value];
  const seen = new Set<string>();
  const urls: Array<string> = [];
  for (const origin of expectedOrigins) {
    const trimmed = origin.trim().replace(/\/+$/, "");
    if (!trimmed.startsWith("https://") && !trimmed.startsWith("http://")) continue;
    const url = `${trimmed}/.well-known/assetlinks.json`;
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
};

/**
 * Returns the allowed WebAuthn origins for `assertion`:
 * - Browser origins return `expectedOrigins` immediately with zero network calls.
 * - Android app origins (`android:apk-key-hash:...`) fetch `ASSET_LINKS_URL` (if set) or
 *   `${origin}/.well-known/assetlinks.json` for each `http(s)://` origin in `expectedOrigins`, keep only
 *   `android_app` statements granting `delegate_permission/common.get_login_creds`, and fail closed if asset links
 *   cannot be fetched or parsed.
 */
export const resolveAllowedOriginsForAssertion = async (input: ResolveAllowedOriginsInput): Promise<ResolveAllowedOriginsOutcome> => {
  if (!claimsAndroidOrigin(input.assertion)) {
    return { ok: true, origins: input.expectedOrigins };
  }
  const urls = assetLinksUrlsForOrigins(input.expectedOrigins);
  if (urls.length === 0) {
    return {
      ok: false,
      reason: "The passkey came from an Android app, and no http(s) origin is configured to fetch /.well-known/assetlinks.json.",
    };
  }
  const fetchAssetLinks: FetchAssetLinks = Option.getOrElse(input.maybeFetch, () => (url: string) => fetch(url));
  const allowed = new Set<string>(input.expectedOrigins);
  for (const url of urls) {
    let rawBody: unknown;
    try {
      const response = await fetchAssetLinks(url);
      if (!response.ok) {
        return { ok: false, reason: `The passkey came from an Android app, and ${url} could not be read to check it.` };
      }
      rawBody = await response.json();
    } catch {
      return { ok: false, reason: `The passkey came from an Android app, and ${url} could not be read to check it.` };
    }
    const maybeStatements = Schema.decodeUnknownOption(AssetLinksSchema)(rawBody);
    if (Option.isNone(maybeStatements)) {
      return { ok: false, reason: `The passkey came from an Android app, and ${url} did not return valid Digital Asset Links JSON.` };
    }
    for (const statement of maybeStatements.value) {
      if (statement.target.namespace !== "android_app") continue;
      if (!statement.relation.includes(ANDROID_GET_LOGIN_CREDS_RELATION)) continue;
      if (Option.isNone(statement.target.sha256_cert_fingerprints)) continue;
      for (const rawFingerprint of statement.target.sha256_cert_fingerprints.value) {
        const fingerprint = rawFingerprint.trim();
        if (!HEX_FINGERPRINT_PATTERN.test(fingerprint)) continue;
        allowed.add(androidOriginOfFingerprint(fingerprint));
      }
    }
  }
  return { ok: true, origins: [...allowed] };
};
