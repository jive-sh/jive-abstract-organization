import type { GitHostPipelineIdentity } from "jive-resource-provider-git-host"
import { GITHUB_OWNER_ID_VARIABLE } from "../../src/shared/organization-ci"
import type { InstalledConnector } from "../connectors/inventory"

/**
 * THE CI GATE: which pipeline jobs may call this organization's server, decided from the job's own OIDC token, which the
 * HTTP entry point checks against the keys and issuer of one of the organization's installed git host connectors (its
 * `pipelineIdentity`), this organization's audience and the token's expiry. Which claim holds each fact the gate checks is
 * that connector's to say, never this file's. These are the checks Jive's server makes before it hands a deploy job a connector's
 * credential (`pipelineCaller.ts`, `connectorPermissions.ts` and `pipelineSessions.ts` in jive-sh/server), here against
 * this organization's own GitHub owner instead of Jive's repository registry.
 */

/** How one git host connector identifies its pipeline jobs: its tokens' issuer, its keys and its claim names. */
export type PipelineIdentity = GitHostPipelineIdentity

/** The pipeline identities of the organization's installed git host connectors, the only issuers its gate trusts. */
export const pipelineIdentitiesOf = (installed: ReadonlyArray<InstalledConnector>): ReadonlyArray<PipelineIdentity> =>
  installed.flatMap(({ identity }) => identity.pipelineIdentity === undefined ? [] : [identity.pipelineIdentity])

/** The only workflow file of a repository that may call: every Jive package's pipeline is this one. */
export const PIPELINE_WORKFLOW_FILE = "pipeline.yml"

/** Jive's shared pipeline as it is released, from jive-sh/jive's `main`: a job's steps come only from it. */
export const SHARED_PIPELINE_WORKFLOW_REF = "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main"

/** The default branch by Jive's convention; the ID token names no default branch, so another is refused, never guessed. */
export const DEFAULT_BRANCH_REF = "refs/heads/main"

/**
 * How long after GitHub issued it a job's token still opens anything: what a pipeline session on Jive's server lasts
 * (`PIPELINE_SESSION_MS`). GitHub's own expiry may end it sooner; a job asks for a fresh token.
 */
export const JOB_TOKEN_MAX_AGE_MS = 60 * 60 * 1000

export { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../../src/shared/organization-ci"

/** A job the gate let in: the repository it runs for, as GitHub's immutable ids name it, and its own claims. */
export interface PipelineJob {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string }
  readonly repositoryOwnerId: string
  readonly workflowRef: string
  /** The GitHub Actions environment the job runs in: only a deploy job has one. */
  readonly environment: string
  readonly ref: string
  readonly eventName: "push" | "workflow_dispatch"
  readonly jobWorkflowRef: string
}

/** A narrow shared-pipeline CI job (context, build, deploy, or same-repo pull_request), distinct from deploy jobs. */
export interface PipelineCiJob {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string }
  readonly repositoryOwnerId: string
  readonly workflowRef: string
  readonly ref: string
  readonly eventName: "push" | "workflow_dispatch" | "pull_request"
  readonly jobWorkflowRef: string
  readonly environment?: string
}

type Refused = { readonly status: "refused"; readonly reason: string }
type Gate<Job> = { readonly status: "allowed"; readonly job: Job } | Refused
export type GateAnswer = Gate<PipelineJob>
export type CiGateAnswer = Gate<PipelineCiJob>
type JobClaims = Omit<PipelineJob, "environment">
type Expected = { readonly githubOwnerId: string | undefined; readonly now: number; readonly pipelineIdentities: ReadonlyArray<PipelineIdentity> }

const refused = (reason: string): Refused => ({ status: "refused", reason })

const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 && value.length <= 400 ? value : null)

/** `owner/repo/.github/workflows/pipeline.yml@refs/heads/main` → `pipeline.yml`. */
const workflowFileOf = (workflowRef: string): string | null => workflowRef.match(/^[^/]+\/[^/]+\/\.github\/workflows\/([^@/]+)@/)?.[1] ?? null

const PULL_REQUEST_MERGE_REF = /^refs\/pull\/[1-9][0-9]*\/merge$/
const BRANCH_REF = /^refs\/heads\/[^\s]+$/

/** Runner, owner, workflow, shared-pipeline, and token-age checks common to all shared-pipeline CI gates. */
const sharedPipelineClaimsOf = (identity: Record<string, unknown> | null, expected: Expected): Gate<{
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string }
  readonly repositoryOwnerId: string
  readonly workflowRef: string
  readonly ref: string
  readonly eventName: string
  readonly jobWorkflowRef: string
  readonly pipelineIdentity: PipelineIdentity
}> => {
  if (identity === null) return refused("the call carries no pipeline token for this organization")
  const pipelineIdentity = expected.pipelineIdentities.find(({ issuer }) => issuer === identity["issuer"])
  if (pipelineIdentity === undefined) return refused("the call's token comes from no git host connector this organization installs")
  const claim = (meaning: keyof PipelineIdentity["claims"]) => identity[pipelineIdentity.claims[meaning]]
  if (expected.githubOwnerId === undefined || !/^[0-9]+$/.test(expected.githubOwnerId)) {
    return refused(`this server knows no GitHub owner of its repositories yet (${GITHUB_OWNER_ID_VARIABLE}); the organization's deploy sets it`)
  }
  const repositoryId = text(claim("repositoryId"))
  const ownerId = text(claim("repositoryOwnerId"))
  const repository = text(claim("repository"))
  const workflowRef = text(claim("workflowRef"))
  const jobWorkflowRef = text(claim("jobWorkflowRef"))
  const ref = text(claim("ref"))
  const eventName = text(claim("eventName"))
  const runner = text(claim("runnerEnvironment"))
  if (repositoryId === null || ownerId === null || repository === null || workflowRef === null || jobWorkflowRef === null || ref === null || eventName === null || runner === null) {
    return refused("the caller is not a GitHub Actions job the gate can identify")
  }
  const [owner, name, ...rest] = repository.split("/")
  if (!owner || !name || rest.length > 0) return refused(`the token's repository claim "${repository}" is not owner/name`)
  if (ownerId !== expected.githubOwnerId) return refused(`${owner}/${name} is not a repository of this organization's GitHub owner`)
  if (workflowFileOf(workflowRef) !== PIPELINE_WORKFLOW_FILE) return refused(`only .github/workflows/${PIPELINE_WORKFLOW_FILE} may call; this job runs ${workflowRef}`)
  if (runner !== "github-hosted") return refused("the job runs on a self-hosted runner; only GitHub-hosted runners may call")
  if (jobWorkflowRef !== SHARED_PIPELINE_WORKFLOW_REF) return refused(`only a job of Jive's shared pipeline, ${SHARED_PIPELINE_WORKFLOW_REF}, may call; this job runs ${jobWorkflowRef}`)
  const issuedAt = identity["iat"]
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt) || expected.now - issuedAt * 1000 > JOB_TOKEN_MAX_AGE_MS) {
    return refused("the job's token was issued over an hour ago; ask GitHub for a fresh one")
  }
  return { status: "allowed", job: { repository: { id: repositoryId, owner, name }, repositoryOwnerId: ownerId, workflowRef, ref, eventName, jobWorkflowRef, pipelineIdentity } }
}

/** Runner, owner, workflow, branch and token-age checks shared by the deploy and preparation routes. */
const pipelineClaimsOf = (identity: Record<string, unknown> | null, expected: Expected): Gate<JobClaims> => {
  const gate = sharedPipelineClaimsOf(identity, expected)
  if (gate.status === "refused") return gate
  const { repository, repositoryOwnerId, workflowRef, ref, eventName, jobWorkflowRef } = gate.job
  if (eventName !== "push" && eventName !== "workflow_dispatch") return refused(`a ${eventName} run may not call; only push and workflow_dispatch may`)
  if (ref !== DEFAULT_BRANCH_REF) return refused(`only a job on the default branch, ${DEFAULT_BRANCH_REF}, may call; this job runs on ${ref}`)
  return { status: "allowed", job: { repository, repositoryOwnerId, workflowRef, ref, eventName, jobWorkflowRef } }
}

/** Normal CI routes admit only a job running in a GitHub Actions environment. */
export const pipelineJobOf = (identity: Record<string, unknown> | null, expected: Expected): GateAnswer => {
  const gate = pipelineClaimsOf(identity, expected)
  if (gate.status === "refused") return gate
  const pipelineIdentity = expected.pipelineIdentities.find(({ issuer }) => issuer === identity?.["issuer"])
  const environment = text(pipelineIdentity === undefined ? undefined : identity?.[pipelineIdentity.claims.environment])
  if (environment === null) return refused("the job runs in no GitHub Actions environment; only a deploy job may call")
  return { status: "allowed", job: { ...gate.job, environment } }
}

/**
 * Narrow CI gate for non-deploy shared-pipeline jobs (`context`, `build`, and same-repo `pull_request` runs):
 * requires the same git-host issuer, organization owner, `pipeline.yml`, `SHARED_PIPELINE_WORKFLOW_REF`, GitHub-hosted
 * runner, and 1-hour `iat` age cap as `pipelineJobOf`, while refusing `pull_request_target` and `schedule` (GitHub
 * omits `id-token: write` for fork `pull_request` runs). Callers admitted here receive a separate `ci-job:<repoId>`
 * holder and never reach deploy-only `repository:<repoId>` grants.
 */
export const pipelineCiJobOf = (identity: Record<string, unknown> | null, expected: Expected): CiGateAnswer => {
  const gate = sharedPipelineClaimsOf(identity, expected)
  if (gate.status === "refused") return gate
  const { repository, repositoryOwnerId, workflowRef, ref, eventName, jobWorkflowRef, pipelineIdentity } = gate.job
  if (eventName !== "push" && eventName !== "workflow_dispatch" && eventName !== "pull_request") {
    return refused(`a ${eventName} run may not call; only push, workflow_dispatch and pull_request may`)
  }
  if (eventName === "pull_request") {
    if (!PULL_REQUEST_MERGE_REF.test(ref)) return refused(`a pull_request job must run on a pull request merge ref; this job runs on ${ref}`)
  } else if (!BRANCH_REF.test(ref)) {
    return refused(`a ${eventName} job must run on a branch ref; this job runs on ${ref}`)
  }
  const environment = text(identity?.[pipelineIdentity.claims.environment])
  return {
    status: "allowed",
    job: {
      repository, repositoryOwnerId, workflowRef, ref, eventName, jobWorkflowRef,
      ...(environment === null ? {} : { environment }),
    },
  }
}

/** The lock callback is a preparation step in a dispatch. The callback separately checks its bound run. */
export const lockPreparationJobOf = (identity: Record<string, unknown>, expected: Expected): Gate<JobClaims> => {
  const gate = pipelineClaimsOf(identity, expected)
  if (gate.status === "refused") return gate
  if (gate.job.eventName !== "workflow_dispatch") return refused("only a workflow_dispatch run may return a prepared lock")
  return gate
}

/** The holder a deploy job's grants name: its repository, by GitHub's immutable id, since a name can be reused. */
export const jobHolder = (job: PipelineJob): string => `repository:${job.repository.id}`

/** The separate, narrower holder for non-deploy shared-pipeline CI jobs (`context`, `build`, same-repo `pull_request`). */
export const ciJobHolder = (job: PipelineCiJob): string => `ci-job:${job.repository.id}`
