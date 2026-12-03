/**
 * THE CI GATE: which GitHub Actions jobs may call this organization's server, decided from the job's own ID token, which
 * the HTTP entry point checks against GitHub's keys, GitHub's issuer, this organization's audience and the token's
 * expiry. These are the checks Jive's server makes before it hands a deploy job a connector's
 * credential (`pipelineCaller.ts`, `connectorPermissions.ts` and `pipelineSessions.ts` in jive-sh/server), here against
 * this organization's own GitHub owner instead of Jive's repository registry.
 */

/** GitHub Actions' OIDC issuer, https://token.actions.githubusercontent.com/.well-known/openid-configuration. */
export const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com"

/** Where GitHub serves the keys its ID tokens are signed with (not the `/.well-known/jwks.json` plain OIDC expects). */
export const GITHUB_ACTIONS_JWKS_URL = "https://token.actions.githubusercontent.com/.well-known/jwks"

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

/**
 * The deployment variable naming the GitHub account (its immutable id) whose repositories are this organization's:
 * the organization's deploy sets it from its own job, whose repository is the organization's. Unset, no job is let in.
 */
export const GITHUB_OWNER_ID_VARIABLE = "ORGANIZATION_GITHUB_OWNER_ID"

/**
 * The deployment variable naming that GitHub account's login, which the deploy sets beside its id: what a shared GitHub
 * sign-in reaches for this organization. A job is let in by the owner's id, never its login, which can be renamed.
 */
export const GITHUB_OWNER_LOGIN_VARIABLE = "ORGANIZATION_GITHUB_OWNER_LOGIN"

/** A job the gate let in: the repository it runs for, as GitHub's immutable ids name it, and its own claims. */
export interface PipelineJob {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string }
  /** The GitHub Actions environment the job runs in: only a deploy job has one. */
  readonly environment: string
  readonly ref: string
  readonly eventName: "push" | "workflow_dispatch"
  readonly jobWorkflowRef: string
}

export type GateAnswer = { readonly status: "allowed"; readonly job: PipelineJob } | { readonly status: "refused"; readonly reason: string }

const refused = (reason: string): GateAnswer => ({ status: "refused", reason })

const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 && value.length <= 400 ? value : null)

/** `owner/repo/.github/workflows/pipeline.yml@refs/heads/main` → `pipeline.yml`. */
const workflowFileOf = (workflowRef: string): string | null => workflowRef.match(/^[^/]+\/[^/]+\/\.github\/workflows\/([^@/]+)@/)?.[1] ?? null

/**
 * Whether the identity is a job this organization lets in, and which: a deploy job (one with an environment) of Jive's
 * shared pipeline from jive-sh/jive's `main`, called from `pipeline.yml` on the repository's `main` after a push or a
 * manual run, on a GitHub-hosted runner, in a repository whose owner is `githubOwnerId`, with a token issued at most
 * an hour before `now`. A pull request's run, another workflow, another branch or another owner's repository is
 * refused, and so is every job while `githubOwnerId` is unknown. Every reason names what to change and none repeats
 * the token.
 */
export const pipelineJobOf = (identity: Record<string, unknown> | null, expected: { readonly githubOwnerId: string | undefined; readonly now: number }): GateAnswer => {
  if (identity === null) return refused("the call carries no GitHub Actions ID token for this organization")
  if (identity["issuer"] !== GITHUB_ACTIONS_ISSUER) return refused("the call's token is not a GitHub Actions ID token")
  if (expected.githubOwnerId === undefined || !/^[0-9]+$/.test(expected.githubOwnerId)) {
    return refused(`this server knows no GitHub owner of its repositories yet (${GITHUB_OWNER_ID_VARIABLE}); the organization's deploy sets it`)
  }
  const repositoryId = text(identity["repository_id"])
  const ownerId = text(identity["repository_owner_id"])
  const repository = text(identity["repository"])
  const workflowRef = text(identity["workflow_ref"])
  const jobWorkflowRef = text(identity["job_workflow_ref"])
  const ref = text(identity["ref"])
  const eventName = text(identity["event_name"])
  const runner = text(identity["runner_environment"])
  if (repositoryId === null || ownerId === null || repository === null || workflowRef === null || jobWorkflowRef === null || ref === null || eventName === null || runner === null) {
    return refused("the caller is not a GitHub Actions job the gate can identify")
  }
  const [owner, name, ...rest] = repository.split("/")
  if (!owner || !name || rest.length > 0) return refused(`the token's repository claim "${repository}" is not owner/name`)
  if (ownerId !== expected.githubOwnerId) return refused(`${owner}/${name} is not a repository of this organization's GitHub owner`)
  if (workflowFileOf(workflowRef) !== PIPELINE_WORKFLOW_FILE) return refused(`only .github/workflows/${PIPELINE_WORKFLOW_FILE} may call; this job runs ${workflowRef}`)
  if (eventName !== "push" && eventName !== "workflow_dispatch") return refused(`a ${eventName} run may not call; only push and workflow_dispatch may`)
  if (runner !== "github-hosted") return refused("the job runs on a self-hosted runner; only GitHub-hosted runners may call")
  if (jobWorkflowRef !== SHARED_PIPELINE_WORKFLOW_REF) return refused(`only a job of Jive's shared pipeline, ${SHARED_PIPELINE_WORKFLOW_REF}, may call; this job runs ${jobWorkflowRef}`)
  if (ref !== DEFAULT_BRANCH_REF) return refused(`only a job on the default branch, ${DEFAULT_BRANCH_REF}, may call; this job runs on ${ref}`)
  const environment = text(identity["environment"])
  if (environment === null) return refused("the job runs in no GitHub Actions environment; only a deploy job may call")
  const issuedAt = identity["iat"]
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt) || expected.now - issuedAt * 1000 > JOB_TOKEN_MAX_AGE_MS) {
    return refused("the job's token was issued over an hour ago; ask GitHub for a fresh one")
  }
  return { status: "allowed", job: { repository: { id: repositoryId, owner, name }, environment, ref, eventName, jobWorkflowRef } }
}

/** The holder a job's grants name: its repository, by GitHub's immutable id, since a name can be reused. */
export const jobHolder = (job: PipelineJob): string => `repository:${job.repository.id}`
