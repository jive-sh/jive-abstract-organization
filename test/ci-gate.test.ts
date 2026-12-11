import { describe, expect, test } from "bun:test"
import { organizationAuthConfig, JIVE_JWKS_URL } from "../app/auth-config"
import { callerOf } from "../app/callers"
import { JOB_TOKEN_MAX_AGE_MS, pipelineJobOf } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, GITHUB_ACTIONS_JWKS_URL, GITHUB_PIPELINE, WITH_GITHUB } from "./github-pipeline"

/**
 * The CI gate's checks, each one Jive's server makes before it hands a deploy job a credential, over the identity
 * Convex hands a function after it has checked the token's signature, issuer, audience and expiry. A real backend
 * checks those in `integration-connectors`.
 */
const NOW = Date.UTC(2026, 11, 3, 12)
const OWNER = "1001"
/** A deploy job of Jive's shared pipeline on jive-sh-organization's main, after a push, as Convex hands its claims over. */
const job = {
  issuer: GITHUB_ACTIONS_ISSUER,
  subject: "repo:jive-sh/jive-sh-organization:environment:Production",
  repository_id: "42",
  repository_owner_id: OWNER,
  repository: "jive-sh/jive-sh-organization",
  workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: NOW / 1000 - 60,
}
const gate = (change: Record<string, unknown> = {}, githubOwnerId: string | undefined = OWNER) => pipelineJobOf({ ...job, ...change }, { githubOwnerId, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] })

describe("the CI gate lets in", () => {
  test("a deploy job of the shared pipeline on the organization's own repository's main, as that repository", () => {
    expect(gate()).toEqual({
      status: "allowed",
      job: {
        repository: { id: "42", owner: "jive-sh", name: "jive-sh-organization" }, environment: "Production", ref: "refs/heads/main",
        repositoryOwnerId: OWNER, workflowRef: job.workflow_ref, eventName: "push", jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
      },
    })
    expect(callerOf({ ...job }, { organization: "jive-sh", githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] })).toMatchObject({ status: "allowed", caller: { kind: "job", holder: "repository:42" } })
  })

  test("a manual run", () => {
    expect(gate({ event_name: "workflow_dispatch" }).status).toBe("allowed")
  })

  test("ref_protected either way: Jive's server records it and decides nothing from it for a credential", () => {
    expect(gate({ ref_protected: "false" }).status).toBe("allowed")
  })
})

describe("the CI gate refuses", () => {
  test.each([
    { name: "a repository of another GitHub owner (another organization's)", change: { repository_owner_id: "2002", repository: "other-org/site" }, reason: "is not a repository of this organization's GitHub owner" },
    { name: "a job whose owner id is right but in another form", change: { repository_owner_id: 1001 }, reason: "can identify" },
    { name: "a pull request's run", change: { event_name: "pull_request" }, reason: "a pull_request run may not call" },
    { name: "pull_request_target, which runs the base branch's workflow for a pull request", change: { event_name: "pull_request_target" }, reason: "may not call" },
    { name: "a scheduled run", change: { event_name: "schedule" }, reason: "may not call" },
    { name: "another workflow of the repository", change: { workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/other.yml@refs/heads/main" }, reason: "only .github/workflows/pipeline.yml may call" },
    { name: "a job whose steps come from another workflow than the shared pipeline", change: { job_workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml@refs/heads/main" }, reason: "only a job of Jive's shared pipeline" },
    { name: "the shared pipeline at a branch someone pushed to jive-sh/jive", change: { job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/attack" }, reason: "only a job of Jive's shared pipeline" },
    { name: "another branch", change: { ref: "refs/heads/feature", workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml@refs/heads/feature" }, reason: "only a job on the default branch" },
    { name: "a pull request's merge ref", change: { ref: "refs/pull/7/merge" }, reason: "only a job on the default branch" },
    { name: "a tag", change: { ref: "refs/tags/v1" }, reason: "only a job on the default branch" },
    { name: "a self-hosted runner", change: { runner_environment: "self-hosted" }, reason: "self-hosted runner" },
    { name: "a job with no environment (a build job)", change: { environment: undefined }, reason: "only a deploy job may call" },
    { name: "a token issued over an hour ago, however long GitHub let it last", change: { iat: (NOW - JOB_TOKEN_MAX_AGE_MS - 1000) / 1000 }, reason: "issued over an hour ago" },
    { name: "a token with no issue time", change: { iat: undefined }, reason: "issued over an hour ago" },
    { name: "a repository claim that is not owner/name", change: { repository: "jive-sh/a/b" }, reason: "is not owner/name" },
    { name: "a token of another issuer", change: { issuer: "https://api.jive.sh" }, reason: "comes from no git host connector this organization installs" },
    { name: "a job missing a claim", change: { job_workflow_ref: undefined }, reason: "can identify" },
  ])("$name", ({ change, reason }) => {
    const answer = gate(change)
    expect(answer.status).toBe("refused")
    expect(answer.status === "refused" ? answer.reason : "").toContain(reason)
  })

  test("every job while the server knows no GitHub owner of its own", () => {
    for (const owner of [undefined, "", "jive-sh"]) {
      const answer = pipelineJobOf({ ...job }, { githubOwnerId: owner, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] })
      expect(answer.status === "refused" ? answer.reason : "").toContain("knows no GitHub owner")
    }
  })

  test("no identity at all", () => {
    expect(pipelineJobOf(null, { githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] }).status).toBe("refused")
    expect(callerOf(null, { organization: "jive-sh", githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] }).status).toBe("refused")
  })
})

describe("callers who are people", () => {
  const person = { issuer: "https://api.jive.sh", subject: "account-7", organization: "jive-sh", role: "owner" }
  const of = (change: Record<string, unknown> = {}) => callerOf({ ...person, ...change }, { organization: "jive-sh", githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] })

  test("a token Jive signed for this organization names the account and its role", () => {
    expect(of()).toEqual({ status: "allowed", caller: { kind: "person", holder: "account:account-7", account: "account-7", role: "owner" } })
    expect(of({ role: "member" })).toMatchObject({ status: "allowed", caller: { role: "member" } })
  })

  test.each([
    { name: "another organization's", change: { organization: "other" } },
    { name: "a worker's, which has no role", change: { role: undefined, purpose: "work", device: "d", deviceName: "box", workflows: ["flow"] } },
    { name: "a worker's that claims a role", change: { purpose: "work", device: "d", deviceName: "box", workflows: ["flow"] } },
    { name: "a role Jive never gives", change: { role: "admin" } },
    { name: "no account", change: { subject: "" } },
  ])("$name is refused", ({ change }) => {
    expect(of(change).status).toBe("refused")
  })

  test("a GitHub token claiming a role is still only a job, and only if the gate lets it in", () => {
    expect(callerOf({ ...job, role: "owner", organization: "jive-sh" }, { organization: "jive-sh", githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] })).toMatchObject({ caller: { kind: "job" } })
    expect(callerOf({ ...job, role: "owner", organization: "jive-sh", ref: "refs/heads/x" }, { organization: "jive-sh", githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] }).status).toBe("refused")
  })
})

describe("the organization's auth config", () => {
  test("trusts GitHub Actions jobs and Jive's workers for this organization's audience, and Jive's access tokens for its own", () => {
    expect(organizationAuthConfig({ organization: "jive-sh", installed: WITH_GITHUB }).providers).toEqual([
      { type: "customJwt", issuer: GITHUB_ACTIONS_ISSUER, jwks: GITHUB_ACTIONS_JWKS_URL, algorithm: "RS256", applicationID: "jive-organization:jive-sh" },
      { type: "customJwt", issuer: "https://api.jive.sh", jwks: JIVE_JWKS_URL, algorithm: "ES256", applicationID: "jive-organization:jive-sh" },
      { type: "customJwt", issuer: "https://api.jive.sh", jwks: JIVE_JWKS_URL, algorithm: "ES256", applicationID: "jive-organization-access:jive-sh" },
    ])
    expect(JIVE_JWKS_URL).toBe("https://adventurous-viper-740.convex.site/.well-known/jwks.json")
  })

  test("takes other key sets in place of GitHub's and Jive's, each its own", () => {
    const providers = organizationAuthConfig({ organization: "o", installed: WITH_GITHUB, pipelineJwks: "data:github", jive: { jwks: "data:jive", accessJwks: "data:access" } }).providers
    expect(providers.map(({ jwks }) => jwks)).toEqual(["data:github", "data:jive", "data:access"])
  })
})

describe("the issuers and claim names come from the organization's installed git host connectors", () => {
  test("an organization that installs no git host connector lets no job in", () => {
    expect(pipelineJobOf({ ...job }, { githubOwnerId: OWNER, now: NOW, pipelineIdentities: [] })).toEqual({
      status: "refused", reason: "the call's token comes from no git host connector this organization installs",
    })
    expect(organizationAuthConfig({ organization: "o", installed: [] }).providers.some(({ issuer }) => issuer === GITHUB_ACTIONS_ISSUER)).toBe(false)
  })

  test("a connector naming its claims differently is read under its own names, with every check kept", () => {
    const renamed = { ...GITHUB_PIPELINE, issuer: "https://pipelines.example.test", claims: { ...GITHUB_PIPELINE.claims, repositoryId: "project_id", ref: "git_ref" } }
    const { repository_id, ref, ...rest } = job as Record<string, unknown>
    const token = { ...rest, issuer: renamed.issuer, project_id: repository_id, git_ref: ref }
    expect(pipelineJobOf(token, { githubOwnerId: OWNER, now: NOW, pipelineIdentities: [renamed] })).toMatchObject({ status: "allowed", job: { repository: { id: repository_id } } })
    expect(pipelineJobOf({ ...token, git_ref: "refs/heads/feature" }, { githubOwnerId: OWNER, now: NOW, pipelineIdentities: [renamed] }).status).toBe("refused")
    expect(pipelineJobOf(token, { githubOwnerId: OWNER, now: NOW, pipelineIdentities: [GITHUB_PIPELINE] }).status).toBe("refused")
  })
})
