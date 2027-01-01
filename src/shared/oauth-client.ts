import { makeFunctionReference, type FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Predicate, Record, Result, Schema } from "effect";
import { DEFAULT_CONNECTORS_MODULE } from "./connectors-on";
import { namedHttpBase, organizationHttpBase } from "./organization-ci";

export { DEFAULT_CONNECTORS_MODULE };

/** Canonical relative HTTP callback path shared by organization Convex servers and Cloudflare Workers gateways. */
export const CONNECTOR_OAUTH_CALLBACK_PATH = "/connectors/oauth/callback" as const;

/** Environment variable naming an explicit organization HTTP origin (e.g. a custom domain). */
export const ORGANIZATION_HTTP_URL_VARIABLE = "JIVE_ORGANIZATION_HTTP_URL";

/** Fallback Convex environment variable naming the deployment's `.convex.site` HTTP Actions origin. */
export const CONVEX_SITE_URL_VARIABLE = "CONVEX_SITE_URL";

/** Optional dedicated HMAC signing secret for OAuth callback state tokens (falls back to session sync secret with domain separation). */
export const OAUTH_STATE_SECRET_VARIABLE = "JIVE_OAUTH_STATE_SECRET";

/** Domain-separation prefix for HMAC-SHA256 OAuth callback state tokens so they never collide with session tokens. */
export const OAUTH_STATE_SIGNING_DOMAIN = "jive-org-oauth-state-v1:";

/** Default OAuth callback state token time-to-live (10 minutes). */
export const DEFAULT_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

/** Maximum allowed OAuth callback state token time-to-live (1 hour). */
export const MAX_OAUTH_STATE_TTL_MS = 60 * 60 * 1000;

/** Maximum accepted character length for an OAuth client ID (matches `jive-abstract-connector`). */
export const MAX_OAUTH_CLIENT_ID_LENGTH = 2048;

/** Maximum accepted character length for an OAuth client secret. */
export const MAX_OAUTH_CLIENT_SECRET_LENGTH = 8192;

/** RFC 7636 PKCE verifier character bounds. */
export const PKCE_VERIFIER_MIN_LENGTH = 43;
export const PKCE_VERIFIER_MAX_LENGTH = 128;

/** Canonical lowercase slug pattern for OAuth connection methods (matches `CONNECTION_OPTION_ID_PATTERN`). */
export const OAUTH_METHOD_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/** Canonical public Convex action name for configuring an organization-owned OAuth client (`connectors:configureOAuthClient`). */
export const CONNECTORS_CONFIGURE_OAUTH_CLIENT_ACTION = `${DEFAULT_CONNECTORS_MODULE}:configureOAuthClient` as const;

/** Canonical public Convex action name for reading an organization-owned OAuth client's secret-free status (`connectors:oauthClientStatus`). */
export const CONNECTORS_OAUTH_CLIENT_STATUS_ACTION = `${DEFAULT_CONNECTORS_MODULE}:oauthClientStatus` as const;

/** Canonical public Convex action name for removing an organization-owned OAuth client (`connectors:removeOAuthClient`). */
export const CONNECTORS_REMOVE_OAUTH_CLIENT_ACTION = `${DEFAULT_CONNECTORS_MODULE}:removeOAuthClient` as const;

const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8");

const EnvHolderSchema = Schema.Struct({
  process: Schema.Struct({
    env: Schema.Record(Schema.String, Schema.Unknown),
  }),
});

const readProcessEnv = (name: string): Option.Option<string> =>
  Option.flatMap(Schema.decodeUnknownOption(EnvHolderSchema)(globalThis), ({ process: proc }) =>
    Option.filter(Option.flatMap(Record.get(proc.env, name), Option.liftPredicate(Predicate.isString)), (value) => value.trim().length > 0),
  );

const readOriginEnv = (): Option.Option<string> =>
  Option.orElse(readProcessEnv(ORGANIZATION_HTTP_URL_VARIABLE), () => readProcessEnv(CONVEX_SITE_URL_VARIABLE));

const isCleanNonEmptyTrimmed = (value: string): boolean => value.length > 0 && value.trim() === value && !CONTROL_CHAR_PATTERN.test(value);

/** Whether `method` is a valid lowercase OAuth method slug matching {@link OAUTH_METHOD_PATTERN}. */
export const isValidOAuthMethod = (method: string): boolean => OAUTH_METHOD_PATTERN.test(method);

/** Whether `path` is a clean relative OAuth redirect path starting with `"/"` and free of query, fragment, whitespace, and dot segments. */
export const isValidOAuthCallbackPath = (path: string): boolean => {
  if (!isCleanNonEmptyTrimmed(path)) return false;
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (/\s/.test(path) || path.includes("?") || path.includes("#") || path.includes("\\")) return false;
  const segments = path.split("/");
  return !segments.includes(".") && !segments.includes("..");
};

/** Input to {@link resolveOrganizationOAuthCallbackUrl} and {@link organizationOAuthCallbackUrl}. */
export interface OrganizationOAuthCallbackUrlInput {
  /** Explicit organization HTTP origin (e.g. `https://org.acme.com` or `http://127.0.0.1:3211`). */
  readonly maybeOrganizationHttpUrl: Option.Option<string>;
  /** Fallback Convex HTTP site origin (`CONVEX_SITE_URL`) or `.convex.cloud` deployment URL converted to `.convex.site`. */
  readonly maybeConvexSiteUrl: Option.Option<string>;
  /** Relative callback path appended to the validated origin (defaults to `CONNECTOR_OAUTH_CALLBACK_PATH`). */
  readonly callbackPath: string;
}

/** Default inputs for {@link organizationOAuthCallbackUrl} (reads `JIVE_ORGANIZATION_HTTP_URL`, then `CONVEX_SITE_URL`). */
export const ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS: OrganizationOAuthCallbackUrlInput = {
  maybeOrganizationHttpUrl: Option.none(),
  maybeConvexSiteUrl: Option.none(),
  callbackPath: CONNECTOR_OAUTH_CALLBACK_PATH,
};

const normalizeOrganizationHttpOrigin = (raw: string): Result.Result<string, string> => {
  if (!isCleanNonEmptyTrimmed(raw)) {
    return Result.fail("Expected a valid organization HTTP origin without leading/trailing whitespace or control characters.");
  }
  try {
    const parsed = new URL(raw);
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      return Result.fail("Organization HTTP origin must not contain embedded userinfo credentials.");
    }
    if (parsed.search.length > 0 || parsed.hash.length > 0) {
      return Result.fail("Organization HTTP origin must not contain query parameters or fragments.");
    }
    if (parsed.pathname !== "/") {
      return Result.fail("Organization HTTP origin must be a bare origin without a path.");
    }
    const isHttps = parsed.protocol === "https:";
    const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTNAMES.has(parsed.hostname);
    if ((!isHttps && !isLoopbackHttp) || parsed.hostname.length === 0) {
      return Result.fail("Organization HTTP origin must use https:// (or http:// on localhost, 127.0.0.1, or [::1]).");
    }
    if (isHttps && parsed.hostname.endsWith(".convex.cloud")) {
      return Result.succeed(organizationHttpBase(raw));
    }
    return Result.succeed(namedHttpBase(raw));
  } catch {
    return Result.fail("Expected a valid organization HTTP origin.");
  }
};

/**
 * Authoritatively derives the organization's OAuth callback URL (`https://<org-domain>/connectors/oauth/callback`),
 * returning `Result.fail` with a safe reason when no valid origin is configured or the origin/path fails strict validation.
 */
export const resolveOrganizationOAuthCallbackUrl = (
  input: OrganizationOAuthCallbackUrlInput = ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
): Result.Result<string, string> => {
  if (!isValidOAuthCallbackPath(input.callbackPath)) {
    return Result.fail(`Invalid OAuth callback path ${JSON.stringify(input.callbackPath)}.`);
  }
  const maybeOrigin = Option.orElse(input.maybeOrganizationHttpUrl, () => Option.orElse(input.maybeConvexSiteUrl, readOriginEnv));
  if (Option.isNone(maybeOrigin)) {
    return Result.fail(`Organization HTTP origin is not configured (set ${ORGANIZATION_HTTP_URL_VARIABLE} or ${CONVEX_SITE_URL_VARIABLE}).`);
  }
  return Result.map(normalizeOrganizationHttpOrigin(maybeOrigin.value), (origin) => `${origin}${input.callbackPath}`);
};

/**
 * Authoritatively derives the organization's OAuth callback URL (`https://<org-domain>/connectors/oauth/callback`),
 * throwing on missing or invalid origins (non-HTTPS non-loopback schemes, userinfo, query, fragment, or path).
 */
export const organizationOAuthCallbackUrl = (input: OrganizationOAuthCallbackUrlInput = ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS): string => {
  const resolved = resolveOrganizationOAuthCallbackUrl(input);
  if (Result.isFailure(resolved)) throw new Error(resolved.failure);
  return resolved.success;
};

// ---------------------------------------------------------------------------
// Convex validators & Effect Schemas for org-owned OAuth client management
// ---------------------------------------------------------------------------

export const configureOAuthClientArgsFields = {
  connector: v.string(),
  method: v.string(),
  clientId: v.string(),
  clientSecret: v.optional(v.string()),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:configureOAuthClient` action arguments, shared between server and clients. */
export const configureOAuthClientArgsValidator = v.object(configureOAuthClientArgsFields);
export type ConfigureOAuthClientArgs = Infer<typeof configureOAuthClientArgsValidator>;

/** Convex validator for the public `connectors:configureOAuthClient` response (strictly secret-free). */
export const configureOAuthClientResultValidator = v.union(
  v.object({
    status: v.literal("configured"),
    mount: v.string(),
    system: v.string(),
    method: v.string(),
    redirectUri: v.string(),
    clientId: v.string(),
    hasClientSecret: v.boolean(),
    updatedAt: v.number(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type ConfigureOAuthClientResult = Infer<typeof configureOAuthClientResultValidator>;

export const oauthClientStatusArgsFields = {
  connector: v.string(),
  method: v.string(),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:oauthClientStatus` action arguments, shared between server and clients. */
export const oauthClientStatusArgsValidator = v.object(oauthClientStatusArgsFields);
export type OAuthClientStatusArgs = Infer<typeof oauthClientStatusArgsValidator>;

/** Convex validator for the public `connectors:oauthClientStatus` response (strictly secret-free). */
export const oauthClientStatusResultValidator = v.union(
  v.object({
    status: v.literal("configured"),
    mount: v.string(),
    system: v.string(),
    method: v.string(),
    redirectUri: v.string(),
    clientId: v.string(),
    hasClientSecret: v.boolean(),
    updatedAt: v.number(),
  }),
  v.object({
    status: v.literal("unconfigured"),
    mount: v.string(),
    system: v.string(),
    method: v.string(),
    redirectUri: v.string(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type OAuthClientStatusResult = Infer<typeof oauthClientStatusResultValidator>;

export const removeOAuthClientArgsFields = {
  connector: v.string(),
  method: v.string(),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:removeOAuthClient` action arguments, shared between server and clients. */
export const removeOAuthClientArgsValidator = v.object(removeOAuthClientArgsFields);
export type RemoveOAuthClientArgs = Infer<typeof removeOAuthClientArgsValidator>;

/** Convex validator for the public `connectors:removeOAuthClient` response. */
export const removeOAuthClientResultValidator = v.union(
  v.object({
    status: v.literal("removed"),
    mount: v.string(),
    system: v.string(),
    method: v.string(),
    removed: v.boolean(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type RemoveOAuthClientResult = Infer<typeof removeOAuthClientResultValidator>;

/** Effect Schema codec for `connectors:configureOAuthClient` action arguments (`clientSecret` represented as `Option`). */
export const ConfigureOAuthClientArgsSchema = Schema.Struct({
  connector: Schema.String,
  method: Schema.String,
  clientId: Schema.String,
  maybeClientSecret: Schema.OptionFromOptionalKey(Schema.String),
  sessionToken: Schema.String,
}).pipe(Schema.encodeKeys({ maybeClientSecret: "clientSecret" }));
export type DecodedConfigureOAuthClientArgs = typeof ConfigureOAuthClientArgsSchema.Type;

export const ConfigureOAuthClientConfiguredResultSchema = Schema.Struct({
  status: Schema.Literal("configured"),
  mount: Schema.String,
  system: Schema.String,
  method: Schema.String,
  redirectUri: Schema.String,
  clientId: Schema.String,
  hasClientSecret: Schema.Boolean,
  updatedAt: Schema.Number,
});
export type DecodedConfigureOAuthClientConfiguredResult = typeof ConfigureOAuthClientConfiguredResultSchema.Type;

export const ConfigureOAuthClientRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedConfigureOAuthClientRefusedResult = typeof ConfigureOAuthClientRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:configureOAuthClient` responses (`configured` and `refused`). */
export const ConfigureOAuthClientResultSchema = Schema.Union([ConfigureOAuthClientConfiguredResultSchema, ConfigureOAuthClientRefusedResultSchema]);
export type DecodedConfigureOAuthClientResult = typeof ConfigureOAuthClientResultSchema.Type;

/** Effect Schema codec for `connectors:oauthClientStatus` action arguments. */
export const OAuthClientStatusArgsSchema = Schema.Struct({
  connector: Schema.String,
  method: Schema.String,
  sessionToken: Schema.String,
});
export type DecodedOAuthClientStatusArgs = typeof OAuthClientStatusArgsSchema.Type;

export const OAuthClientStatusConfiguredResultSchema = Schema.Struct({
  status: Schema.Literal("configured"),
  mount: Schema.String,
  system: Schema.String,
  method: Schema.String,
  redirectUri: Schema.String,
  clientId: Schema.String,
  hasClientSecret: Schema.Boolean,
  updatedAt: Schema.Number,
});
export type DecodedOAuthClientStatusConfiguredResult = typeof OAuthClientStatusConfiguredResultSchema.Type;

export const OAuthClientStatusUnconfiguredResultSchema = Schema.Struct({
  status: Schema.Literal("unconfigured"),
  mount: Schema.String,
  system: Schema.String,
  method: Schema.String,
  redirectUri: Schema.String,
});
export type DecodedOAuthClientStatusUnconfiguredResult = typeof OAuthClientStatusUnconfiguredResultSchema.Type;

export const OAuthClientStatusRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedOAuthClientStatusRefusedResult = typeof OAuthClientStatusRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:oauthClientStatus` responses (`configured`, `unconfigured`, and `refused`). */
export const OAuthClientStatusResultSchema = Schema.Union([
  OAuthClientStatusConfiguredResultSchema,
  OAuthClientStatusUnconfiguredResultSchema,
  OAuthClientStatusRefusedResultSchema,
]);
export type DecodedOAuthClientStatusResult = typeof OAuthClientStatusResultSchema.Type;

/** Effect Schema codec for `connectors:removeOAuthClient` action arguments. */
export const RemoveOAuthClientArgsSchema = Schema.Struct({
  connector: Schema.String,
  method: Schema.String,
  sessionToken: Schema.String,
});
export type DecodedRemoveOAuthClientArgs = typeof RemoveOAuthClientArgsSchema.Type;

export const RemoveOAuthClientRemovedResultSchema = Schema.Struct({
  status: Schema.Literal("removed"),
  mount: Schema.String,
  system: Schema.String,
  method: Schema.String,
  removed: Schema.Boolean,
});
export type DecodedRemoveOAuthClientRemovedResult = typeof RemoveOAuthClientRemovedResultSchema.Type;

export const RemoveOAuthClientRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedRemoveOAuthClientRefusedResult = typeof RemoveOAuthClientRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:removeOAuthClient` responses (`removed` and `refused`). */
export const RemoveOAuthClientResultSchema = Schema.Union([RemoveOAuthClientRemovedResultSchema, RemoveOAuthClientRefusedResultSchema]);
export type DecodedRemoveOAuthClientResult = typeof RemoveOAuthClientResultSchema.Type;

// ---------------------------------------------------------------------------
// Typed Convex function references & client helpers
// ---------------------------------------------------------------------------

/** Typed Convex public action reference for `connectors:configureOAuthClient` (or `<module>:configureOAuthClient`). */
export type ConnectorsConfigureOAuthClientReference = FunctionReference<"action", "public", ConfigureOAuthClientArgs, ConfigureOAuthClientResult>;

/** Typed Convex public action reference for `connectors:oauthClientStatus` (or `<module>:oauthClientStatus`). */
export type ConnectorsOAuthClientStatusReference = FunctionReference<"action", "public", OAuthClientStatusArgs, OAuthClientStatusResult>;

/** Typed Convex public action reference for `connectors:removeOAuthClient` (or `<module>:removeOAuthClient`). */
export type ConnectorsRemoveOAuthClientReference = FunctionReference<"action", "public", RemoveOAuthClientArgs, RemoveOAuthClientResult>;

/** Returns a typed Convex function reference for `<module>:configureOAuthClient`. */
export const connectorsConfigureOAuthClientReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsConfigureOAuthClientReference =>
  makeFunctionReference<"action", ConfigureOAuthClientArgs, ConfigureOAuthClientResult>(`${module}:configureOAuthClient`);

/** Returns a typed Convex function reference for `<module>:oauthClientStatus`. */
export const connectorsOAuthClientStatusReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsOAuthClientStatusReference =>
  makeFunctionReference<"action", OAuthClientStatusArgs, OAuthClientStatusResult>(`${module}:oauthClientStatus`);

/** Returns a typed Convex function reference for `<module>:removeOAuthClient`. */
export const connectorsRemoveOAuthClientReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsRemoveOAuthClientReference =>
  makeFunctionReference<"action", RemoveOAuthClientArgs, RemoveOAuthClientResult>(`${module}:removeOAuthClient`);

/** Default typed Convex function reference for `connectors:configureOAuthClient`. */
export const connectorsConfigureOAuthClient: ConnectorsConfigureOAuthClientReference = connectorsConfigureOAuthClientReference();

/** Default typed Convex function reference for `connectors:oauthClientStatus`. */
export const connectorsOAuthClientStatus: ConnectorsOAuthClientStatusReference = connectorsOAuthClientStatusReference();

/** Default typed Convex function reference for `connectors:removeOAuthClient`. */
export const connectorsRemoveOAuthClient: ConnectorsRemoveOAuthClientReference = connectorsRemoveOAuthClientReference();

/** Minimal Convex action runner compatible with `ConvexHttpClient`, `convex-test`, and `jive-daemon` proxies. */
export interface ConnectorsOAuthClientRunner {
  action(reference: ConnectorsConfigureOAuthClientReference, args: ConfigureOAuthClientArgs): Promise<unknown>;
  action(reference: ConnectorsOAuthClientStatusReference, args: OAuthClientStatusArgs): Promise<unknown>;
  action(reference: ConnectorsRemoveOAuthClientReference, args: RemoveOAuthClientArgs): Promise<unknown>;
}

/** Typed call input for configuring an organization-owned OAuth client through `connectors:configureOAuthClient`. */
export interface ConfigureOAuthClientCall {
  readonly connector: string;
  readonly method: string;
  readonly clientId: string;
  readonly maybeClientSecret: Option.Option<string>;
  readonly sessionToken: string;
}

/** Default optional fields for a `connectors:configureOAuthClient` call. */
export const CONFIGURE_OAUTH_CLIENT_CALL_DEFAULTS: Pick<ConfigureOAuthClientCall, "maybeClientSecret"> = {
  maybeClientSecret: Option.none(),
};

/** Typed call input for inspecting an organization-owned OAuth client through `connectors:oauthClientStatus`. */
export interface OAuthClientStatusCall {
  readonly connector: string;
  readonly method: string;
  readonly sessionToken: string;
}

/** Typed call input for removing an organization-owned OAuth client through `connectors:removeOAuthClient`. */
export interface RemoveOAuthClientCall {
  readonly connector: string;
  readonly method: string;
  readonly sessionToken: string;
}

export interface ConnectorsOAuthClientOptions {
  /** Convex module exporting `connectorFunctions` (defaults to `DEFAULT_CONNECTORS_MODULE`, `"connectors"`). */
  readonly module: string;
}

export const CONNECTORS_OAUTH_CLIENT_DEFAULTS: ConnectorsOAuthClientOptions = {
  module: DEFAULT_CONNECTORS_MODULE,
};

export interface ConnectorsOAuthClientClient {
  readonly references: {
    readonly configureOAuthClient: ConnectorsConfigureOAuthClientReference;
    readonly oauthClientStatus: ConnectorsOAuthClientStatusReference;
    readonly removeOAuthClient: ConnectorsRemoveOAuthClientReference;
  };
  readonly configureOAuthClient: (call: ConfigureOAuthClientCall) => Promise<DecodedConfigureOAuthClientResult>;
  readonly oauthClientStatus: (call: OAuthClientStatusCall) => Promise<DecodedOAuthClientStatusResult>;
  readonly removeOAuthClient: (call: RemoveOAuthClientCall) => Promise<DecodedRemoveOAuthClientResult>;
}

/** Encodes a `ConfigureOAuthClientCall` into wire `ConfigureOAuthClientArgs`, omitting absent `clientSecret`. */
export const encodeConfigureOAuthClientArgs = (call: ConfigureOAuthClientCall): ConfigureOAuthClientArgs =>
  Schema.encodeSync(ConfigureOAuthClientArgsSchema)({
    connector: call.connector,
    method: call.method,
    clientId: call.clientId,
    maybeClientSecret: call.maybeClientSecret,
    sessionToken: call.sessionToken,
  });

/** Encodes an `OAuthClientStatusCall` into wire `OAuthClientStatusArgs`. */
export const encodeOAuthClientStatusArgs = (call: OAuthClientStatusCall): OAuthClientStatusArgs =>
  Schema.encodeSync(OAuthClientStatusArgsSchema)({
    connector: call.connector,
    method: call.method,
    sessionToken: call.sessionToken,
  });

/** Encodes a `RemoveOAuthClientCall` into wire `RemoveOAuthClientArgs`. */
export const encodeRemoveOAuthClientArgs = (call: RemoveOAuthClientCall): RemoveOAuthClientArgs =>
  Schema.encodeSync(RemoveOAuthClientArgsSchema)({
    connector: call.connector,
    method: call.method,
    sessionToken: call.sessionToken,
  });

/** Invokes `connectors:configureOAuthClient` and decodes the secret-free response with `ConfigureOAuthClientResultSchema`. */
export const invokeConfigureOAuthClient = async (
  runner: ConnectorsOAuthClientRunner,
  call: ConfigureOAuthClientCall,
  options: ConnectorsOAuthClientOptions = CONNECTORS_OAUTH_CLIENT_DEFAULTS,
): Promise<DecodedConfigureOAuthClientResult> => {
  const reference = connectorsConfigureOAuthClientReference(options.module);
  const raw = await runner.action(reference, encodeConfigureOAuthClientArgs(call));
  return Schema.decodeUnknownSync(ConfigureOAuthClientResultSchema)(raw);
};

/** Invokes `connectors:oauthClientStatus` and decodes the secret-free response with `OAuthClientStatusResultSchema`. */
export const invokeOAuthClientStatus = async (
  runner: ConnectorsOAuthClientRunner,
  call: OAuthClientStatusCall,
  options: ConnectorsOAuthClientOptions = CONNECTORS_OAUTH_CLIENT_DEFAULTS,
): Promise<DecodedOAuthClientStatusResult> => {
  const reference = connectorsOAuthClientStatusReference(options.module);
  const raw = await runner.action(reference, encodeOAuthClientStatusArgs(call));
  return Schema.decodeUnknownSync(OAuthClientStatusResultSchema)(raw);
};

/** Invokes `connectors:removeOAuthClient` and decodes the response with `RemoveOAuthClientResultSchema`. */
export const invokeRemoveOAuthClient = async (
  runner: ConnectorsOAuthClientRunner,
  call: RemoveOAuthClientCall,
  options: ConnectorsOAuthClientOptions = CONNECTORS_OAUTH_CLIENT_DEFAULTS,
): Promise<DecodedRemoveOAuthClientResult> => {
  const reference = connectorsRemoveOAuthClientReference(options.module);
  const raw = await runner.action(reference, encodeRemoveOAuthClientArgs(call));
  return Schema.decodeUnknownSync(RemoveOAuthClientResultSchema)(raw);
};

/** Creates a reusable typed client for `configureOAuthClient`, `oauthClientStatus`, and `removeOAuthClient`. */
export const createConnectorsOAuthClientClient = (
  runner: ConnectorsOAuthClientRunner,
  options: ConnectorsOAuthClientOptions = CONNECTORS_OAUTH_CLIENT_DEFAULTS,
): ConnectorsOAuthClientClient => {
  const references = {
    configureOAuthClient: connectorsConfigureOAuthClientReference(options.module),
    oauthClientStatus: connectorsOAuthClientStatusReference(options.module),
    removeOAuthClient: connectorsRemoveOAuthClientReference(options.module),
  };
  return {
    references,
    configureOAuthClient: async (call) =>
      Schema.decodeUnknownSync(ConfigureOAuthClientResultSchema)(await runner.action(references.configureOAuthClient, encodeConfigureOAuthClientArgs(call))),
    oauthClientStatus: async (call) =>
      Schema.decodeUnknownSync(OAuthClientStatusResultSchema)(await runner.action(references.oauthClientStatus, encodeOAuthClientStatusArgs(call))),
    removeOAuthClient: async (call) =>
      Schema.decodeUnknownSync(RemoveOAuthClientResultSchema)(await runner.action(references.removeOAuthClient, encodeRemoveOAuthClientArgs(call))),
  };
};

// ---------------------------------------------------------------------------
// PKCE (RFC 7636) & signed single-use OAuth callback state helpers
// ---------------------------------------------------------------------------

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(Option.getOrElse(Option.fromUndefinedOr(bytes[index]), () => 0));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const fromBase64Url = (encoded: string): Option.Option<Uint8Array<ArrayBuffer>> => {
  if (encoded.length === 0 || !BASE64URL_PATTERN.test(encoded)) return Option.none();
  const remainder = encoded.length % 4;
  if (remainder === 1) return Option.none();
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - remainder) % 4);
  try {
    const raw = atob(padded);
    const bytes = new Uint8Array(new ArrayBuffer(raw.length));
    for (let index = 0; index < raw.length; index += 1) {
      bytes[index] = raw.charCodeAt(index);
    }
    return Option.some(bytes);
  } catch {
    return Option.none();
  }
};

const constantTimeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return diff === 0;
};

const hmacSha256Base64Url = async (secret: string, message: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", TEXT_ENCODER.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(message));
  return toBase64Url(new Uint8Array(signature));
};

/** Whether `verifier` satisfies RFC 7636 PKCE verifier syntax (43..128 unreserved ASCII characters). */
export const isValidPkceVerifier = (verifier: string): boolean => PKCE_VERIFIER_PATTERN.test(verifier);

/** Generates a cryptographically random RFC 7636 PKCE code verifier (default 32 random bytes -> 43 base64url chars). */
export const generatePkceVerifier = (byteLength = 32): string => {
  if (!Number.isInteger(byteLength) || byteLength < 32 || byteLength > 96) {
    throw new Error(`PKCE verifier byteLength must be an integer between 32 and 96 (got ${String(byteLength)}).`);
  }
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
};

/** Computes the RFC 7636 `S256` PKCE code challenge (`base64url(SHA-256(ASCII(verifier)))`). */
export const computePkceS256Challenge = async (verifier: string): Promise<string> => {
  if (!isValidPkceVerifier(verifier)) {
    throw new Error("Invalid PKCE code verifier.");
  }
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(verifier));
  return toBase64Url(new Uint8Array(digest));
};

/** Verifies an RFC 7636 `S256` PKCE verifier against a recorded challenge using constant-time comparison. */
export const verifyPkceS256Challenge = async (verifier: string, challenge: string): Promise<boolean> => {
  if (!isValidPkceVerifier(verifier) || challenge.length === 0 || !BASE64URL_PATTERN.test(challenge)) return false;
  const computed = await computePkceS256Challenge(verifier);
  return constantTimeEqual(computed, challenge);
};

/** Signed OAuth callback state payload strictly bound to `(organization, mount, method, caller)` and expiry. */
export const OAuthStatePayloadSchema = Schema.Struct({
  nonce: Schema.String.check(Schema.isMinLength(16)),
  organization: Schema.String.check(Schema.isMinLength(1)),
  mount: Schema.String.check(Schema.isMinLength(1)),
  method: Schema.String.check(Schema.isMinLength(1)),
  caller: Schema.String.check(Schema.isMinLength(1)),
  issuedAt: Schema.Number,
  expiresAt: Schema.Number,
  maybeCodeChallenge: Schema.OptionFromOptionalKey(Schema.String),
}).pipe(Schema.encodeKeys({ maybeCodeChallenge: "codeChallenge" }));
export type OAuthStatePayload = typeof OAuthStatePayloadSchema.Type;

const OAuthStatePayloadJsonSchema = Schema.fromJsonString(OAuthStatePayloadSchema);

/** Input to {@link issueOAuthStateToken}. */
export interface IssueOAuthStateInput {
  readonly secret: string;
  readonly organization: string;
  readonly mount: string;
  readonly method: string;
  readonly caller: string;
  readonly maybeCodeChallenge: Option.Option<string>;
  readonly maybeNonce: Option.Option<string>;
  readonly ttlMs: number;
  readonly now: number;
}

/** Default optional fields for {@link issueOAuthStateToken}. */
export const ISSUE_OAUTH_STATE_DEFAULTS: Pick<IssueOAuthStateInput, "maybeCodeChallenge" | "maybeNonce" | "ttlMs"> = {
  maybeCodeChallenge: Option.none(),
  maybeNonce: Option.none(),
  ttlMs: DEFAULT_OAUTH_STATE_TTL_MS,
};

/** Minted HMAC-SHA256 signed OAuth callback state token and its decoded payload. */
export interface IssuedOAuthState {
  readonly state: string;
  readonly payload: OAuthStatePayload;
}

/** Issues an HMAC-SHA256 signed OAuth callback state token (`v1.<payload>.<mac>`) bound to organization, mount, method, caller, and TTL. */
export const issueOAuthStateToken = async (input: IssueOAuthStateInput): Promise<Result.Result<IssuedOAuthState, string>> => {
  if (input.secret.length === 0) return Result.fail("OAuth state signing secret is not configured.");
  if (!isCleanNonEmptyTrimmed(input.organization)) return Result.fail("OAuth state organization must be a non-empty trimmed string.");
  if (!isCleanNonEmptyTrimmed(input.mount)) return Result.fail("OAuth state mount must be a non-empty trimmed string.");
  if (!isValidOAuthMethod(input.method)) return Result.fail("OAuth state method must be a valid lowercase slug.");
  if (!isCleanNonEmptyTrimmed(input.caller)) return Result.fail("OAuth state caller must be a non-empty trimmed string.");
  if (!Number.isFinite(input.now)) return Result.fail("OAuth state timestamp must be finite.");
  if (!Number.isInteger(input.ttlMs) || input.ttlMs < 1 || input.ttlMs > MAX_OAUTH_STATE_TTL_MS) {
    return Result.fail(`OAuth state ttlMs must be an integer between 1 and ${MAX_OAUTH_STATE_TTL_MS}.`);
  }
  const nonce = Option.getOrElse(input.maybeNonce, () => toBase64Url(crypto.getRandomValues(new Uint8Array(24))));
  if (nonce.length < 16 || !isCleanNonEmptyTrimmed(nonce)) {
    return Result.fail("OAuth state nonce must be at least 16 trimmed characters without control characters.");
  }
  if (Option.isSome(input.maybeCodeChallenge) && !BASE64URL_PATTERN.test(input.maybeCodeChallenge.value)) {
    return Result.fail("OAuth state PKCE codeChallenge must be base64url encoded.");
  }
  const payload: OAuthStatePayload = {
    nonce,
    organization: input.organization,
    mount: input.mount,
    method: input.method,
    caller: input.caller,
    issuedAt: input.now,
    expiresAt: input.now + input.ttlMs,
    maybeCodeChallenge: input.maybeCodeChallenge,
  };
  const encodedPayload = toBase64Url(TEXT_ENCODER.encode(Schema.encodeSync(OAuthStatePayloadJsonSchema)(payload)));
  const mac = await hmacSha256Base64Url(input.secret, `${OAUTH_STATE_SIGNING_DOMAIN}${encodedPayload}`);
  return Result.succeed({ state: `v1.${encodedPayload}.${mac}`, payload });
};

/** Input to {@link verifyOAuthStateToken}. */
export interface VerifyOAuthStateInput {
  readonly secret: string;
  readonly state: string;
  readonly expectedOrganization: string;
  readonly maybeExpectedMount: Option.Option<string>;
  readonly maybeExpectedMethod: Option.Option<string>;
  readonly maybeExpectedCaller: Option.Option<string>;
  readonly now: number;
}

/** Default optional binding filters for {@link verifyOAuthStateToken}. */
export const VERIFY_OAUTH_STATE_DEFAULTS: Pick<VerifyOAuthStateInput, "maybeExpectedMount" | "maybeExpectedMethod" | "maybeExpectedCaller"> = {
  maybeExpectedMount: Option.none(),
  maybeExpectedMethod: Option.none(),
  maybeExpectedCaller: Option.none(),
};

export type OAuthStateVerificationError = "unconfigured" | "invalid_format" | "invalid_signature" | "expired" | "binding_mismatch" | "replayed";

export type OAuthStateVerificationResult =
  | { readonly status: "valid"; readonly payload: OAuthStatePayload }
  | { readonly status: "invalid"; readonly code: OAuthStateVerificationError; readonly reason: string };

const MAX_CLOCK_SKEW_MS = 60_000;

/**
 * Verifies an HMAC-SHA256 signed OAuth state token using constant-time MAC verification, TTL bounds, and strict
 * `(organization, mount, method, caller)` binding. Does not consume the nonce; use {@link verifyAndConsumeOAuthState}
 * for single-use enforcement.
 */
export const verifyOAuthStateToken = async (input: VerifyOAuthStateInput): Promise<OAuthStateVerificationResult> => {
  if (input.secret.length === 0) {
    return { status: "invalid", code: "unconfigured", reason: "OAuth state signing secret is not configured." };
  }
  const parts = input.state.split(".");
  if (parts.length !== 3) {
    return { status: "invalid", code: "invalid_format", reason: "Invalid OAuth callback state." };
  }
  const maybeVersion = Option.fromUndefinedOr(parts[0]);
  const maybeEncodedPayload = Option.fromUndefinedOr(parts[1]);
  const maybeProvidedMac = Option.fromUndefinedOr(parts[2]);
  if (
    !Option.contains(maybeVersion, "v1") ||
    Option.isNone(maybeEncodedPayload) ||
    Option.isNone(maybeProvidedMac) ||
    maybeEncodedPayload.value.length === 0 ||
    maybeProvidedMac.value.length === 0
  ) {
    return { status: "invalid", code: "invalid_format", reason: "Invalid OAuth callback state." };
  }
  const expectedMac = await hmacSha256Base64Url(input.secret, `${OAUTH_STATE_SIGNING_DOMAIN}${maybeEncodedPayload.value}`);
  if (!constantTimeEqual(expectedMac, maybeProvidedMac.value)) {
    return { status: "invalid", code: "invalid_signature", reason: "Invalid OAuth callback state." };
  }
  const maybeBytes = fromBase64Url(maybeEncodedPayload.value);
  if (Option.isNone(maybeBytes)) {
    return { status: "invalid", code: "invalid_format", reason: "Invalid OAuth callback state." };
  }
  const decoded = Schema.decodeUnknownResult(OAuthStatePayloadJsonSchema)(TEXT_DECODER.decode(maybeBytes.value));
  if (Result.isFailure(decoded)) {
    return { status: "invalid", code: "invalid_format", reason: "Invalid OAuth callback state." };
  }
  const payload = decoded.success;
  if (
    !Number.isFinite(payload.issuedAt) ||
    !Number.isFinite(payload.expiresAt) ||
    payload.expiresAt <= payload.issuedAt ||
    payload.issuedAt > input.now + MAX_CLOCK_SKEW_MS
  ) {
    return { status: "invalid", code: "invalid_format", reason: "Invalid OAuth callback state." };
  }
  if (input.now >= payload.expiresAt) {
    return { status: "invalid", code: "expired", reason: "This sign-in attempt has expired. Start the sign-in again." };
  }
  if (
    payload.organization !== input.expectedOrganization ||
    (Option.isSome(input.maybeExpectedMount) && payload.mount !== input.maybeExpectedMount.value) ||
    (Option.isSome(input.maybeExpectedMethod) && payload.method !== input.maybeExpectedMethod.value) ||
    (Option.isSome(input.maybeExpectedCaller) && payload.caller !== input.maybeExpectedCaller.value)
  ) {
    return { status: "invalid", code: "binding_mismatch", reason: "Invalid OAuth callback state." };
  }
  return { status: "valid", payload };
};

/**
 * Single-use replay store for verified OAuth callback state nonces.
 * `consume` atomically records `(organization, nonce)` until `expiresAt` and returns `true` only on first use.
 */
export interface OAuthStateReplayStore {
  readonly consume: (input: { readonly organization: string; readonly nonce: string; readonly expiresAt: number; readonly now: number }) => Promise<boolean>;
}

/** Creates an in-memory single-use {@link OAuthStateReplayStore} suitable for tests and single-isolate runtimes. */
export const createInMemoryOAuthStateReplayStore = (): OAuthStateReplayStore => {
  const consumed = new Map<string, number>();
  return {
    consume: ({ organization, nonce, expiresAt, now }) => {
      for (const [key, entryExpiresAt] of consumed) {
        if (entryExpiresAt <= now) consumed.delete(key);
      }
      const key = `${organization}\0${nonce}`;
      const maybeExisting = Option.fromUndefinedOr(consumed.get(key));
      if (Option.exists(maybeExisting, (existingExpiresAt) => existingExpiresAt > now)) {
        return Promise.resolve(false);
      }
      consumed.set(key, expiresAt);
      return Promise.resolve(true);
    },
  };
};

/** Verifies an OAuth state token and atomically consumes its nonce in `replayStore` to reject replays. */
export const verifyAndConsumeOAuthState = async (
  input: VerifyOAuthStateInput & { readonly replayStore: OAuthStateReplayStore },
): Promise<OAuthStateVerificationResult> => {
  const verified = await verifyOAuthStateToken(input);
  if (verified.status !== "valid") return verified;
  const accepted = await input.replayStore.consume({
    organization: verified.payload.organization,
    nonce: verified.payload.nonce,
    expiresAt: verified.payload.expiresAt,
    now: input.now,
  });
  if (!accepted) {
    return { status: "invalid", code: "replayed", reason: "This sign-in callback has already been used. Start a new sign-in if needed." };
  }
  return verified;
};
