import { httpActionGeneric, type GenericActionCtx, type GenericDataModel, type HttpRouter } from "convex/server";
import { Option, Record, Result } from "effect";
import {
  CONNECTOR_OAUTH_CALLBACK_PATH,
  OAUTH_STATE_SECRET_VARIABLE,
  ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
  VERIFY_OAUTH_STATE_DEFAULTS,
  createInMemoryOAuthStateReplayStore,
  resolveOrganizationOAuthCallbackUrl,
  verifyAndConsumeOAuthState,
  type OAuthStatePayload,
  type OAuthStateReplayStore,
} from "../../src/shared/oauth-client";
import { SESSION_SYNC_SECRET_VARIABLE } from "../session-sync/index";
import { containsSecretFragment, sanitizeOAuthClientReason } from "./oauth-client";
import { sanitizeReason } from "./telemetry-sanitize";

/**
 * Generic organization-server OAuth PKCE callback route (`GET /connectors/oauth/callback`).
 *
 * Designed for seamless alignment between Convex HTTP Actions today (`installConnectorOAuthHttp`) and Cloudflare
 * Workers Gateway (`#81`) tomorrow: the core `handleConnectorOAuthCallbackRequest` operates strictly on Web Standard
 * `Request`/`Response` + a pluggable `onComplete` delegate, validates `state` + `code`/`error` query parameters,
 * enforces TTL + constant-time HMAC signature verification + single-use replay protection, and emits hardened
 * `Cache-Control: no-store` / `Referrer-Policy: no-referrer` HTML or JSON responses that never echo `code`, `state`,
 * or `clientSecret`.
 */

const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;
const MAX_STATE_PARAM_LENGTH = 4096;
const MAX_CODE_PARAM_LENGTH = 4096;
const MAX_ERROR_PARAM_LENGTH = 128;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};

/** Authorized OAuth callback payload delivered to the pluggable completion handler after single-use state verification. */
export interface OAuthCallbackAuthorizedCompletion {
  readonly kind: "authorized";
  readonly organization: string;
  readonly state: OAuthStatePayload;
  /** Authorization code returned by the OAuth provider (never echoed in HTTP responses or error messages). */
  readonly code: string;
  /** Validated canonical callback URL (`https://<org-domain>/connectors/oauth/callback`) without query parameters. */
  readonly redirectUri: string;
}

/** Provider-error OAuth callback payload delivered to the pluggable completion handler after single-use state verification. */
export interface OAuthCallbackProviderError {
  readonly kind: "provider_error";
  readonly organization: string;
  readonly state: OAuthStatePayload;
  readonly error: string;
  readonly maybeErrorDescription: Option.Option<string>;
}

export type OAuthCallbackCompletionInput = OAuthCallbackAuthorizedCompletion | OAuthCallbackProviderError;

export type OAuthCallbackCompletionOutcome =
  | {
      readonly status: "completed";
      readonly mount: string;
      readonly method: string;
      readonly maybeConnectionId: Option.Option<string>;
      readonly maybeMessage: Option.Option<string>;
    }
  | {
      readonly status: "refused";
      readonly reason: string;
      readonly httpStatus: number;
    };

/** Pluggable completion delegate for Convex HTTP Actions (`ctx` + verified callback input). */
export type OAuthCallbackCompletionHandler = (
  ctx: GenericActionCtx<GenericDataModel>,
  input: OAuthCallbackCompletionInput,
) => Promise<OAuthCallbackCompletionOutcome>;

/** Pure Web-Standard request handler options (reusable directly in Cloudflare Workers Gateway or tests). */
export interface HandleOAuthCallbackOptions {
  readonly organization: string;
  readonly findStateSecret: () => Option.Option<string>;
  readonly replayStore: OAuthStateReplayStore;
  readonly now: () => number;
  /** Optional explicit canonical redirect URI; when `Option.none()`, derived and validated from the request origin. */
  readonly maybeRedirectUri: Option.Option<string>;
  readonly onComplete: (input: OAuthCallbackCompletionInput) => Promise<OAuthCallbackCompletionOutcome>;
}

/** Input to {@link connectorOAuthCallbackHttp} and {@link installConnectorOAuthHttp}. */
export interface ConnectorOAuthHttpInput {
  readonly organization: string;
  readonly findStateSecret: () => Option.Option<string>;
  /**
   * Single-use replay store for verified OAuth state nonces. Defaults to an in-memory store; multi-isolate Convex or
   * Cloudflare Workers deployments can pass a table-backed or D1/KV-backed {@link OAuthStateReplayStore}.
   */
  readonly replayStore: OAuthStateReplayStore;
  readonly now: () => number;
  readonly maybeRedirectUri: Option.Option<string>;
  readonly onComplete: OAuthCallbackCompletionHandler;
}

const defaultFindStateSecret = (): Option.Option<string> =>
  Option.orElse(
    Option.filter(Option.fromUndefinedOr(process.env[OAUTH_STATE_SECRET_VARIABLE]), (value) => value.length > 0),
    () => Option.filter(Option.fromUndefinedOr(process.env[SESSION_SYNC_SECRET_VARIABLE]), (value) => value.length > 0),
  );

/** Default optional settings for {@link installConnectorOAuthHttp} and {@link connectorOAuthCallbackHttp}. Spread first. */
export const CONNECTOR_OAUTH_HTTP_DEFAULTS: Pick<ConnectorOAuthHttpInput, "findStateSecret" | "replayStore" | "now" | "maybeRedirectUri"> = {
  findStateSecret: defaultFindStateSecret,
  replayStore: createInMemoryOAuthStateReplayStore(),
  now: Date.now,
  maybeRedirectUri: Option.none(),
};

const escapeHtml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const prefersJson = (request: Request): boolean => {
  const maybeAccept = Option.fromNullOr(request.headers.get("accept"));
  if (Option.isNone(maybeAccept)) return false;
  const accept = maybeAccept.value.toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
};

const renderSafeHtml = (title: string, message: string): string =>
  [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>${escapeHtml(message)}</p>`,
    "</main>",
    "</body>",
    "</html>",
  ].join("");

const respond = (
  request: Request,
  status: number,
  body: Readonly<Record<string, unknown>>,
  html: { readonly title: string; readonly message: string },
  extraHeaders: Readonly<Record<string, string>> = {},
): Response => {
  if (prefersJson(request)) {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        ...SECURITY_HEADERS,
        ...extraHeaders,
        "content-type": "application/json; charset=utf-8",
      },
    });
  }
  return new Response(renderSafeHtml(html.title, html.message), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      ...extraHeaders,
      "content-type": "text/html; charset=utf-8",
    },
  });
};

const readSingleQueryParam = (params: URLSearchParams, name: string): Result.Result<Option.Option<string>, string> => {
  const values = params.getAll(name);
  if (values.length > 1) return Result.fail(`Duplicate OAuth callback parameter "${name}".`);
  return Result.succeed(Option.fromUndefinedOr(values[0]));
};

const isCleanParam = (value: string, maxLength: number): boolean =>
  value.length > 0 && value.length <= maxLength && value.trim() === value && !CONTROL_CHAR_PATTERN.test(value);

const clampErrorStatus = (status: number): number => (Number.isInteger(status) && status >= 400 && status <= 599 ? status : 400);

const parseRequestUrl = (rawUrl: string): Option.Option<URL> => {
  try {
    return Option.some(new URL(rawUrl));
  } catch {
    return Option.none();
  }
};

/**
 * Handles a `GET /connectors/oauth/callback` HTTP request using pure Web Standard APIs.
 *
 * - Rejects non-GET requests with `405` and duplicate query parameters with `400`.
 * - Verifies `state` (constant-time HMAC-SHA256, organization binding, TTL, single-use replay rejection).
 * - Handles provider `error` / `error_description` responses cleanly and safely without XSS or secret leakage.
 * - Delegates verified `code` exchanges to `options.onComplete`, scrubbing `code` from all responses and errors.
 */
export const handleConnectorOAuthCallbackRequest = async (request: Request, options: HandleOAuthCallbackOptions): Promise<Response> => {
  if (request.method.toUpperCase() !== "GET") {
    return respond(
      request,
      405,
      { status: "refused", reason: "Method not allowed." },
      { title: "Method Not Allowed", message: "Only GET requests are accepted at the OAuth callback." },
      { allow: "GET" },
    );
  }

  const maybeSecret = options.findStateSecret();
  if (Option.isNone(maybeSecret)) {
    return respond(
      request,
      503,
      { status: "refused", reason: "OAuth callback signing is not configured on this organization server." },
      { title: "Sign-In Unavailable", message: "OAuth callback signing is not configured on this organization server." },
    );
  }

  const maybeParsedUrl = parseRequestUrl(request.url);
  if (Option.isNone(maybeParsedUrl)) {
    return respond(
      request,
      400,
      { status: "refused", reason: "Malformed OAuth callback request URL." },
      { title: "Invalid Sign-In Callback", message: "Malformed OAuth callback request URL." },
    );
  }
  const parsedUrl = maybeParsedUrl.value;

  const params = parsedUrl.searchParams;
  const stateParam = readSingleQueryParam(params, "state");
  const codeParam = readSingleQueryParam(params, "code");
  const errorParam = readSingleQueryParam(params, "error");
  const errorDescParam = readSingleQueryParam(params, "error_description");
  if (Result.isFailure(stateParam) || Result.isFailure(codeParam) || Result.isFailure(errorParam) || Result.isFailure(errorDescParam)) {
    return respond(
      request,
      400,
      { status: "refused", reason: "Duplicate OAuth callback query parameters are not allowed." },
      { title: "Invalid Sign-In Callback", message: "Duplicate OAuth callback query parameters are not allowed." },
    );
  }

  const maybeState = stateParam.success;
  if (Option.isNone(maybeState) || !isCleanParam(maybeState.value, MAX_STATE_PARAM_LENGTH)) {
    return respond(
      request,
      400,
      { status: "refused", reason: "OAuth callback is missing a valid state parameter." },
      { title: "Invalid Sign-In Callback", message: "OAuth callback is missing a valid state parameter." },
    );
  }

  const verification = await verifyAndConsumeOAuthState({
    ...VERIFY_OAUTH_STATE_DEFAULTS,
    secret: maybeSecret.value,
    state: maybeState.value,
    expectedOrganization: options.organization,
    now: options.now(),
    replayStore: options.replayStore,
  });
  if (verification.status !== "valid") {
    const httpStatus = verification.code === "replayed" ? 409 : verification.code === "unconfigured" ? 503 : 400;
    return respond(
      request,
      httpStatus,
      { status: "refused", code: verification.code, reason: verification.reason },
      { title: "Sign-In Could Not Complete", message: verification.reason },
    );
  }
  const statePayload = verification.payload;

  const maybeProviderError = errorParam.success;
  if (Option.isSome(maybeProviderError)) {
    const sanitizedError = sanitizeReason(maybeProviderError.value).slice(0, MAX_ERROR_PARAM_LENGTH);
    const providerErrorCode = sanitizedError.length > 0 ? sanitizedError : "oauth_error";
    const maybeDescription = Option.filter(Option.map(errorDescParam.success, sanitizeReason), (text) => text.length > 0);
    const defaultMessage = Option.match(maybeDescription, {
      onNone: () => `The OAuth provider declined the sign-in (${providerErrorCode}).`,
      onSome: (description) => `The OAuth provider declined the sign-in (${providerErrorCode}): ${description}`,
    });
    try {
      const outcome = await options.onComplete({
        kind: "provider_error",
        organization: options.organization,
        state: statePayload,
        error: providerErrorCode,
        maybeErrorDescription: maybeDescription,
      });
      if (outcome.status === "refused") {
        const safeReason = sanitizeOAuthClientReason(outcome.reason, Option.none(), defaultMessage);
        return respond(
          request,
          clampErrorStatus(outcome.httpStatus),
          { status: "refused", error: providerErrorCode, reason: safeReason },
          { title: "Sign-In Declined", message: safeReason },
        );
      }
    } catch {
      // Fall through to the safe sanitized provider error response without leaking internal errors.
    }
    return respond(
      request,
      400,
      { status: "refused", error: providerErrorCode, reason: defaultMessage },
      { title: "Sign-In Declined", message: defaultMessage },
    );
  }

  const maybeCode = codeParam.success;
  if (Option.isNone(maybeCode) || !isCleanParam(maybeCode.value, MAX_CODE_PARAM_LENGTH)) {
    return respond(
      request,
      400,
      { status: "refused", reason: "OAuth callback is missing a valid authorization code." },
      { title: "Invalid Sign-In Callback", message: "OAuth callback is missing a valid authorization code." },
    );
  }
  const code = maybeCode.value;

  const resolvedRedirect = Option.match(options.maybeRedirectUri, {
    onSome: (explicit) => Result.succeed(explicit),
    onNone: () =>
      resolveOrganizationOAuthCallbackUrl({
        ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
        maybeOrganizationHttpUrl: Option.some(parsedUrl.origin),
      }),
  });
  if (Result.isFailure(resolvedRedirect)) {
    return respond(
      request,
      400,
      { status: "refused", reason: "Invalid OAuth callback origin." },
      { title: "Invalid Sign-In Callback", message: "Invalid OAuth callback origin." },
    );
  }

  try {
    const outcome = await options.onComplete({
      kind: "authorized",
      organization: options.organization,
      state: statePayload,
      code,
      redirectUri: resolvedRedirect.success,
    });
    if (outcome.status === "refused") {
      const safeReason = sanitizeOAuthClientReason(outcome.reason, Option.some(code), "Completing the OAuth sign-in was refused.");
      return respond(
        request,
        clampErrorStatus(outcome.httpStatus),
        { status: "refused", reason: safeReason },
        { title: "Sign-In Refused", message: safeReason },
      );
    }
    const safeMessage = Option.match(outcome.maybeMessage, {
      onNone: () => "Sign-in completed. You can close this window and return to Jive.",
      onSome: (message) => sanitizeOAuthClientReason(message, Option.some(code), "Sign-in completed. You can close this window and return to Jive."),
    });
    const maybeSafeConnectionId = Option.filter(outcome.maybeConnectionId, (id) => !containsSecretFragment(id, code));
    return respond(
      request,
      200,
      {
        status: "completed",
        mount: outcome.mount,
        method: outcome.method,
        ...Record.getSomes({ connectionId: maybeSafeConnectionId }),
        message: safeMessage,
      },
      { title: "Sign-In Complete", message: safeMessage },
    );
  } catch {
    return respond(
      request,
      502,
      { status: "refused", reason: "Completing the OAuth sign-in failed." },
      { title: "Sign-In Failed", message: "Completing the OAuth sign-in failed. Return to Jive and try again." },
    );
  }
};

/** Convex `httpActionGeneric` handler for `GET /connectors/oauth/callback`. */
export const connectorOAuthCallbackHttp = (input: ConnectorOAuthHttpInput) =>
  httpActionGeneric(async (ctx, request) =>
    handleConnectorOAuthCallbackRequest(request, {
      organization: input.organization,
      findStateSecret: input.findStateSecret,
      replayStore: input.replayStore,
      now: input.now,
      maybeRedirectUri: input.maybeRedirectUri,
      onComplete: (completion) => input.onComplete(ctx, completion),
    }),
  );

/**
 * Registers `GET /connectors/oauth/callback` on an organization's Convex `httpRouter`.
 *
 * Mount alongside `installCiHttp`, `installConnectorEventsHttp`, and `installSessionSyncHttp` in `convex/http.ts`, or
 * reuse {@link handleConnectorOAuthCallbackRequest} directly in a Cloudflare Workers Gateway (`#81`).
 */
export const installConnectorOAuthHttp = (http: HttpRouter, input: ConnectorOAuthHttpInput): string => {
  http.route({
    path: CONNECTOR_OAUTH_CALLBACK_PATH,
    method: "GET",
    handler: connectorOAuthCallbackHttp(input),
  });
  return CONNECTOR_OAUTH_CALLBACK_PATH;
};
