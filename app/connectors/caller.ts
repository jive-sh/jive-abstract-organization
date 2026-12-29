import type { CallerCredential } from "../callers";
import { resolveCaller, type Caller, type CallerAnswer } from "../callers";
import { githubOwnerIdOfServer, type PipelineIdentity } from "../ci-gate/claims";
import type { SessionSyncAuthCtx } from "../session-sync/index";

export const callerOfCall = async (
  ctx: SessionSyncAuthCtx,
  input: {
    readonly organization: string;
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
    readonly credential: CallerCredential;
  },
): Promise<CallerAnswer> =>
  resolveCaller(ctx, {
    organization: input.organization,
    pipelineIdentities: input.pipelineIdentities,
    credential: input.credential,
    maybeGithubOwnerId: githubOwnerIdOfServer(),
    now: Date.now(),
  });

/** The connector's arguments that name who is asking: the holder its grants name, and this organization, the only one it acts for. */
export const callerArgument = (caller: Caller, organization: string) => ({ holder: caller.holder, organization });
