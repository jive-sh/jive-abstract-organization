import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Data, Effect, Option, pipe, Predicate, Record, Redacted, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { resolveConvexDirectory } from "../build/build-organization";
import { BoundResource, DeploySetupResource, SetupBindingSchema } from "../shared/deploy-setup";
import {
  CI_DEPLOY_FINALIZE_PATH,
  CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
  CI_DEPLOY_PUSH_PATH,
  CI_DEPLOY_UPLOAD_URL_PATH,
  namedHttpBase,
  organizationAudience,
  organizationHttpBase,
} from "../shared/organization-ci";
import { runCommand } from "./command";
import type { DeploySetup } from "./convex-deployer";
import type { IGitHubActionsIdTokens } from "./github-actions-id-token";
import { NO_PENDING_HANDOFF, type ClaimedConnectorHandoff, type ClaimedSessionSyncSetup, type IPendingConnectorHandoff } from "./pending-handoff";

/** RFC 2606 reserved URL passed to `convex deploy --write-push-request` so the CLI never touches any live deployment. */
export const OFFLINE_PUSH_PLACEHOLDER_URL = "https://offline.invalid";

/** Non-secret placeholder passed to `convex deploy --admin-key` for offline bundling; overwritten on the org server. */
export const OFFLINE_PUSH_PLACEHOLDER_ADMIN_KEY = "offline-bundle-placeholder";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const CONVEX_KEY_PATTERN = /\b(?:prod|dev|preview):[A-Za-z0-9_-]+\|[A-Za-z0-9+/=_-]+/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const MAX_ERROR_BODY_CHARS = 512;

export class OrgServerDeployFailed extends Data.TaggedError("OrgServerDeployFailed")<{ readonly url: string; readonly cause: unknown }> {
  override get message() {
    return `deploying to ${this.url} failed: ${String(this.cause)}`;
  }
}

/**
 * Why a target organization server cannot yet accept a keyless deploy:
 * - `"endpoint-not-found"`: `POST /ci/deploy/upload-url` returned HTTP 404 (server runs `< 0.116.0` or has not been bootstrapped yet).
 * - `"deploy-key-not-configured"`: OIDC-gated `POST /ci/deploy/upload-url`, `POST /ci/deploy/push`, or `POST /ci/deploy/finalize`
 *   succeeded past the gate and returned the structured refusal `{ status: "refused", reason: "deploy-key-not-configured" }` because
 *   `ORGANIZATION_DEPLOY_KEY` is not yet set on the deployment.
 */
export type OrgServerDeployUnavailableReason = "endpoint-not-found" | typeof CI_DEPLOY_KEY_NOT_CONFIGURED_REASON;

export class OrgServerDeployUnavailable extends Data.TaggedError("OrgServerDeployUnavailable")<{
  readonly url: string;
  readonly reason: OrgServerDeployUnavailableReason;
  readonly detail: string;
}> {
  override get message() {
    return `keyless deploy on ${this.url} is not yet available (${this.reason}): ${this.detail}`;
  }
}

/** Response returned by `POST /ci/deploy/push`. */
export interface OrgServerPushSummary {
  readonly status: "pushed";
  readonly dryRun: boolean;
  readonly changedComponents: number;
  readonly addedModules: number;
  readonly removedModules: number;
}

/** Response returned by `POST /ci/deploy/finalize`. */
export interface OrgServerFinalizeSummary {
  readonly status: "finalized";
  readonly warnings: ReadonlyArray<string>;
  readonly readback: {
    readonly connectors: number;
    readonly workflows: number;
    readonly computeLauncher: boolean;
  };
}

/** Completed keyless deploy summary returned by `OrgServerDeployer.deploy`. */
export interface OrgServerDeployResult {
  readonly url: string;
  readonly httpOrigin: string;
  readonly push: OrgServerPushSummary;
  readonly maybeFinalize: Option.Option<OrgServerFinalizeSummary>;
}

/** Request input for `OrgServerDeployer.deploy`. */
export interface OrgServerDeployRequest {
  /** The organization's recorded Convex server URL (e.g. `https://acme.convex.cloud`). */
  readonly url: string;
  /** The organization's post-push setup declaration (connectors, resources, bindings). */
  readonly setup: DeploySetup;
  /** When true, runs push schema validation without committing or invoking `/ci/deploy/finalize`. */
  readonly dryRun: boolean;
  /** Optional audit-log deploy message forwarded to `/ci/deploy/push`. */
  readonly maybeMessage: Option.Option<string>;
}

export const ORG_SERVER_DEPLOY_REQUEST_DEFAULTS: Pick<OrgServerDeployRequest, "dryRun" | "maybeMessage"> = {
  dryRun: false,
  maybeMessage: Option.none(),
};

/** Keyless deployer that bundles offline and deploys directly via the organization server's OIDC-gated `/ci/deploy/*` routes. */
export interface IOrgServerDeployer {
  deploy(request: OrgServerDeployRequest): Effect.fn.Return<OrgServerDeployResult, OrgServerDeployFailed | OrgServerDeployUnavailable>;
}

export class OrgServerDeployerService extends Context.Service<OrgServerDeployerService, IOrgServerDeployer>()("OrgServerDeployer") {}

/** Constructor options for `OrgServerDeployer`. */
export interface OrgServerDeployerOptions {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly convex: string;
  readonly cwd: string;
  readonly base: { readonly PATH: string; readonly HOME: string };
  readonly idTokens: IGitHubActionsIdTokens;
  readonly pendingHandoff: IPendingConnectorHandoff;
  readonly fetchFn: typeof fetch;
  /** Explicit HTTP Actions origin override (used by self-hosted servers and local-backend tests). */
  readonly maybeHttpOrigin: Option.Option<string>;
}

export const ORG_SERVER_DEPLOYER_DEFAULTS: Pick<OrgServerDeployerOptions, "pendingHandoff" | "fetchFn" | "maybeHttpOrigin"> = {
  pendingHandoff: NO_PENDING_HANDOFF,
  fetchFn: fetch,
  maybeHttpOrigin: Option.none(),
};

const RefusedResponseSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
const UploadUrlResponseSchema = Schema.Struct({
  status: Schema.Literal("ready"),
  uploadUrl: Schema.NonEmptyString,
});
const StorageUploadResponseSchema = Schema.Struct({
  storageId: Schema.NonEmptyString,
});
const PushResponseSchema = Schema.Struct({
  status: Schema.Literal("pushed"),
  dryRun: Schema.Boolean,
  changedComponents: Schema.Number,
  addedModules: Schema.Number,
  removedModules: Schema.Number,
});
const FinalizeResponseSchema = Schema.Struct({
  status: Schema.Literal("finalized"),
  warnings: Schema.Array(Schema.String),
  readback: Schema.Struct({
    connectors: Schema.Number,
    workflows: Schema.Number,
    computeLauncher: Schema.Boolean,
  }),
});

const decodeRefused = Schema.decodeUnknownOption(RefusedResponseSchema);
const decodeUploadUrl = Schema.decodeUnknownOption(UploadUrlResponseSchema);
const decodeStorageUpload = Schema.decodeUnknownOption(StorageUploadResponseSchema);
const decodePushResponse = Schema.decodeUnknownOption(PushResponseSchema);
const decodeFinalizeResponse = Schema.decodeUnknownOption(FinalizeResponseSchema);

const encodeSetupResources = Schema.encodeSync(Schema.Array(DeploySetupResource));
const encodeBindings = Schema.encodeSync(Schema.Array(BoundResource));
const encodeSetupBindings = Schema.encodeSync(Schema.Array(SetupBindingSchema));

/**
 * Redacts the OIDC bearer token, its dot-delimited JWT segments, every secret supplied during the deploy (connector
 * credentials, session-sync secret, pending git-host handoff material), and any JWT or Convex deploy key patterns from
 * an error or warning string before returning or logging it.
 */
export const sanitizeOrgDeployError = (message: string, secrets: ReadonlyArray<string>): string => {
  let sanitized = message.replace(JWT_PATTERN, "[REDACTED]").replace(CONVEX_KEY_PATTERN, "[REDACTED]");
  for (const raw of secrets) {
    if (raw.length > 0) {
      sanitized = sanitized.replaceAll(raw, "[REDACTED]");
    }
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      sanitized = sanitized.replaceAll(trimmed, "[REDACTED]");
      for (const segment of trimmed.split("|")) {
        if (segment.length >= 8) {
          sanitized = sanitized.replaceAll(segment, "[REDACTED]");
        }
      }
      for (const segment of trimmed.split(".")) {
        if (segment.length >= 12) {
          sanitized = sanitized.replaceAll(segment, "[REDACTED]");
        }
      }
    }
  }
  return sanitized.replace(JWT_PATTERN, "[REDACTED]").replace(CONVEX_KEY_PATTERN, "[REDACTED]");
};

const parseJsonOption = (raw: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(raw));
  } catch {
    return Option.none();
  }
};

const parseUrlResult = (raw: string): Result.Result<URL, string> => {
  try {
    return Result.succeed(new URL(raw));
  } catch {
    return Result.fail("Invalid URL");
  }
};

const validateStorageUploadUrl = (rawUploadUrl: string): Result.Result<string, string> => {
  const parsedResult = parseUrlResult(rawUploadUrl);
  if (Result.isFailure(parsedResult)) {
    return Result.fail("Organization server returned an invalid storage upload URL.");
  }
  const parsed = parsedResult.success;
  if (parsed.username !== "" || parsed.password !== "") {
    return Result.fail("Storage upload URL must not contain credentials.");
  }
  const allowedProtocol = parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname));
  if (!allowedProtocol) {
    return Result.fail("Storage upload URL must use https: or a loopback http: origin.");
  }
  return Result.succeed(parsed.href);
};

const resolveHttpOrigin = (url: string, maybeHttpOrigin: Option.Option<string>): Result.Result<string, string> => {
  const maybeNamed = Option.orElse(maybeHttpOrigin, () =>
    Option.filter(
      Option.map(Option.fromUndefinedOr(process.env["JIVE_ORGANIZATION_HTTP_URL"]), (value) => value.trim()),
      (value) => value.length > 0,
    ),
  );
  try {
    return Result.succeed(
      Option.match(maybeNamed, {
        onNone: () => organizationHttpBase(url),
        onSome: namedHttpBase,
      }),
    );
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
};

const resolveOfflineBundleFile = (prefixPath: string): Option.Option<string> => {
  const jsonPath = `${prefixPath}.json`;
  if (existsSync(jsonPath)) return Option.some(jsonPath);
  if (existsSync(prefixPath)) return Option.some(prefixPath);
  return Option.none();
};

/**
 * Compiles the organization's Convex app completely offline via `convex deploy --write-push-request <tmp>
 * --push-all-modules --typecheck disable --codegen disable` using reserved placeholder URL/adminKey flags so the CLI
 * never touches the network or receives a real deploy key. Always cleans up its temporary directory.
 */
export const bundleOfflinePushRequest = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly convex: string;
  readonly cwd: string;
  readonly base: { readonly PATH: string; readonly HOME: string };
}): Effect.Effect<string, Error> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => mkdtempSync(join(tmpdir(), "jive-org-push-request-")),
      catch: (cause) => new Error(`Could not create temporary directory for offline push request: ${cause instanceof Error ? cause.message : String(cause)}`),
    }),
    (scratchDir) =>
      Effect.gen(function* () {
        const convexCwd = resolveConvexDirectory(input.cwd);
        const pushRequestPrefix = join(scratchDir, "push-request");
        // Clean environment: no CONVEX_DEPLOY_KEY, CONVEX_SELF_HOSTED_ADMIN_KEY, or stray CONVEX_* vars reach the CLI.
        const env: Readonly<Record<string, string>> = { ...input.base, CONVEX_DEPLOYMENT: "" };
        yield* runCommand({
          spawner: input.spawner,
          command: input.convex,
          args: [
            "deploy",
            "--yes",
            "--url",
            OFFLINE_PUSH_PLACEHOLDER_URL,
            "--admin-key",
            OFFLINE_PUSH_PLACEHOLDER_ADMIN_KEY,
            "--write-push-request",
            pushRequestPrefix,
            "--push-all-modules",
            "--typecheck",
            "disable",
            "--codegen",
            "disable",
          ],
          cwd: convexCwd,
          env,
          stdoutMayBeShown: false,
          maybeStdin: Option.none(),
        }).pipe(Effect.mapError((cause) => new Error(`Convex offline bundling failed: ${cause.message}`)));

        const maybeOutputFile = resolveOfflineBundleFile(pushRequestPrefix);
        if (Option.isNone(maybeOutputFile)) {
          return yield* Effect.fail(new Error("Convex offline bundling did not write a push request file."));
        }
        const rawJson = yield* Effect.try({
          try: () => readFileSync(maybeOutputFile.value, "utf8"),
          catch: (cause) => new Error(`Could not read offline push request bundle: ${cause instanceof Error ? cause.message : String(cause)}`),
        });
        const maybeParsed = parseJsonOption(rawJson);
        if (Option.isNone(maybeParsed) || !Predicate.isObject(maybeParsed.value) || globalThis.Array.isArray(maybeParsed.value)) {
          return yield* Effect.fail(new Error("Convex offline bundling produced an unreadable push request JSON payload."));
        }
        return rawJson;
      }),
    (scratchDir) =>
      Effect.sync(() => {
        rmSync(scratchDir, { recursive: true, force: true });
      }),
  );

const buildFinalizePayload = (input: {
  readonly setup: DeploySetup;
  readonly maybeSessionSyncSetup: Option.Option<ClaimedSessionSyncSetup>;
  readonly maybeGitHostHandoff: Option.Option<ClaimedConnectorHandoff>;
}): Readonly<Record<string, unknown>> => {
  const { setup, maybeSessionSyncSetup, maybeGitHostHandoff } = input;
  const maybeSessionSyncSecret = Option.filter(
    Option.map(maybeSessionSyncSetup, ({ sessionSyncSecret }) => Redacted.value(sessionSyncSecret)),
    (value) => value.length > 0,
  );
  const maybeCreatorAccountId = Option.filter(
    Option.map(
      Option.flatMap(maybeSessionSyncSetup, ({ maybeCreatorAccountId }) => maybeCreatorAccountId),
      (value) => value.trim(),
    ),
    (value) => value.length > 0,
  );
  const maybeConnect = Option.filter(
    Option.some(setup.connect.map(({ mount, reach, value }) => ({ mount, reach: [...reach], value: Redacted.value(value) }))),
    (entries) => entries.length > 0,
  );
  const maybePendingGitHostHandoff = Option.map(maybeGitHostHandoff, (claimed) => ({
    ...Record.getSomes({
      mount: claimed.maybeMount,
      blob: Option.map(claimed.maybeBlob, Redacted.value),
      sealed: Option.map(claimed.maybeSealed, ({ sealed }) => Redacted.value(sealed)),
      fromSystem: Option.map(claimed.maybeSealed, ({ fromSystem }) => fromSystem),
      owner: claimed.maybeOwner,
    }),
    ...Record.getSomes({
      keyVersion: Option.map(claimed.maybeSealed, ({ keyVersion }) => keyVersion),
      expiresAt: claimed.maybeExpiresAt,
    }),
    system: claimed.system,
    account: claimed.account,
    refreshable: claimed.refreshable,
    ...(claimed.reach.length > 0 ? { reach: [...claimed.reach] } : {}),
    ...(claimed.resources.length > 0 ? { resources: [...claimed.resources] } : {}),
  }));
  const maybeSetupResources = Option.filter(Option.some(setup.setupResources), (items) => items.length > 0);
  const maybeBindings = Option.filter(Option.some(setup.bindings), (items) => items.length > 0);
  const maybeSetupBindings = Option.filter(Option.some(setup.setupBindings), (items) => items.length > 0);

  return {
    ...Record.getSomes({ sessionSyncSecret: maybeSessionSyncSecret, creatorAccountId: maybeCreatorAccountId }),
    ...(Option.isSome(maybeConnect) ? { connect: maybeConnect.value } : {}),
    ...(Option.isSome(maybePendingGitHostHandoff) ? { pendingGitHostHandoff: maybePendingGitHostHandoff.value } : {}),
    ...(Option.isSome(maybeSetupResources) ? { setupResources: encodeSetupResources(maybeSetupResources.value) } : {}),
    ...(Option.isSome(maybeBindings) ? { bindings: encodeBindings(maybeBindings.value) } : {}),
    ...(Option.isSome(maybeSetupBindings) ? { setupBindings: encodeSetupBindings(maybeSetupBindings.value) } : {}),
  };
};

interface EndpointFailure {
  readonly message: string;
  readonly maybeStatus: Option.Option<number>;
  readonly maybeRefusedReason: Option.Option<string>;
}

const postOrganizationEndpoint = async (input: {
  readonly endpointUrl: string;
  readonly step: string;
  readonly idToken: Redacted.Redacted<string>;
  readonly body: Readonly<Record<string, unknown>>;
  readonly fetchFn: typeof fetch;
  readonly secrets: ReadonlyArray<string>;
}): Promise<Result.Result<unknown, EndpointFailure>> => {
  const { endpointUrl, step, idToken, body, fetchFn, secrets } = input;
  const responseResult = await fetchFn(endpointUrl, {
    method: "POST",
    redirect: "error",
    headers: {
      "Authorization": `Bearer ${Redacted.value(idToken)}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }).then(
    (response) => Result.succeed(response),
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      return Result.fail<EndpointFailure>({
        message: `${step} request failed: ${sanitizeOrgDeployError(detail, secrets)}`,
        maybeStatus: Option.none(),
        maybeRefusedReason: Option.none(),
      });
    },
  );
  if (Result.isFailure(responseResult)) return Result.fail(responseResult.failure);
  const response = responseResult.success;
  const rawText = await response.text().then(
    (text) => text,
    () => "",
  );
  const maybeJson = parseJsonOption(rawText);
  if (!response.ok) {
    const maybeRefused = Option.flatMap(maybeJson, decodeRefused);
    if (Option.isSome(maybeRefused)) {
      return Result.fail({
        message: `${step} refused (HTTP ${response.status}): ${sanitizeOrgDeployError(maybeRefused.value.reason, secrets)}`,
        maybeStatus: Option.some(response.status),
        maybeRefusedReason: Option.some(maybeRefused.value.reason),
      });
    }
    const trimmed = rawText.trim();
    const suffix = trimmed.length > 0 ? `: ${trimmed.slice(0, MAX_ERROR_BODY_CHARS)}` : "";
    return Result.fail({
      message: sanitizeOrgDeployError(`${step} failed with HTTP ${response.status}${suffix}`, secrets),
      maybeStatus: Option.some(response.status),
      maybeRefusedReason: Option.none(),
    });
  }
  if (Option.isNone(maybeJson)) {
    return Result.fail({
      message: `${step} returned invalid JSON.`,
      maybeStatus: Option.some(response.status),
      maybeRefusedReason: Option.none(),
    });
  }
  const maybeRefused = decodeRefused(maybeJson.value);
  if (Option.isSome(maybeRefused)) {
    return Result.fail({
      message: `${step} refused: ${sanitizeOrgDeployError(maybeRefused.value.reason, secrets)}`,
      maybeStatus: Option.some(response.status),
      maybeRefusedReason: Option.some(maybeRefused.value.reason),
    });
  }
  return Result.succeed(maybeJson.value);
};

const failForEndpointFailure = (input: {
  readonly url: string;
  readonly failure: EndpointFailure;
  readonly allowNotFound: boolean;
  readonly secrets: ReadonlyArray<string>;
}): Error | OrgServerDeployUnavailable => {
  const { url, failure, allowNotFound, secrets } = input;
  if (allowNotFound && Option.contains(failure.maybeStatus, 404)) {
    return new OrgServerDeployUnavailable({
      url,
      reason: "endpoint-not-found",
      detail: sanitizeOrgDeployError(failure.message, secrets),
    });
  }
  if (Option.contains(failure.maybeRefusedReason, CI_DEPLOY_KEY_NOT_CONFIGURED_REASON)) {
    return new OrgServerDeployUnavailable({
      url,
      reason: CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
      detail: sanitizeOrgDeployError(failure.message, secrets),
    });
  }
  return new Error(failure.message);
};

const uploadBundleToStorage = async (input: {
  readonly uploadUrl: string;
  readonly bundleJson: string;
  readonly fetchFn: typeof fetch;
  readonly secrets: ReadonlyArray<string>;
}): Promise<Result.Result<string, string>> => {
  const { uploadUrl, bundleJson, fetchFn, secrets } = input;
  const validated = validateStorageUploadUrl(uploadUrl);
  if (Result.isFailure(validated)) return validated;

  // Never send the OIDC bearer token to the pre-signed Convex storage upload URL.
  const responseResult = await fetchFn(validated.success, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
    },
    body: bundleJson,
  }).then(
    (response) => Result.succeed(response),
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      return Result.fail(`Uploading deploy bundle to storage failed: ${sanitizeOrgDeployError(detail, secrets)}`);
    },
  );
  if (Result.isFailure(responseResult)) return Result.fail(responseResult.failure);
  const response = responseResult.success;
  const rawText = await response.text().then(
    (text) => text,
    () => "",
  );
  if (!response.ok) {
    const trimmed = rawText.trim();
    const suffix = trimmed.length > 0 ? `: ${trimmed.slice(0, MAX_ERROR_BODY_CHARS)}` : "";
    return Result.fail(sanitizeOrgDeployError(`Uploading deploy bundle to storage failed with HTTP ${response.status}${suffix}`, secrets));
  }
  const maybeDecoded = Option.flatMap(parseJsonOption(rawText), decodeStorageUpload);
  if (Option.isNone(maybeDecoded)) {
    return Result.fail("Storage upload returned an unreadable response (missing storageId).");
  }
  return Result.succeed(maybeDecoded.value.storageId);
};

/**
 * Keyless organization deployer: probes OIDC-gated `POST /ci/deploy/upload-url` first so unmigrated servers fail fast
 * without bundling, then compiles the Convex push bundle offline without any deploy key, uploads it to the
 * organization's Convex file storage, triggers the server-side `"use node"` push (`POST /ci/deploy/push`), and runs
 * server-side post-push setup and readback (`POST /ci/deploy/finalize`).
 */
export class OrgServerDeployer implements IOrgServerDeployer {
  constructor(private readonly options: OrgServerDeployerOptions) {}

  *deploy(request: OrgServerDeployRequest): Effect.fn.Return<OrgServerDeployResult, OrgServerDeployFailed | OrgServerDeployUnavailable> {
    const { url, setup, dryRun, maybeMessage } = request;
    const { spawner, convex, cwd, base, idTokens, pendingHandoff, fetchFn, maybeHttpOrigin } = this.options;
    const secrets: Array<string> = setup.connect.map(({ value }) => Redacted.value(value));
    const failWith = (reason: unknown): OrgServerDeployFailed | OrgServerDeployUnavailable => {
      if (reason instanceof OrgServerDeployUnavailable) return reason;
      const raw = reason instanceof Error ? reason.message : String(reason);
      return new OrgServerDeployFailed({ url, cause: sanitizeOrgDeployError(raw, secrets) });
    };

    const run = Effect.gen(function* () {
      const originResult = resolveHttpOrigin(url, maybeHttpOrigin);
      if (Result.isFailure(originResult)) {
        return yield* Effect.fail(new Error(originResult.failure));
      }
      const httpOrigin = originResult.success;

      const idToken = yield* pipe(
        Effect.gen(() => idTokens.idToken(organizationAudience(setup.organization))),
        Effect.mapError((noToken) => new Error(noToken.message)),
      );
      secrets.push(Redacted.value(idToken));

      const uploadUrlOutcome = yield* Effect.promise(() =>
        postOrganizationEndpoint({
          endpointUrl: new URL(CI_DEPLOY_UPLOAD_URL_PATH, httpOrigin).href,
          step: `POST ${CI_DEPLOY_UPLOAD_URL_PATH}`,
          idToken,
          body: {},
          fetchFn,
          secrets,
        }),
      );
      if (Result.isFailure(uploadUrlOutcome)) {
        return yield* Effect.fail(failForEndpointFailure({ url, failure: uploadUrlOutcome.failure, allowNotFound: true, secrets }));
      }
      const maybeUploadUrl = decodeUploadUrl(uploadUrlOutcome.success);
      if (Option.isNone(maybeUploadUrl)) {
        return yield* Effect.fail(new Error(`POST ${CI_DEPLOY_UPLOAD_URL_PATH} returned an unreadable response.`));
      }
      const validatedUploadUrl = validateStorageUploadUrl(maybeUploadUrl.value.uploadUrl);
      if (Result.isFailure(validatedUploadUrl)) {
        return yield* Effect.fail(new Error(validatedUploadUrl.failure));
      }

      const bundleJson = yield* bundleOfflinePushRequest({ spawner, convex, cwd, base });

      const storageIdOutcome = yield* Effect.promise(() =>
        uploadBundleToStorage({
          uploadUrl: validatedUploadUrl.success,
          bundleJson,
          fetchFn,
          secrets,
        }),
      );
      if (Result.isFailure(storageIdOutcome)) {
        return yield* Effect.fail(new Error(storageIdOutcome.failure));
      }
      const storageId = storageIdOutcome.success;

      const maybeNonEmptyMessage = Option.filter(maybeMessage, (value) => value.length > 0);
      const pushBody: Readonly<Record<string, unknown>> = {
        storageId,
        dryRun,
        ...Record.getSomes({ message: maybeNonEmptyMessage }),
      };
      const pushOutcome = yield* Effect.promise(() =>
        postOrganizationEndpoint({
          endpointUrl: new URL(CI_DEPLOY_PUSH_PATH, httpOrigin).href,
          step: `POST ${CI_DEPLOY_PUSH_PATH}`,
          idToken,
          body: pushBody,
          fetchFn,
          secrets,
        }),
      );
      if (Result.isFailure(pushOutcome)) {
        return yield* Effect.fail(failForEndpointFailure({ url, failure: pushOutcome.failure, allowNotFound: false, secrets }));
      }
      const maybePush = decodePushResponse(pushOutcome.success);
      if (Option.isNone(maybePush)) {
        return yield* Effect.fail(new Error(`POST ${CI_DEPLOY_PUSH_PATH} returned an unreadable response.`));
      }
      const push: OrgServerPushSummary = maybePush.value;

      if (dryRun) {
        return {
          url,
          httpOrigin,
          push,
          maybeFinalize: Option.none<OrgServerFinalizeSummary>(),
        };
      }

      // Claim first-deploy handoffs from @jive-sh/server; Convex self-connection is sealed server-side from ORGANIZATION_DEPLOY_KEY.
      const maybeSessionSyncSetup = yield* Effect.gen(() => pendingHandoff.claimSessionSyncSetup({ organization: setup.organization }));
      if (Option.isSome(maybeSessionSyncSetup)) {
        secrets.push(Redacted.value(maybeSessionSyncSetup.value.sessionSyncSecret));
      }
      const maybeGitHostHandoff = yield* Effect.gen(() => pendingHandoff.claimGitHostHandoff({ organization: setup.organization }));
      if (Option.isSome(maybeGitHostHandoff)) {
        if (Option.isSome(maybeGitHostHandoff.value.maybeBlob)) {
          secrets.push(Redacted.value(maybeGitHostHandoff.value.maybeBlob.value));
        }
        if (Option.isSome(maybeGitHostHandoff.value.maybeSealed)) {
          secrets.push(Redacted.value(maybeGitHostHandoff.value.maybeSealed.value.sealed));
        }
      }

      const finalizeBody = buildFinalizePayload({ setup, maybeSessionSyncSetup, maybeGitHostHandoff });
      const finalizeOutcome = yield* Effect.promise(() =>
        postOrganizationEndpoint({
          endpointUrl: new URL(CI_DEPLOY_FINALIZE_PATH, httpOrigin).href,
          step: `POST ${CI_DEPLOY_FINALIZE_PATH}`,
          idToken,
          body: finalizeBody,
          fetchFn,
          secrets,
        }),
      );
      if (Result.isFailure(finalizeOutcome)) {
        return yield* Effect.fail(failForEndpointFailure({ url, failure: finalizeOutcome.failure, allowNotFound: false, secrets }));
      }
      const maybeFinalize = decodeFinalizeResponse(finalizeOutcome.success);
      if (Option.isNone(maybeFinalize)) {
        return yield* Effect.fail(new Error(`POST ${CI_DEPLOY_FINALIZE_PATH} returned an unreadable response.`));
      }
      const finalize: OrgServerFinalizeSummary = maybeFinalize.value;

      for (const warning of finalize.warnings) {
        yield* Effect.logWarning(sanitizeOrgDeployError(warning, secrets));
      }
      if (finalize.readback.connectors > 0 || finalize.readback.workflows > 0 || finalize.readback.computeLauncher) {
        const launcher = finalize.readback.computeLauncher ? " and compute launcher readiness" : "";
        yield* Effect.logInfo(
          `Post-deploy readback verified ${finalize.readback.connectors} connector mount(s), ${finalize.readback.workflows} workflow(s)${launcher}.`,
        );
      }

      yield* Effect.gen(() => pendingHandoff.markOrganizationDeployed({ organization: setup.organization }));

      return {
        url,
        httpOrigin,
        push,
        maybeFinalize: Option.some(finalize),
      };
    });

    return yield* pipe(run, Effect.mapError(failWith));
  }
}
