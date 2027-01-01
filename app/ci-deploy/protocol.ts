import { v } from "convex/values";
import { Option, Result, Schema } from "effect";
import { BoundResource, DeploySetupResource, SetupBindingSchema } from "../../src/shared/deploy-setup";
import {
  CI_DEPLOY_FINALIZE_PATH,
  CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
  CI_DEPLOY_PUSH_PATH,
  CI_DEPLOY_UPLOAD_URL_PATH,
  GITHUB_OWNER_ID_VARIABLE,
  ORGANIZATION_DEPLOY_KEY_VARIABLE,
} from "../../src/shared/organization-ci";
import { SOURCE_REPOSITORY_ID_VARIABLE } from "../../src/shared/source-repository";

export { CI_DEPLOY_FINALIZE_PATH, CI_DEPLOY_KEY_NOT_CONFIGURED_REASON, CI_DEPLOY_PUSH_PATH, CI_DEPLOY_UPLOAD_URL_PATH, ORGANIZATION_DEPLOY_KEY_VARIABLE };

/** The key every connector seals its connections under: generated once on first deploy and never overwritten. */
export const CONNECTION_KEY_VARIABLE = "CONNECTION_KEY";

/**
 * Deployment environment variables that server-side deploy finalize is forbidden from modifying.
 * Changing any of these from inside a deploy run would widen or hijack the deploy trust boundary.
 */
export const PROTECTED_DEPLOY_ENV_VARS: ReadonlySet<string> = new Set([
  ORGANIZATION_DEPLOY_KEY_VARIABLE,
  SOURCE_REPOSITORY_ID_VARIABLE,
  GITHUB_OWNER_ID_VARIABLE,
]);

const CONVEX_KEY_PATTERN = /\b(?:prod|dev|preview):[A-Za-z0-9_-]+\|[A-Za-z0-9+/=_-]+/g;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Redacts the deployment key, its `|`-separated segments of length >= 8, and any Convex deploy key pattern
 * (`prod:` / `dev:` / `preview:`) from an error or warning message before returning or throwing it.
 */
export const sanitizeDeployError = (message: string, maybeDeployKey: Option.Option<string>): string => {
  let sanitized = message;
  if (Option.isSome(maybeDeployKey)) {
    const rawKey = maybeDeployKey.value;
    if (rawKey.length > 0) {
      sanitized = sanitized.replaceAll(rawKey, "[REDACTED]");
    }
    const trimmedKey = rawKey.trim();
    if (trimmedKey.length > 0) {
      sanitized = sanitized.replaceAll(trimmedKey, "[REDACTED]");
      for (const segment of trimmedKey.split("|")) {
        if (segment.length >= 8) {
          sanitized = sanitized.replaceAll(segment, "[REDACTED]");
        }
      }
    }
  }
  return sanitized.replace(CONVEX_KEY_PATTERN, "[REDACTED]");
};

const decodeString = Schema.decodeUnknownOption(Schema.String);

/** Returns whether `ORGANIZATION_DEPLOY_KEY` is set to a non-blank string in the deployment environment. */
export const hasConfiguredOrganizationDeployKey = (env: Readonly<Record<string, unknown>> = process.env): boolean => {
  const maybeKey = Option.map(decodeString(env[ORGANIZATION_DEPLOY_KEY_VARIABLE]), (value) => value.trim());
  return Option.isSome(maybeKey) && maybeKey.value.length > 0;
};

/**
 * Resolves and validates `CONVEX_CLOUD_URL` from the deployment environment for loopback Admin API calls:
 * requires a bare `https:` origin or loopback `http:` origin (`127.0.0.1`, `localhost`, `[::1]`), strips any
 * trailing slash, and refuses userinfo, paths, query strings, and fragments.
 */
export const resolveLoopbackCloudOrigin = (env: Readonly<Record<string, unknown>>): Result.Result<string, string> => {
  const maybeRaw = Option.map(decodeString(env["CONVEX_CLOUD_URL"]), (value) => value.trim());
  if (Option.isNone(maybeRaw) || maybeRaw.value.length === 0) {
    return Result.fail("CONVEX_CLOUD_URL is not configured on this server.");
  }
  let parsed: URL;
  try {
    parsed = new URL(maybeRaw.value);
  } catch {
    return Result.fail("CONVEX_CLOUD_URL is not a valid origin URL.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return Result.fail("CONVEX_CLOUD_URL must not contain credentials.");
  }
  if (parsed.search !== "" || parsed.hash !== "" || parsed.pathname !== "/") {
    return Result.fail("CONVEX_CLOUD_URL must be a bare origin without a path, query, or fragment.");
  }
  const allowedProtocol = parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname));
  if (!allowedProtocol) {
    return Result.fail("CONVEX_CLOUD_URL must use https: or a loopback http: origin.");
  }
  return Result.succeed(parsed.origin);
};

/** Request arguments for `POST /ci/deploy/push` and `ciDeployNode:push`. */
export const CiDeployPushArgsSchema = Schema.Struct({
  storageId: Schema.NonEmptyString,
  dryRun: Schema.Boolean,
  message: Schema.OptionFromOptionalKey(Schema.String),
});
export type CiDeployPushArgs = typeof CiDeployPushArgsSchema.Type;

/** Successful response returned by `executeDeploy2Push` and `ciDeployNode:push`. */
export const CiDeployPushSuccessSchema = Schema.Struct({
  status: Schema.Literal("pushed"),
  dryRun: Schema.Boolean,
  changedComponents: Schema.Number,
  addedModules: Schema.Number,
  removedModules: Schema.Number,
});
export type CiDeployPushSuccess = typeof CiDeployPushSuccessSchema.Type;

/** Structured refusal returned by `/ci/deploy/*` when `ORGANIZATION_DEPLOY_KEY` is not configured on this server. */
export const CiDeployKeyNotConfiguredRefusalSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.Literal(CI_DEPLOY_KEY_NOT_CONFIGURED_REASON),
});
export type CiDeployKeyNotConfiguredRefusal = typeof CiDeployKeyNotConfiguredRefusalSchema.Type;

/** Response returned by `ciDeployNode:push` and `POST /ci/deploy/push`. */
export const CiDeployPushResultSchema = Schema.Union([CiDeployPushSuccessSchema, CiDeployKeyNotConfiguredRefusalSchema]);
export type CiDeployPushResult = typeof CiDeployPushResultSchema.Type;

export const ciDeployPushResultValidator = v.union(
  v.object({
    status: v.literal("pushed"),
    dryRun: v.boolean(),
    changedComponents: v.number(),
    addedModules: v.number(),
    removedModules: v.number(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.literal(CI_DEPLOY_KEY_NOT_CONFIGURED_REASON),
  }),
);

/** One pipeline-variable connector sign-in passed to `ciDeploy:finalize`. */
export const CiDeployConnectEntrySchema = Schema.Struct({
  mount: Schema.NonEmptyString,
  reach: Schema.Array(Schema.String),
  value: Schema.String,
});
export type CiDeployConnectEntry = typeof CiDeployConnectEntrySchema.Type;

/** Pending git-host connector handoff payload passed to `ciDeploy:finalize`. */
export const CiDeployPendingGitHostHandoffSchema = Schema.Struct({
  mount: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  system: Schema.NonEmptyString,
  account: Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
  }),
  blob: Schema.OptionFromOptionalKey(Schema.String),
  sealed: Schema.OptionFromOptionalKey(Schema.String),
  keyVersion: Schema.OptionFromOptionalKey(Schema.Number),
  fromSystem: Schema.OptionFromOptionalKey(Schema.String),
  expiresAt: Schema.OptionFromOptionalNullOr(Schema.Number),
  refreshable: Schema.Boolean,
  reach: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  owner: Schema.OptionFromOptionalKey(Schema.String),
  resources: Schema.OptionFromOptionalKey(
    Schema.Array(
      Schema.Struct({
        provider: Schema.NonEmptyString,
        resourceType: Schema.NonEmptyString,
      }),
    ),
  ),
});
export type CiDeployPendingGitHostHandoff = typeof CiDeployPendingGitHostHandoffSchema.Type;

const finalizeOptionalFields = {
  sessionSyncSecret: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  connect: Schema.OptionFromOptionalKey(Schema.Array(CiDeployConnectEntrySchema)),
  pendingGitHostHandoff: Schema.OptionFromOptionalKey(CiDeployPendingGitHostHandoffSchema),
  creatorAccountId: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  setupResources: Schema.OptionFromOptionalKey(Schema.Array(DeploySetupResource)),
  bindings: Schema.OptionFromOptionalKey(Schema.Array(BoundResource)),
  setupBindings: Schema.OptionFromOptionalKey(Schema.Array(SetupBindingSchema)),
};

/** HTTP body arguments accepted by `POST /ci/deploy/finalize` (excludes `verifiedRepository`, which comes from OIDC). */
export const CiDeployFinalizeHttpArgsSchema = Schema.Struct(finalizeOptionalFields);
export type CiDeployFinalizeHttpArgs = typeof CiDeployFinalizeHttpArgsSchema.Type;

/** Internal action arguments accepted by `ciDeploy:finalize`. */
export const CiDeployFinalizeArgsSchema = Schema.Struct({
  ...finalizeOptionalFields,
  verifiedRepository: Schema.NonEmptyString,
});
export type CiDeployFinalizeArgs = typeof CiDeployFinalizeArgsSchema.Type;

/** Response returned by `ciDeploy:finalize` and `POST /ci/deploy/finalize`. */
export const CiDeployFinalizeResultSchema = Schema.Struct({
  status: Schema.Literal("finalized"),
  warnings: Schema.Array(Schema.String),
  readback: Schema.Struct({
    connectors: Schema.Number,
    workflows: Schema.Number,
    computeLauncher: Schema.Boolean,
  }),
});
export type CiDeployFinalizeResult = typeof CiDeployFinalizeResultSchema.Type;

export const ciDeployFinalizeArgsFields = {
  sessionSyncSecret: v.optional(v.string()),
  connect: v.optional(
    v.array(
      v.object({
        mount: v.string(),
        reach: v.array(v.string()),
        value: v.string(),
      }),
    ),
  ),
  pendingGitHostHandoff: v.optional(
    v.object({
      mount: v.optional(v.string()),
      system: v.string(),
      account: v.object({ id: v.string(), name: v.string() }),
      blob: v.optional(v.string()),
      sealed: v.optional(v.string()),
      keyVersion: v.optional(v.number()),
      fromSystem: v.optional(v.string()),
      expiresAt: v.optional(v.union(v.number(), v.null())),
      refreshable: v.boolean(),
      reach: v.optional(v.array(v.string())),
      owner: v.optional(v.string()),
      resources: v.optional(v.array(v.object({ provider: v.string(), resourceType: v.string() }))),
    }),
  ),
  creatorAccountId: v.optional(v.string()),
  setupResources: v.optional(
    v.array(
      v.object({
        name: v.string(),
        provider: v.string(),
        resourceType: v.string(),
        id: v.string(),
        connector: v.optional(v.string()),
        dependsOn: v.array(v.string()),
        setup: v.object({
          resources: v.record(
            v.string(),
            v.object({
              provider: v.string(),
              resourceType: v.string(),
              id: v.string(),
              connector: v.optional(v.string()),
              parts: v.optional(v.record(v.string(), v.string())),
            }),
          ),
          args: v.record(v.string(), v.any()),
        }),
      }),
    ),
  ),
  bindings: v.optional(
    v.array(
      v.object({
        workflow: v.string(),
        resource: v.string(),
        immutableId: v.optional(v.string()),
        provider: v.optional(v.string()),
        type: v.optional(v.string()),
        connection: v.string(),
        instance: v.string(),
      }),
    ),
  ),
  setupBindings: v.optional(
    v.array(
      v.object({
        workflow: v.string(),
        resource: v.string(),
        name: v.string(),
      }),
    ),
  ),
  verifiedRepository: v.string(),
};

export const ciDeployFinalizeResultValidator = v.object({
  status: v.literal("finalized"),
  warnings: v.array(v.string()),
  readback: v.object({
    connectors: v.number(),
    workflows: v.number(),
    computeLauncher: v.boolean(),
  }),
});

/** Convex `/api/deploy2/wait_for_schema` status union tagged on `type`. */
export const WaitForSchemaStatusSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("inProgress") }),
  Schema.Struct({ type: Schema.Literal("complete") }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    error: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("raceDetected") }),
]);
export type WaitForSchemaStatus = typeof WaitForSchemaStatusSchema.Type;

const ModuleDiffSchema = Schema.Struct({
  added: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
  removed: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
});

const ComponentDiffSchema = Schema.Struct({
  added: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
  removed: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
  moduleDiff: Schema.OptionFromOptionalKey(ModuleDiffSchema),
});

/** Convex `/api/deploy2/finish_push` response diff schema. */
export const FinishPushDiffSchema = Schema.Struct({
  added: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
  removed: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
  componentDiffs: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, ComponentDiffSchema)),
  diff: Schema.OptionFromOptionalKey(
    Schema.Struct({
      added: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
      removed: Schema.OptionFromOptionalKey(Schema.Array(Schema.Unknown)),
      componentDiffs: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, ComponentDiffSchema)),
    }),
  ),
});
export type FinishPushDiff = typeof FinishPushDiffSchema.Type;
