import { callerOf, type Caller } from "../callers"
import { GITHUB_OWNER_ID_VARIABLE, type PipelineIdentity } from "../ci-gate/claims"

/** The caller of a public function: who the verified identity is for this organization, read when the call runs. */
export const callerOfCall = async (
  ctx: { readonly auth: { getUserIdentity(): Promise<Record<string, unknown> | null> } },
  input: { readonly organization: string; readonly pipelineIdentities: ReadonlyArray<PipelineIdentity> },
) => callerOf(await ctx.auth.getUserIdentity(), { ...input, githubOwnerId: process.env[GITHUB_OWNER_ID_VARIABLE], now: Date.now() })

/** The connector's arguments that name who is asking: the holder its grants name, and this organization, the only one it acts for. */
export const callerArgument = (caller: Caller, organization: string) => ({ holder: caller.holder, organization })
