import type { Auth } from "convex/server"
import { Option } from "effect"
import { callerOf, type Caller } from "../callers"
import { ciJobHolder, githubOwnerIdOfServer, pipelineCiJobOf, type PipelineCiJob, type PipelineIdentity } from "../ci-gate/claims"

/**
 * Who calls the command line's functions: a caller of the organization's connectors, or a job of the shared pipeline that
 * deploys nothing (a build's, a pull request's), whose holder (`ci-job:<repository id>`) has only what an owner grants it.
 */
export type CliCaller =
  | Caller
  | { readonly kind: "ci-job"; readonly holder: string; readonly job: PipelineCiJob }

type CliCallerAnswer =
  | { readonly status: "allowed"; readonly caller: CliCaller }
  | { readonly status: "refused"; readonly reason: string }

export const cliCallerOf = async (
  ctx: { readonly auth: Auth },
  input: {
    readonly organization: string
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>
    /** Whether a job that deploys nothing may call. */
    readonly allowNarrowCiJob: boolean
  },
): Promise<CliCallerAnswer> => {
  const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity())
  const { organization, pipelineIdentities } = input
  const expected = { organization, maybeGithubOwnerId: githubOwnerIdOfServer(), now: Date.now(), pipelineIdentities }
  const primary = callerOf(maybeIdentity, expected)
  if (primary.status === "allowed" || !input.allowNarrowCiJob || Option.isNone(maybeIdentity)) return primary
  const narrow = pipelineCiJobOf(maybeIdentity, expected)
  if (narrow.status !== "allowed") return narrow
  return { status: "allowed", caller: { kind: "ci-job", holder: ciJobHolder(narrow.job), job: narrow.job } }
}
