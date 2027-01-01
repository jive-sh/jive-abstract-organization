import type { CallerCredential } from "../callers";
import { resolveCaller, type CallerAnswer } from "../callers";
import { githubOwnerIdOfServer, type PipelineIdentity } from "../ci-gate/claims";
import type { SessionSyncAuthCtx } from "../session-sync/index";

type CallerOfCallInput =
  | {
      readonly organization: string;
      readonly credential: CallerCredential;
    }
  | {
      readonly organization: string;
      readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
      readonly credential: CallerCredential;
    };

/** Authenticates a caller (human synced session, deploy CI session minted by `POST /ci/session`, or `@deprecated` `/ci/connectors/*` OIDC shim). */
export const callerOfCall = async (ctx: SessionSyncAuthCtx, input: CallerOfCallInput): Promise<CallerAnswer> =>
  resolveCaller(ctx, {
    ...input,
    maybeGithubOwnerId: githubOwnerIdOfServer(),
    now: Date.now(),
  });
