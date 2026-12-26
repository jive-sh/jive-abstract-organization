import type { Auth } from "convex/server";
import { Option } from "effect";
import { callerOf, type Caller, type CallerAnswer } from "../callers";
import { githubOwnerIdOfServer, type PipelineIdentity } from "../ci-gate/claims";

/** The caller of a public function: who the verified identity is for this organization, read when the call runs. */
export const callerOfCall = async (
  ctx: { readonly auth: Auth },
  input: { readonly organization: string; readonly pipelineIdentities: ReadonlyArray<PipelineIdentity> },
): Promise<CallerAnswer> =>
  callerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { ...input, maybeGithubOwnerId: githubOwnerIdOfServer(), now: Date.now() });

/** The connector's arguments that name who is asking: the holder its grants name, and this organization, the only one it acts for. */
export const callerArgument = (caller: Caller, organization: string) => ({ holder: caller.holder, organization });
