import type { Auth } from "convex/server";
import { Option } from "effect";
import { resolveCaller, type Caller, type CallerAnswer } from "../callers";
import { githubOwnerIdOfServer, type PipelineIdentity } from "../ci-gate/claims";
import type { SessionSyncAuthCtx } from "../session-sync/index";

/**
 * The caller of a public function: prefers a person via synced session (`maybeSessionToken`) with zero JWT fallback on
 * failure, falling back to legacy ES256 person JWT or CI pipeline OIDC (`ctx.auth`) only when `maybeSessionToken` is omitted.
 */
export const callerOfCall = async (
  ctx: SessionSyncAuthCtx & { readonly auth: Auth },
  input: {
    readonly organization: string;
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
    readonly maybeSessionToken: Option.Option<string>;
  },
): Promise<CallerAnswer> =>
  resolveCaller(ctx, {
    organization: input.organization,
    pipelineIdentities: input.pipelineIdentities,
    maybeSessionToken: input.maybeSessionToken,
    maybeGithubOwnerId: githubOwnerIdOfServer(),
    now: Date.now(),
  });

/** The connector's arguments that name who is asking: the holder its grants name, and this organization, the only one it acts for. */
export const callerArgument = (caller: Caller, organization: string) => ({ holder: caller.holder, organization });
