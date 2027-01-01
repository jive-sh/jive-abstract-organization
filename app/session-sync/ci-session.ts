import { Option, Predicate, Schema } from "effect";
import {
  DEFAULT_BRANCH_REF,
  JOB_TOKEN_MAX_AGE_MS,
  PIPELINE_WORKFLOW_FILE,
  SHARED_PIPELINE_WORKFLOW_REF,
  ciJobHolder,
  jobHolder,
  type PipelineCiJob,
  type PipelineJob,
} from "../ci-gate/claims";
import { ORG_SESSION_TOKEN_PREFIX, SESSION_SYNC_SECRET_VARIABLE, constantTimeEqual } from "./crypto";

/** Distinct token prefix for stateless CI sessions minted by `POST /ci/session` (disjoint from human and compute tokens). */
export const CI_SESSION_PREFIX = ORG_SESSION_TOKEN_PREFIX + "ci.";

/** Domain-separation label for HMAC-SHA256 signatures on CI session tokens. */
export const CI_SESSION_LABEL = "jive-ci-session-v1:";

const MAX_CI_SESSION_TOKEN_LENGTH = 4096;
const CLOCK_SKEW_MS = 60_000;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const NUMERIC_ID = /^[0-9]{1,20}$/;
const PULL_REQUEST_MERGE_REF = /^refs\/pull\/[1-9][0-9]*\/merge$/;
const BRANCH_REF = /^refs\/heads\/[^\s]+$/;

const encoder = new TextEncoder();

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const fromBase64Url = (encoded: string): Uint8Array<ArrayBuffer> => {
  const padded = encoded.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
};

const signCiPayload = async (secret: string, encodedPayload: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(CI_SESSION_LABEL + encodedPayload)));
  return toBase64Url(mac);
};

const readSigningSecret = (): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(process.env[SESSION_SYNC_SECRET_VARIABLE]), (value) => value.length > 0);

const CiSessionPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  org: Schema.NonEmptyString,
  kind: Schema.Literals(["job", "ci-job"]),
  repoId: Schema.String.check(Schema.isPattern(NUMERIC_ID)),
  repoOwner: Schema.NonEmptyString,
  repoName: Schema.NonEmptyString,
  ownerId: Schema.String.check(Schema.isPattern(NUMERIC_ID)),
  workflowRef: Schema.NonEmptyString,
  jobWorkflowRef: Schema.NonEmptyString,
  ref: Schema.NonEmptyString,
  eventName: Schema.Literals(["push", "workflow_dispatch", "pull_request"]),
  env: Schema.optionalKey(Schema.NonEmptyString),
  iat: Schema.Finite,
  exp: Schema.Finite,
});

export type CiSessionPayload = typeof CiSessionPayloadSchema.Type;

export type MintCiSessionInput =
  | {
      readonly organization: string;
      readonly kind: "job";
      readonly job: PipelineJob;
      readonly oidcExpSeconds: number;
      readonly oidcIatSeconds: number;
      readonly now: number;
      readonly maybeSecret: Option.Option<string>;
    }
  | {
      readonly organization: string;
      readonly kind: "ci-job";
      readonly job: PipelineCiJob;
      readonly oidcExpSeconds: number;
      readonly oidcIatSeconds: number;
      readonly now: number;
      readonly maybeSecret: Option.Option<string>;
    };

export type MintedCiSession =
  | {
      readonly status: "authenticated";
      readonly sessionToken: string;
      readonly expiresAt: number;
      readonly kind: "job" | "ci-job";
      readonly holder: string;
    }
  | {
      readonly status: "refused";
      readonly reason: string;
      readonly httpStatus: 403 | 503;
    };

export type VerifiedCiSession =
  | { readonly status: "allowed"; readonly kind: "job"; readonly holder: string; readonly job: PipelineJob; readonly expiresAt: number }
  | { readonly status: "allowed"; readonly kind: "ci-job"; readonly holder: string; readonly job: PipelineCiJob; readonly expiresAt: number }
  | { readonly status: "refused"; readonly reason: string };

/** Whether `token` has the stateless CI session prefix (`jive_org_ci.`). */
export const isCiSessionToken = (token: unknown): token is string => Predicate.isString(token) && token.startsWith(CI_SESSION_PREFIX);

/**
 * Mints a short-lived, stateless HMAC-SHA256 signed CI session token bound to this organization, GitHub owner ID,
 * immutable repository ID, workflow ref, shared pipeline ref, event/ref, and deploy vs narrow-CI scope.
 *
 * Expiry is strictly bounded by the minimum of `now + JOB_TOKEN_MAX_AGE_MS`, `oidcExp`, and `oidcIat + JOB_TOKEN_MAX_AGE_MS`.
 */
export const mintCiSessionToken = async (input: MintCiSessionInput): Promise<MintedCiSession> => {
  const maybeSecret = Option.orElse(input.maybeSecret, readSigningSecret);
  if (Option.isNone(maybeSecret)) {
    return { status: "refused", reason: "CI session signing is not configured for this organization.", httpStatus: 503 };
  }
  const { organization, now } = input;
  const oidcExpMs = Math.floor(input.oidcExpSeconds * 1000);
  const oidcIatDeadlineMs = Math.floor(input.oidcIatSeconds * 1000) + JOB_TOKEN_MAX_AGE_MS;
  const expiresAt = Math.min(now + JOB_TOKEN_MAX_AGE_MS, oidcExpMs, oidcIatDeadlineMs);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    return { status: "refused", reason: "The job's OIDC token has already expired.", httpStatus: 403 };
  }

  const payload: CiSessionPayload =
    input.kind === "job"
      ? {
          v: 1,
          org: organization,
          kind: "job",
          repoId: input.job.repository.id,
          repoOwner: input.job.repository.owner,
          repoName: input.job.repository.name,
          ownerId: input.job.repositoryOwnerId,
          workflowRef: input.job.workflowRef,
          jobWorkflowRef: input.job.jobWorkflowRef,
          ref: input.job.ref,
          eventName: input.job.eventName,
          env: input.job.environment,
          iat: now,
          exp: expiresAt,
        }
      : {
          v: 1,
          org: organization,
          kind: "ci-job",
          repoId: input.job.repository.id,
          repoOwner: input.job.repository.owner,
          repoName: input.job.repository.name,
          ownerId: input.job.repositoryOwnerId,
          workflowRef: input.job.workflowRef,
          jobWorkflowRef: input.job.jobWorkflowRef,
          ref: input.job.ref,
          eventName: input.job.eventName,
          ...(Option.isSome(input.job.maybeEnvironment) ? { env: input.job.maybeEnvironment.value } : {}),
          iat: now,
          exp: expiresAt,
        };

  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const mac = await signCiPayload(maybeSecret.value, encodedPayload);
  return {
    status: "authenticated",
    sessionToken: `${CI_SESSION_PREFIX}${encodedPayload}.${mac}`,
    expiresAt,
    kind: input.kind,
    holder: input.kind === "job" ? jobHolder(input.job) : ciJobHolder(input.job),
  };
};

const workflowFileMatches = (workflowRef: string): boolean =>
  Option.exists(Option.fromNullOr(/(?<=^[^/]+\/[^/]+\/\.github\/workflows\/)[^@/]+(?=@)/.exec(workflowRef)), (match) =>
    Option.contains(Option.fromUndefinedOr(match[0]), PIPELINE_WORKFLOW_FILE),
  );

/**
 * Verifies a stateless CI session token (`jive_org_ci.<payload>.<mac>`) purely in memory with zero DB reads or JWKS
 * fetches. Re-enforces HMAC signature, expiry, max lifetime, organization binding, current `ORGANIZATION_GITHUB_OWNER_ID`,
 * shared pipeline ref, `pipeline.yml`, and deploy vs narrow-CI invariants.
 */
export const verifyCiSessionToken = async (input: {
  readonly organization: string;
  readonly token: string;
  readonly maybeGithubOwnerId: Option.Option<string>;
  readonly now: number;
  readonly maybeSecret: Option.Option<string>;
}): Promise<VerifiedCiSession> => {
  const refused = (reason: string): VerifiedCiSession => ({ status: "refused", reason });
  const { organization, token, now } = input;
  if (!isCiSessionToken(token) || token.length > MAX_CI_SESSION_TOKEN_LENGTH || /\s/.test(token)) {
    return refused("That CI session token is not valid for this organization.");
  }
  const rest = token.slice(CI_SESSION_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot === rest.length - 1 || rest.includes(".", dot + 1)) {
    return refused("That CI session token is not valid for this organization.");
  }
  const encodedPayload = rest.slice(0, dot);
  const providedMac = rest.slice(dot + 1);
  if (!BASE64URL_SEGMENT.test(encodedPayload) || !BASE64URL_SEGMENT.test(providedMac)) {
    return refused("That CI session token is not valid for this organization.");
  }

  const maybeSecret = Option.orElse(input.maybeSecret, readSigningSecret);
  if (Option.isNone(maybeSecret)) {
    return refused("CI session verification is not configured for this organization.");
  }
  const expectedMac = await signCiPayload(maybeSecret.value, encodedPayload);
  if (!constantTimeEqual(expectedMac, providedMac)) {
    return refused("That CI session token is not valid for this organization.");
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(encodedPayload)));
  } catch {
    return refused("That CI session token is not valid for this organization.");
  }
  const maybePayload = Schema.decodeUnknownOption(CiSessionPayloadSchema)(parsedRaw);
  if (Option.isNone(maybePayload)) {
    return refused("That CI session token is not valid for this organization.");
  }
  const payload = maybePayload.value;

  if (payload.org !== organization) {
    return refused("That CI session token belongs to another organization.");
  }
  if (payload.exp <= now) {
    return refused("That CI session has expired; run `jive login --ci` to exchange a fresh token.");
  }
  if (payload.iat > now + CLOCK_SKEW_MS || payload.exp - payload.iat > JOB_TOKEN_MAX_AGE_MS) {
    return refused("That CI session token has an invalid validity window.");
  }
  const maybeExpectedOwner = Option.filter(input.maybeGithubOwnerId, (id) => NUMERIC_ID.test(id));
  if (Option.isNone(maybeExpectedOwner) || payload.ownerId !== maybeExpectedOwner.value) {
    return refused("That CI session does not match this organization's GitHub owner.");
  }
  if (payload.jobWorkflowRef !== SHARED_PIPELINE_WORKFLOW_REF || !workflowFileMatches(payload.workflowRef)) {
    return refused("That CI session does not belong to Jive's shared pipeline.");
  }

  const repository = { id: payload.repoId, owner: payload.repoOwner, name: payload.repoName };
  const maybeEnv = Option.fromUndefinedOr(payload.env);
  if (payload.kind === "job") {
    if ((payload.eventName !== "push" && payload.eventName !== "workflow_dispatch") || payload.ref !== DEFAULT_BRANCH_REF || Option.isNone(maybeEnv)) {
      return refused("That deploy CI session token carries invalid deploy claims.");
    }
    const job: PipelineJob = {
      repository,
      repositoryOwnerId: payload.ownerId,
      workflowRef: payload.workflowRef,
      environment: maybeEnv.value,
      ref: payload.ref,
      eventName: payload.eventName,
      jobWorkflowRef: payload.jobWorkflowRef,
    };
    return { status: "allowed", kind: "job", holder: jobHolder(job), job, expiresAt: payload.exp };
  }

  if (payload.eventName === "pull_request") {
    if (!PULL_REQUEST_MERGE_REF.test(payload.ref)) return refused("That CI session token carries an invalid pull request ref.");
  } else if (!BRANCH_REF.test(payload.ref)) {
    return refused("That CI session token carries an invalid branch ref.");
  }
  const ciJob: PipelineCiJob = {
    repository,
    repositoryOwnerId: payload.ownerId,
    workflowRef: payload.workflowRef,
    ref: payload.ref,
    eventName: payload.eventName,
    jobWorkflowRef: payload.jobWorkflowRef,
    maybeEnvironment: maybeEnv,
  };
  return { status: "allowed", kind: "ci-job", holder: ciJobHolder(ciJob), job: ciJob, expiresAt: payload.exp };
};
