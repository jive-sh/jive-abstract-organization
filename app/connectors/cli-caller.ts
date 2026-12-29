import { verifiedPipelineIdentity } from "../ci-gate/http";
import type { CallerCredential } from "../callers";
import { Option, Result } from "effect";
import { resolveCaller, type Caller } from "../callers";
import { ciJobHolder, githubOwnerIdOfServer, pipelineCiJobOf, type PipelineCiJob, type PipelineIdentity } from "../ci-gate/claims";
import type { SessionSyncAuthCtx } from "../session-sync/index";
import { authorizePersonCapability, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";

/**
 * Who calls the command line's functions: a caller of the organization's connectors, or a job of the shared pipeline that
 * deploys nothing (a build's, a pull request's), whose holder (`ci-job:<repository id>`) has only what an owner grants it.
 */
export type CliCaller =
  | Caller
  | {
      readonly kind: "ci-job";
      readonly holder: string;
      readonly job: PipelineCiJob;
    };

type CliCallerAnswer = { readonly status: "allowed"; readonly caller: CliCaller } | { readonly status: "refused"; readonly reason: string };

const NOT_AN_OWNER = "Only an owner of this organization may manage connectors.";

export const cliCallerOf = async (
  ctx: SessionSyncAuthCtx,
  input: {
    readonly organization: string;
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
    /** Whether a job that deploys nothing may call. */
    readonly allowNarrowCiJob: boolean;
    readonly credential: CallerCredential;
  },
): Promise<CliCallerAnswer> => {
  const { organization, pipelineIdentities, credential } = input;
  const expected = {
    organization,
    maybeGithubOwnerId: githubOwnerIdOfServer(),
    now: Date.now(),
    pipelineIdentities,
  };
  const primary = await resolveCaller(ctx, { ...expected, credential });
  if (primary.status === "allowed" || "sessionToken" in credential || !input.allowNarrowCiJob) return primary;
  const maybeIdentity = "runQuery" in ctx ? verifiedPipelineIdentity(ctx) : Option.none();
  if (Option.isNone(maybeIdentity)) return primary;
  const narrow = pipelineCiJobOf(maybeIdentity, expected);
  if (narrow.status !== "allowed") return narrow;
  return { status: "allowed", caller: { kind: "ci-job", holder: ciJobHolder(narrow.job), job: narrow.job } };
};

/** The account of the authorized connector manager who calls, or why nobody else may manage the connectors: no member without permission, and no job of any kind. */
export const ownerOf = async (
  ctx: TeamAuthCtx & SessionSyncAuthCtx,
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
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
