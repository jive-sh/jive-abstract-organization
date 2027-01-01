import { computeDevice } from "@jive-sh/workflow-platform";
import { Option, Result } from "effect";
import type { CallerCredential } from "../callers";
import { resolveCaller, resolvePersonCaller, type Caller } from "../callers";
import { ciJobHolder, githubOwnerIdOfServer, pipelineCiJobOf, type PipelineCiJob, type PipelineIdentity } from "../ci-gate/claims";
import { verifiedPipelineIdentity } from "../ci-gate/http";
import { isCiSessionToken, verifyCiSessionToken } from "../session-sync/ci-session";
import { COMPUTE_SESSION_PREFIX } from "../session-sync/crypto";
import { DEFAULT_SESSION_SYNC_MODULE, type SessionSyncAuthCtx } from "../session-sync/index";
import { findWorkerSession } from "../session-sync/worker";
import { authorizePersonCapability, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";

/** A verified live cloud machine launched for one workflow; `holder` is unique per machine (`compute:<worker>`), never per workflow. */
export interface WorkerCaller {
  readonly kind: "worker";
  readonly holder: string;
  readonly worker: string;
  readonly workflow: string;
}

/**
 * Who calls the session-only connector APIs (and `@deprecated` `/ci/connectors/*` cutover shim): a human with a synced
 * session (`person`), a live cloud machine (`worker`), a verified deploy CI job (`job`), or — when `allowNarrowCiJob`
 * is enabled — a non-deploy shared-pipeline CI job (`ci-job`).
 */
export type CliCaller =
  | Caller
  | WorkerCaller
  | {
      readonly kind: "ci-job";
      readonly holder: string;
      readonly job: PipelineCiJob;
    };

type CliCallerAnswer = { readonly status: "allowed"; readonly caller: CliCaller } | { readonly status: "refused"; readonly reason: string };

const NOT_AN_OWNER = "Only an owner of this organization may manage connectors.";

type CliCallerInput =
  | {
      readonly organization: string;
      /** Whether a non-deploy shared-pipeline CI job (`ci-job`) may call. */
      readonly allowNarrowCiJob: boolean;
      readonly credential: CallerCredential;
    }
  | {
      readonly organization: string;
      readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
      /** Whether a non-deploy shared-pipeline CI job (`ci-job`) may call. */
      readonly allowNarrowCiJob: boolean;
      readonly credential: CallerCredential;
    };

export const cliCallerOf = async (ctx: SessionSyncAuthCtx, input: CliCallerInput): Promise<CliCallerAnswer> => {
  const { organization, credential } = input;
  const now = Date.now();
  const maybeGithubOwnerId = githubOwnerIdOfServer();
  if ("ci" in credential) {
    const expected = {
      organization,
      maybeGithubOwnerId,
      now,
      pipelineIdentities: "pipelineIdentities" in input ? input.pipelineIdentities : [],
    };
    const primary = await resolveCaller(ctx, { ...expected, credential });
    if (primary.status === "allowed" || !input.allowNarrowCiJob) return primary;
    const maybeIdentity = "runQuery" in ctx ? verifiedPipelineIdentity(ctx) : Option.none();
    if (Option.isNone(maybeIdentity)) return primary;
    const narrow = pipelineCiJobOf(maybeIdentity, expected);
    if (narrow.status !== "allowed") return narrow;
    return { status: "allowed", caller: { kind: "ci-job", holder: ciJobHolder(narrow.job), job: narrow.job } };
  }
  const sessionToken = credential.sessionToken;
  if (sessionToken.startsWith(COMPUTE_SESSION_PREFIX)) {
    if (!("runQuery" in ctx)) {
      return { status: "refused", reason: "That session token is not valid for this organization." };
    }
    const maybeLaunch = await findWorkerSession(ctx, organization, sessionToken, DEFAULT_SESSION_SYNC_MODULE);
    if (Option.isNone(maybeLaunch)) {
      return { status: "refused", reason: "Invalid compute session." };
    }
    const { worker, workflow } = maybeLaunch.value;
    return {
      status: "allowed",
      caller: {
        kind: "worker",
        holder: computeDevice(worker),
        worker,
        workflow,
      },
    };
  }
  const isCiToken: boolean = isCiSessionToken(sessionToken);
  if (isCiToken) {
    const verified = await verifyCiSessionToken({
      organization,
      token: sessionToken,
      maybeGithubOwnerId,
      now,
      maybeSecret: Option.none(),
    });
    if (verified.status !== "allowed") return verified;
    if (verified.kind === "ci-job" && !input.allowNarrowCiJob) {
      return { status: "refused", reason: "Only a deploy job or organization member may call this action." };
    }
    return verified.kind === "job"
      ? { status: "allowed", caller: { kind: "job", holder: verified.holder, job: verified.job } }
      : { status: "allowed", caller: { kind: "ci-job", holder: verified.holder, job: verified.job } };
  }
  return resolvePersonCaller(
    ctx,
    { organization, sessionToken: credential.sessionToken },
    { sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE, maybeNow: Option.some(now) },
  );
};

/** The account of the authorized connector manager who calls, or why nobody else may manage the connectors: no member without permission, and no job of any kind. */
export const ownerOf = async (
  ctx: TeamAuthCtx & SessionSyncAuthCtx,
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly sessionToken: string;
  },
): Promise<Result.Result<string, { readonly status: "refused"; readonly reason: string }>> => {
  const who = await cliCallerOf(ctx, {
    ...input,
    credential: { sessionToken: input.sessionToken },
    allowNarrowCiJob: false,
  });
  if (who.status !== "allowed") return Result.fail(who);
  if (who.caller.kind !== "person") return Result.fail({ status: "refused", reason: NOT_AN_OWNER });
  const canManage = await authorizePersonCapability(ctx, {
    organization: input.organization,
    person: who.caller,
    teams: input,
    capability: "connectors:manage",
    ownerOnlyFallback: true,
  });
  if (!canManage) return Result.fail({ status: "refused", reason: NOT_AN_OWNER });
  return Result.succeed(who.caller.account);
};
