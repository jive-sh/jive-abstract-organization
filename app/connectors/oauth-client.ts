import { actionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Array, Option, Predicate, Record, Result, Schema } from "effect";
import {
  MAX_OAUTH_CLIENT_ID_LENGTH,
  MAX_OAUTH_CLIENT_SECRET_LENGTH,
  ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
  configureOAuthClientArgsFields,
  configureOAuthClientArgsValidator,
  configureOAuthClientResultValidator,
  isValidOAuthMethod,
  oauthClientStatusArgsFields,
  oauthClientStatusArgsValidator,
  oauthClientStatusResultValidator,
  removeOAuthClientArgsFields,
  removeOAuthClientArgsValidator,
  removeOAuthClientResultValidator,
  resolveOrganizationOAuthCallbackUrl,
  type ConfigureOAuthClientArgs,
  type ConfigureOAuthClientResult,
  type OAuthClientStatusArgs,
  type OAuthClientStatusResult,
  type RemoveOAuthClientArgs,
  type RemoveOAuthClientResult,
} from "../../src/shared/oauth-client";
import { resolvePersonCaller } from "../callers";
import { authorizePersonCapability, type TeamAuthSettings } from "../teams/index";
import { findComponentFunction } from "./component-function";
import type { InstalledConnector } from "./inventory";
import { sanitizeReason } from "./telemetry-sanitize";

export {
  configureOAuthClientArgsFields,
  configureOAuthClientArgsValidator,
  configureOAuthClientResultValidator,
  oauthClientStatusArgsFields,
  oauthClientStatusArgsValidator,
  oauthClientStatusResultValidator,
  removeOAuthClientArgsFields,
  removeOAuthClientArgsValidator,
  removeOAuthClientResultValidator,
  type ConfigureOAuthClientArgs,
  type ConfigureOAuthClientResult,
  type OAuthClientStatusArgs,
  type OAuthClientStatusResult,
  type RemoveOAuthClientArgs,
  type RemoveOAuthClientResult,
};

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

export interface OAuthClientFunctionsInput extends TeamAuthSettings {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  /** Optional explicit organization HTTP origin override (defaults to `JIVE_ORGANIZATION_HTTP_URL` / `CONVEX_SITE_URL`). */
  readonly maybeOrganizationHttpUrl: Option.Option<string>;
}

const refused = (reason: string): { readonly status: "refused"; readonly reason: string } => ({ status: "refused", reason });

const isCleanNonEmptyTrimmed = (value: string): boolean => value.length > 0 && value.trim() === value && !CONTROL_CHAR_PATTERN.test(value);

const isMissingComponentFunctionError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : Predicate.isString(error) ? error : "";
  return /(?:no such export|could(?: not|n't) find (?:public |internal )?function|could not find module for:|function not found|not a function)/i.test(message);
};

const WRONG_FUNCTION_KIND_PATTERN =
  /(?:cannot run (?:a |an )?(?:query|mutation|action) as (?:a |an )?(?:query|mutation|action)|is not (?:a |an )?(?:query|mutation|action))/i;

const isWrongFunctionKindError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : Predicate.isString(error) ? error : "";
  return WRONG_FUNCTION_KIND_PATTERN.test(message);
};

/**
 * Checks whether `text` contains `secret` or any significant substring of `secret` (case-insensitively, plus
 * URL-encoded forms). Used to guarantee no fragment of a caller-supplied `clientSecret` can ever appear in a refusal.
 */
export const containsSecretFragment = (text: string, secret: string): boolean => {
  if (text.length === 0 || secret.length === 0) return false;
  const hay = text.toLowerCase();
  const candidates = [secret, secret.trim(), encodeURIComponent(secret)];
  for (const candidate of candidates) {
    if (candidate.length === 0) continue;
    const lower = candidate.toLowerCase();
    if (hay.includes(lower)) return true;
    const windowLength = lower.length >= 6 ? 6 : lower.length;
    if (windowLength >= 4 && lower.length > windowLength) {
      for (let start = 0; start <= lower.length - windowLength; start += 1) {
        if (hay.includes(lower.slice(start, start + windowLength))) return true;
      }
    }
  }
  return false;
};

/** Sanitizes a connector refusal reason so neither secrets nor secret fragments can ever leak to callers or logs. */
export const sanitizeOAuthClientReason = (raw: string, maybeSecret: Option.Option<string>, fallback: string): string => {
  if (Option.exists(maybeSecret, (secret) => containsSecretFragment(raw, secret))) {
    return fallback;
  }
  const cleaned = sanitizeReason(raw);
  if (cleaned.length === 0 || Option.exists(maybeSecret, (secret) => containsSecretFragment(cleaned, secret))) {
    return fallback;
  }
  return cleaned;
};

const findTargetConnector = (installed: ReadonlyArray<InstalledConnector>, requested: string): Result.Result<InstalledConnector, string> => {
  if (!isCleanNonEmptyTrimmed(requested)) {
    return Result.fail("Expected a valid installed connector mount.");
  }
  const maybeByMount = Array.findFirst(installed, (one) => one.mount === requested);
  if (Option.isSome(maybeByMount)) return Result.succeed(maybeByMount.value);
  const lower = requested.toLowerCase();
  const bySystem = installed.filter((one) => one.identity.system.toLowerCase() === lower);
  if (bySystem.length === 1) {
    const maybeOnly = Array.head(bySystem);
    if (Option.isSome(maybeOnly)) return Result.succeed(maybeOnly.value);
  }
  if (bySystem.length > 1) {
    return Result.fail(`Connector "${requested}" matches multiple installed mounts; specify the exact mount name.`);
  }
  return Result.fail(`Connector "${requested}" is not installed in this organization.`);
};

type ComponentExecutionKind = "action" | "mutation" | "query";

type ComponentInvocationOutcome = { readonly status: "answered"; readonly value: unknown } | { readonly status: "unsupported" } | { readonly status: "failed" };

const invokeSingleKind = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runAction" | "runMutation" | "runQuery">,
  components: Readonly<Record<string, object>>,
  at: { readonly mount: string; readonly module: "connection"; readonly name: string },
  kind: ComponentExecutionKind,
  args: Readonly<Record<string, unknown>>,
): Promise<Option.Option<unknown>> => {
  switch (kind) {
    case "query": {
      const maybeFn = findComponentFunction<"query">(components, at);
      if (Option.isNone(maybeFn)) return Option.none();
      return Option.some(await ctx.runQuery(maybeFn.value, { ...args }));
    }
    case "mutation": {
      const maybeFn = findComponentFunction<"mutation">(components, at);
      if (Option.isNone(maybeFn)) return Option.none();
      return Option.some(await ctx.runMutation(maybeFn.value, { ...args }));
    }
    case "action": {
      const maybeFn = findComponentFunction<"action">(components, at);
      if (Option.isNone(maybeFn)) return Option.none();
      return Option.some(await ctx.runAction(maybeFn.value, { ...args }));
    }
  }
};

interface InvokeConnectorOAuthInput {
  readonly mount: string;
  readonly name: "configureOAuthClient" | "oauthClientStatus" | "removeOAuthClient";
  readonly primaryKind: ComponentExecutionKind;
  readonly fallbackKind: ComponentExecutionKind;
  readonly args: Readonly<Record<string, unknown>>;
}

const invokeConnectorOAuthFunction = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runAction" | "runMutation" | "runQuery">,
  components: Readonly<Record<string, object>>,
  input: InvokeConnectorOAuthInput,
): Promise<ComponentInvocationOutcome> => {
  const at = { mount: input.mount, module: "connection" as const, name: input.name };
  try {
    const maybeResult = await invokeSingleKind(ctx, components, at, input.primaryKind, input.args);
    if (Option.isNone(maybeResult)) return { status: "unsupported" };
    return { status: "answered", value: maybeResult.value };
  } catch (error) {
    if (isMissingComponentFunctionError(error)) return { status: "unsupported" };
    if (isWrongFunctionKindError(error)) {
      try {
        const maybeFallback = await invokeSingleKind(ctx, components, at, input.fallbackKind, input.args);
        if (Option.isNone(maybeFallback)) return { status: "unsupported" };
        return { status: "answered", value: maybeFallback.value };
      } catch (fallbackError) {
        if (isMissingComponentFunctionError(fallbackError)) return { status: "unsupported" };
        return { status: "failed" };
      }
    }
    return { status: "failed" };
  }
};

const ConnectorRefusedSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

const ConnectorConfiguredStatusSchema = Schema.Struct({
  configured: Schema.Literal(true),
  clientId: Schema.String,
  hasClientSecret: Schema.Boolean,
  updatedAt: Schema.Number,
});

const ConnectorUnconfiguredStatusSchema = Schema.Struct({
  configured: Schema.Literal(false),
});

const ConnectorConfigureAnswerSchema = Schema.Union([ConnectorConfiguredStatusSchema, ConnectorRefusedSchema]);

const ConnectorStatusAnswerSchema = Schema.Union([ConnectorConfiguredStatusSchema, ConnectorUnconfiguredStatusSchema, ConnectorRefusedSchema]);

const ConnectorRemoveAnswerSchema = Schema.Union([Schema.Struct({ removed: Schema.Boolean }), ConnectorRefusedSchema]);

/**
 * Organization-level Convex functions for configuring, inspecting, and removing organization-owned connector OAuth
 * clients (`connectors:configureOAuthClient`, `connectors:oauthClientStatus`, `connectors:removeOAuthClient`).
 *
 * Security invariants:
 * - `configureOAuthClient` and `removeOAuthClient` require a signed-in person authorized for `"connectors:manage"`
 *   with `ownerOnlyFallback: true` (CI/compute tokens, non-members, and regular members are refused).
 * - `oauthClientStatus` requires a signed-in person authorized for `"connectors:read"` and returns strictly
 *   secret-free metadata plus the server-derived authoritative `redirectUri`.
 * - Each call routes strictly to the single target installed connector mount via `findComponentFunction` and never
 *   touches any other installed connector.
 * - `clientSecret` is forwarded directly to the target connector's `connection:configureOAuthClient` action, never
 *   written to any organization table, never returned, and scrubbed from all error responses.
 */
export const oauthClientFunctions = (input: OAuthClientFunctionsInput) => {
  const { organization, installed, components, maybeOrganizationHttpUrl } = input;

  const authorizeManager = async (ctx: GenericActionCtx<GenericDataModel>, sessionToken: string): Promise<Result.Result<string, string>> => {
    const who = await resolvePersonCaller(ctx, { organization, sessionToken });
    if (who.status !== "allowed") return Result.fail(who.reason);
    const canManage = await authorizePersonCapability(ctx, {
      organization,
      person: who.caller,
      teams: input,
      capability: "connectors:manage",
      ownerOnlyFallback: true,
    });
    if (!canManage) return Result.fail("Only an owner of this organization may manage connector OAuth clients.");
    return Result.succeed(who.caller.account);
  };

  const authorizeReader = async (ctx: GenericActionCtx<GenericDataModel>, sessionToken: string): Promise<Result.Result<string, string>> => {
    const who = await resolvePersonCaller(ctx, { organization, sessionToken });
    if (who.status !== "allowed") return Result.fail(who.reason);
    const canRead = await authorizePersonCapability(ctx, {
      organization,
      person: who.caller,
      teams: input,
      capability: "connectors:read",
      ownerOnlyFallback: false,
    });
    if (!canRead) return Result.fail("Only a member of this organization may read connector OAuth client status.");
    return Result.succeed(who.caller.account);
  };

  const redirectUriOrRefused = (): Result.Result<string, string> => {
    return resolveOrganizationOAuthCallbackUrl({
      ...ORGANIZATION_OAUTH_CALLBACK_URL_DEFAULTS,
      maybeOrganizationHttpUrl,
    });
  };

  return {
    /**
     * Owner-only action saving an organization-owned OAuth client directly on the target connector component.
     * Never writes `clientSecret` to any organization table and returns only secret-free confirmation metadata.
     */
    configureOAuthClient: action({
      args: configureOAuthClientArgsFields,
      returns: configureOAuthClientResultValidator,
      handler: async (ctx, args): Promise<ConfigureOAuthClientResult> => {
        const maybeClientSecret = Option.fromUndefinedOr(args.clientSecret);
        const manager = await authorizeManager(ctx, args.sessionToken);
        if (Result.isFailure(manager)) return refused(manager.failure);

        const target = findTargetConnector(installed, args.connector);
        if (Result.isFailure(target)) return refused(target.failure);
        const connector = target.success;

        if (!isValidOAuthMethod(args.method)) {
          return refused("OAuth method must be a valid lowercase slug.");
        }
        if (!isCleanNonEmptyTrimmed(args.clientId)) {
          return refused("OAuth client ID must be a non-empty trimmed string.");
        }
        if (args.clientId.length > MAX_OAUTH_CLIENT_ID_LENGTH) {
          return refused(`OAuth client ID must be at most ${MAX_OAUTH_CLIENT_ID_LENGTH} characters.`);
        }
        if (Option.isSome(maybeClientSecret)) {
          const secret = maybeClientSecret.value;
          if (!isCleanNonEmptyTrimmed(secret)) {
            return refused("OAuth client secret must be a non-empty trimmed string.");
          }
          if (secret.length > MAX_OAUTH_CLIENT_SECRET_LENGTH) {
            return refused(`OAuth client secret must be at most ${MAX_OAUTH_CLIENT_SECRET_LENGTH} characters.`);
          }
        }

        const resolvedRedirect = redirectUriOrRefused();
        if (Result.isFailure(resolvedRedirect)) return refused(resolvedRedirect.failure);
        const redirectUri = resolvedRedirect.success;

        const outcome = await invokeConnectorOAuthFunction(ctx, components, {
          mount: connector.mount,
          name: "configureOAuthClient",
          primaryKind: "action",
          fallbackKind: "mutation",
          args: {
            organization,
            system: connector.identity.system,
            method: args.method,
            clientId: args.clientId,
            ...Record.getSomes({ clientSecret: maybeClientSecret }),
          },
        });
        if (outcome.status === "unsupported") {
          return refused(`Connector ${connector.identity.system} does not support organization-owned OAuth clients.`);
        }
        if (outcome.status === "failed") {
          return refused(`Configuring the OAuth client on ${connector.identity.system} failed.`);
        }

        const maybeDecoded = Schema.decodeUnknownOption(ConnectorConfigureAnswerSchema)(outcome.value);
        if (Option.isNone(maybeDecoded)) {
          return refused(`Connector ${connector.identity.system} returned an unreadable OAuth client response.`);
        }
        const decoded = maybeDecoded.value;
        if ("status" in decoded) {
          return refused(
            sanitizeOAuthClientReason(decoded.reason, maybeClientSecret, `Connector ${connector.identity.system} refused the OAuth client configuration.`),
          );
        }
        if (decoded.clientId !== args.clientId || !Number.isFinite(decoded.updatedAt)) {
          return refused(`Connector ${connector.identity.system} returned an inconsistent OAuth client response.`);
        }
        return {
          status: "configured",
          mount: connector.mount,
          system: connector.identity.system,
          method: args.method,
          redirectUri,
          clientId: decoded.clientId,
          hasClientSecret: decoded.hasClientSecret,
          updatedAt: decoded.updatedAt,
        };
      },
    }),

    /**
     * Member/owner read-only action inspecting whether an organization-owned OAuth client is configured on the target
     * connector mount, along with the authoritative callback `redirectUri`. Strictly secret-free.
     */
    oauthClientStatus: action({
      args: oauthClientStatusArgsFields,
      returns: oauthClientStatusResultValidator,
      handler: async (ctx, args): Promise<OAuthClientStatusResult> => {
        const reader = await authorizeReader(ctx, args.sessionToken);
        if (Result.isFailure(reader)) return refused(reader.failure);

        const target = findTargetConnector(installed, args.connector);
        if (Result.isFailure(target)) return refused(target.failure);
        const connector = target.success;

        if (!isValidOAuthMethod(args.method)) {
          return refused("OAuth method must be a valid lowercase slug.");
        }

        const resolvedRedirect = redirectUriOrRefused();
        if (Result.isFailure(resolvedRedirect)) return refused(resolvedRedirect.failure);
        const redirectUri = resolvedRedirect.success;

        const outcome = await invokeConnectorOAuthFunction(ctx, components, {
          mount: connector.mount,
          name: "oauthClientStatus",
          primaryKind: "query",
          fallbackKind: "action",
          args: {
            organization,
            system: connector.identity.system,
            method: args.method,
          },
        });
        if (outcome.status === "unsupported") {
          return refused(`Connector ${connector.identity.system} does not support organization-owned OAuth clients.`);
        }
        if (outcome.status === "failed") {
          return refused(`Reading OAuth client status from ${connector.identity.system} failed.`);
        }

        const maybeDecoded = Schema.decodeUnknownOption(ConnectorStatusAnswerSchema)(outcome.value);
        if (Option.isNone(maybeDecoded)) {
          return refused(`Connector ${connector.identity.system} returned an unreadable OAuth client status.`);
        }
        const decoded = maybeDecoded.value;
        if ("status" in decoded) {
          return refused(
            sanitizeOAuthClientReason(decoded.reason, Option.none(), `Connector ${connector.identity.system} refused the OAuth client status check.`),
          );
        }
        if (!decoded.configured) {
          return {
            status: "unconfigured",
            mount: connector.mount,
            system: connector.identity.system,
            method: args.method,
            redirectUri,
          };
        }
        if (!isCleanNonEmptyTrimmed(decoded.clientId) || !Number.isFinite(decoded.updatedAt)) {
          return refused(`Connector ${connector.identity.system} returned an invalid OAuth client status.`);
        }
        return {
          status: "configured",
          mount: connector.mount,
          system: connector.identity.system,
          method: args.method,
          redirectUri,
          clientId: decoded.clientId,
          hasClientSecret: decoded.hasClientSecret,
          updatedAt: decoded.updatedAt,
        };
      },
    }),

    /**
     * Owner-only action removing an organization-owned OAuth client from the target connector component.
     */
    removeOAuthClient: action({
      args: removeOAuthClientArgsFields,
      returns: removeOAuthClientResultValidator,
      handler: async (ctx, args): Promise<RemoveOAuthClientResult> => {
        const manager = await authorizeManager(ctx, args.sessionToken);
        if (Result.isFailure(manager)) return refused(manager.failure);

        const target = findTargetConnector(installed, args.connector);
        if (Result.isFailure(target)) return refused(target.failure);
        const connector = target.success;

        if (!isValidOAuthMethod(args.method)) {
          return refused("OAuth method must be a valid lowercase slug.");
        }

        const outcome = await invokeConnectorOAuthFunction(ctx, components, {
          mount: connector.mount,
          name: "removeOAuthClient",
          primaryKind: "action",
          fallbackKind: "mutation",
          args: {
            organization,
            system: connector.identity.system,
            method: args.method,
          },
        });
        if (outcome.status === "unsupported") {
          return refused(`Connector ${connector.identity.system} does not support organization-owned OAuth clients.`);
        }
        if (outcome.status === "failed") {
          return refused(`Removing the OAuth client from ${connector.identity.system} failed.`);
        }

        if (Option.isNone(Option.fromNullishOr(outcome.value))) {
          return {
            status: "removed",
            mount: connector.mount,
            system: connector.identity.system,
            method: args.method,
            removed: true,
          };
        }
        const maybeDecoded = Schema.decodeUnknownOption(ConnectorRemoveAnswerSchema)(outcome.value);
        if (Option.isNone(maybeDecoded)) {
          return refused(`Connector ${connector.identity.system} returned an unreadable OAuth client removal response.`);
        }
        const decoded = maybeDecoded.value;
        if ("status" in decoded) {
          return refused(
            sanitizeOAuthClientReason(decoded.reason, Option.none(), `Connector ${connector.identity.system} refused to remove the OAuth client.`),
          );
        }
        return {
          status: "removed",
          mount: connector.mount,
          system: connector.identity.system,
          method: args.method,
          removed: decoded.removed,
        };
      },
    }),
  };
};
