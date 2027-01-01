import { afterEach, describe, expect, test } from "bun:test";
import { Option, Struct } from "effect";
import { callerOf } from "../app/callers";
import {
  JOB_TOKEN_MAX_AGE_MS,
  SOURCE_REPOSITORY_ID_VARIABLE,
  organizationDeployJobOf,
  pipelineCiJobOf,
  pipelineIdentitiesOf,
  pipelineJobOf,
  sourceRepositoryIdOfServer,
  type GateExpectation,
  type OrganizationDeployGateExpectation,
} from "../app/ci-gate/claims";
import { NULL } from "./callers";
import { GITHUB_ACTIONS_ISSUER, GITHUB_PIPELINE, PLAIN, WITH_GITHUB } from "./github-pipeline";

/**
 * The CI gate's checks, each one Jive's server makes before it hands a deploy job a credential, over the identity
 * Convex hands a function after it has checked the token's signature, issuer, audience and expiry. A real backend
 * checks those in `integration-connectors`.
 */
const NOW = Date.UTC(2026, 11, 3, 12);
const OWNER = "1001";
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
};
const expected: GateExpectation = { maybeGithubOwnerId: Option.some(OWNER), now: NOW, pipelineIdentities: [GITHUB_PIPELINE] };
const gate = (claims: Readonly<Record<string, unknown>>) => pipelineJobOf(Option.some(claims), expected);
const caller = (claims: Readonly<Record<string, unknown>>) => callerOf(Option.some(claims), { ...expected, organization: "jive-sh" });

describe("the CI gate lets in", () => {
  test("a deploy job of the shared pipeline on the organization's own repository's main, as that repository", () => {
    expect(gate(job)).toEqual({
      status: "allowed",
      job: {
        repository: { id: "42", owner: "jive-sh", name: "jive-sh-organization" },
        environment: "Production",
        ref: "refs/heads/main",
        repositoryOwnerId: OWNER,
        workflowRef: job.workflow_ref,
        eventName: "push",
        jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
      },
    });
    expect(caller(job)).toMatchObject({ status: "allowed", caller: { kind: "job", holder: "repository:42" } });
  });

  test("a manual run", () => {
    expect(gate({ ...job, event_name: "workflow_dispatch" }).status).toBe("allowed");
  });

  test("ref_protected either way: Jive's server records it and decides nothing from it for a credential", () => {
    expect(gate({ ...job, ref_protected: "false" }).status).toBe("allowed");
  });
});

/** Jobs that neither the deploy routes nor the narrower CI routes let in. */
const REFUSED_BY_BOTH = [
  {
    name: "a repository of another GitHub owner (another organization's)",
    claims: { ...job, repository_owner_id: "2002", repository: "other-org/site" },
    reason: "is not a repository of this organization's GitHub owner",
  },
  { name: "a job whose owner id is right but in another form", claims: { ...job, repository_owner_id: 1001 }, reason: "can identify" },
  {
    name: "pull_request_target, which runs the base branch's workflow for a pull request",
    claims: { ...job, event_name: "pull_request_target" },
    reason: "may not call",
  },
  { name: "a scheduled run", claims: { ...job, event_name: "schedule" }, reason: "may not call" },
  {
    name: "another workflow of the repository",
    claims: { ...job, workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/other.yml@refs/heads/main" },
    reason: "only .github/workflows/pipeline.yml may call",
  },
  {
    name: "a workflow file of that name in another folder",
    claims: { ...job, workflow_ref: "jive-sh/jive-sh-organization/other/.github/workflows/pipeline.yml@refs/heads/main" },
    reason: "only .github/workflows/pipeline.yml may call",
  },
  {
    name: "a workflow that names no ref",
    claims: { ...job, workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml" },
    reason: "only .github/workflows/pipeline.yml may call",
  },
  {
    name: "a job whose steps come from another workflow than the shared pipeline",
    claims: { ...job, job_workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml@refs/heads/main" },
    reason: "only a job of Jive's shared pipeline",
  },
  {
    name: "the shared pipeline at a branch someone pushed to jive-sh/jive",
    claims: { ...job, job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/attack" },
    reason: "only a job of Jive's shared pipeline",
  },
  { name: "a tag", claims: { ...job, ref: "refs/tags/v1" }, reason: "this job runs on refs/tags/v1" },
  { name: "a self-hosted runner", claims: { ...job, runner_environment: "self-hosted" }, reason: "self-hosted runner" },
  {
    name: "a token issued over an hour ago, however long GitHub let it last",
    claims: { ...job, iat: (NOW - JOB_TOKEN_MAX_AGE_MS - 1000) / 1000 },
    reason: "issued over an hour ago",
  },
  { name: "a token with no issue time", claims: Struct.omit(job, ["iat"]), reason: "issued over an hour ago" },
  { name: "a repository claim that is not owner/name", claims: { ...job, repository: "jive-sh/a/b" }, reason: "is not owner/name" },
  { name: "a repository claim with no owner", claims: { ...job, repository: "/site" }, reason: "is not owner/name" },
  { name: "a repository claim with no name", claims: { ...job, repository: "jive-sh/" }, reason: "is not owner/name" },
  { name: "a repository claim with no separator", claims: { ...job, repository: "jive-sh" }, reason: "is not owner/name" },
  {
    name: "a token of another issuer",
    claims: { ...job, issuer: "https://api.jive.sh" },
    reason: "comes from no git host connector this organization installs",
  },
  { name: "a job missing a claim", claims: Struct.omit(job, ["job_workflow_ref"]), reason: "can identify" },
  { name: "a job with an empty claim", claims: { ...job, repository_id: "" }, reason: "can identify" },
  { name: "a job with a claim longer than any GitHub writes", claims: { ...job, ref: `refs/heads/${"a".repeat(400)}` }, reason: "can identify" },
];

describe("the CI gate refuses", () => {
  test.each([
    ...REFUSED_BY_BOTH,
    { name: "a pull request's run", claims: { ...job, event_name: "pull_request" }, reason: "a pull_request run may not call" },
    {
      name: "another branch",
      claims: { ...job, ref: "refs/heads/feature", workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml@refs/heads/feature" },
      reason: "only a job on the default branch",
    },
    { name: "a pull request's merge ref", claims: { ...job, ref: "refs/pull/7/merge" }, reason: "only a job on the default branch" },
    { name: "a job with no environment (a build job)", claims: Struct.omit(job, ["environment"]), reason: "only a deploy job may call" },
    { name: "a job whose environment is empty", claims: { ...job, environment: "" }, reason: "only a deploy job may call" },
  ])("$name", ({ claims, reason }) => {
    expect(gate(claims)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
  });

  test("every job while the server knows no GitHub owner of its own", () => {
    for (const maybeGithubOwnerId of [Option.none(), Option.some(""), Option.some("jive-sh")]) {
      expect(pipelineJobOf(Option.some(job), { ...expected, maybeGithubOwnerId })).toEqual({
        status: "refused",
        reason: expect.stringContaining("knows no GitHub owner"),
      });
    }
  });

  test("no identity at all", () => {
    expect(pipelineJobOf(Option.none(), expected).status).toBe("refused");
    expect(callerOf(Option.none(), { ...expected, organization: "jive-sh" }).status).toBe("refused");
  });
});

describe("the narrower gate for the pipeline's other jobs", () => {
  const ciGate = (claims: Readonly<Record<string, unknown>>) => pipelineCiJobOf(Option.some(claims), expected);

  test("lets in a build job, which runs in no environment, and says which environment a deploy job runs in", () => {
    expect(ciGate(Struct.omit(job, ["environment"]))).toMatchObject({ status: "allowed", job: { eventName: "push", maybeEnvironment: Option.none() } });
    expect(ciGate(job)).toMatchObject({ status: "allowed", job: { maybeEnvironment: Option.some("Production") } });
  });

  test.each([
    ...REFUSED_BY_BOTH,
    { name: "a pull request's run on a branch", claims: { ...job, event_name: "pull_request" }, reason: "must run on a pull request merge ref" },
    { name: "a push on a pull request's merge ref", claims: { ...job, ref: "refs/pull/7/merge" }, reason: "must run on a branch ref" },
  ])("refuses $name", ({ claims, reason }) => {
    expect(ciGate(claims)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
  });
});

describe("callers who are people", () => {
  const person = { issuer: "https://api.jive.sh", subject: "account-7", organization: "jive-sh", role: "owner" };

  test("a person identity cannot pass the pipeline gate", () => {
    expect(caller(person).status).toBe("refused");
  });

  const work = { purpose: "work", device: "d", deviceName: "box", workflows: ["flow"] };
  test.each([
    { name: "another organization's", claims: { ...person, organization: "other" } },
    { name: "a worker's, which has no role", claims: { ...Struct.omit(person, ["role"]), ...work } },
    { name: "a worker's that claims a role", claims: { ...person, ...work } },
    { name: "one that names a purpose alone", claims: { ...person, purpose: "work" } },
    { name: "one that names a device alone", claims: { ...person, device: "d" } },
    { name: "a role Jive never gives", claims: { ...person, role: "admin" } },
    { name: "no account", claims: { ...person, subject: "" } },
  ])("$name is refused", ({ claims }) => {
    expect(caller(claims).status).toBe("refused");
  });

  test("a GitHub token claiming a role is still only a job, and only if the gate lets it in", () => {
    const claiming = { ...job, role: "owner", organization: "jive-sh" };
    expect(caller(claiming)).toMatchObject({ caller: { kind: "job" } });
    expect(caller({ ...claiming, ref: "refs/heads/x" }).status).toBe("refused");
  });
});

describe("the issuers and claim names come from the organization's installed git host connectors", () => {
  const connector = { system: "host", name: "Host", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } };
  const installing = (identity: typeof connector) => [{ ...PLAIN, mount: "host", identity }, ...WITH_GITHUB];
  const { claims, ...addresses } = GITHUB_PIPELINE;

  test("a connector that is no git host adds none", () => {
    expect(pipelineIdentitiesOf(installing(connector))).toEqual([GITHUB_PIPELINE]);
  });

  test.each([
    { given: "none of it", pipelineIdentity: NULL },
    { given: "an address alone", pipelineIdentity: GITHUB_ACTIONS_ISSUER },
    { given: "no claims", pipelineIdentity: addresses },
    { given: "no issuer", pipelineIdentity: Struct.omit(GITHUB_PIPELINE, ["issuer"]) },
    { given: "no address of its keys", pipelineIdentity: Struct.omit(GITHUB_PIPELINE, ["jwksUrl"]) },
    ...Object.keys(claims).map((claim) => ({
      given: `no name for the claim ${claim}`,
      pipelineIdentity: { ...GITHUB_PIPELINE, claims: Object.fromEntries(Object.entries(claims).filter(([name]) => name !== claim)) },
    })),
    { given: "a claim's name that isn't text", pipelineIdentity: { ...GITHUB_PIPELINE, claims: { ...claims, repositoryOwnerId: 1 } } },
  ])("a git host connector that gives $given is refused, never passed over", ({ pipelineIdentity }) => {
    const installed = installing(Object.assign({ pipelineIdentity }, connector));
    expect(() => pipelineIdentitiesOf(installed)).toThrow("the connector host declares a pipelineIdentity this organization can't read");
  });

  test("an organization that installs no git host connector lets no job in", () => {
    expect(pipelineJobOf(Option.some(job), { ...expected, pipelineIdentities: [] })).toEqual({
      status: "refused",
      reason: "the call's token comes from no git host connector this organization installs",
    });
  });

  test("a connector naming its claims differently is read under its own names, with every check kept", () => {
    const renamed = {
      ...GITHUB_PIPELINE,
      issuer: "https://pipelines.example.test",
      claims: { ...GITHUB_PIPELINE.claims, repositoryId: "project_id", ref: "git_ref" },
    };
    const { repository_id, ref, ...rest } = job;
    const token = { ...rest, issuer: renamed.issuer, project_id: repository_id, git_ref: ref };
    const renamedGate = { ...expected, pipelineIdentities: [renamed] };
    expect(pipelineJobOf(Option.some(token), renamedGate)).toMatchObject({ status: "allowed", job: { repository: { id: repository_id } } });
    expect(pipelineJobOf(Option.some({ ...token, git_ref: "refs/heads/feature" }), renamedGate).status).toBe("refused");
    expect(gate(token).status).toBe("refused");
  });
});

describe("the organization deploy gate", () => {
  const expectedOrgDeploy: OrganizationDeployGateExpectation = { ...expected, maybeExpectedSourceRepositoryId: Option.some("42") };
  const orgDeployGate = (claims: Readonly<Record<string, unknown>>) => organizationDeployJobOf(Option.some(claims), expectedOrgDeploy);
  const siblingJob = {
    ...job,
    subject: "repo:jive-sh/sibling-repo:environment:Production",
    repository_id: "99",
    repository: "jive-sh/sibling-repo",
    workflow_ref: "jive-sh/sibling-repo/.github/workflows/pipeline.yml@refs/heads/main",
  };

  test("accepts a deploy job from the exact recorded infrastructure repository on main", () => {
    expect(orgDeployGate(job)).toEqual({
      status: "allowed",
      job: {
        repository: { id: "42", owner: "jive-sh", name: "jive-sh-organization" },
        environment: "Production",
        ref: "refs/heads/main",
        repositoryOwnerId: OWNER,
        workflowRef: job.workflow_ref,
        eventName: "push",
        jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
      },
    });
    expect(orgDeployGate({ ...job, event_name: "workflow_dispatch" }).status).toBe("allowed");
    expect(organizationDeployJobOf(Option.some(job), { ...expected, maybeExpectedSourceRepositoryId: Option.some(" 42 ") }).status).toBe("allowed");
  });

  test("refuses a sibling repository in the same GitHub owner while keeping pipelineJobOf and pipelineCiJobOf org-wide", () => {
    expect(pipelineJobOf(Option.some(siblingJob), expected)).toMatchObject({ status: "allowed", job: { repository: { id: "99", name: "sibling-repo" } } });
    expect(pipelineCiJobOf(Option.some(siblingJob), expected)).toMatchObject({ status: "allowed", job: { repository: { id: "99", name: "sibling-repo" } } });
    expect(orgDeployGate(siblingJob)).toEqual({
      status: "refused",
      reason: "jive-sh/sibling-repo (repository id 99) is not this organization's recorded infrastructure repository (42)",
    });
  });

  test.each([
    ...REFUSED_BY_BOTH,
    { name: "a pull request's run", claims: { ...job, event_name: "pull_request" }, reason: "a pull_request run may not call" },
    {
      name: "another branch",
      claims: { ...job, ref: "refs/heads/feature", workflow_ref: "jive-sh/jive-sh-organization/.github/workflows/pipeline.yml@refs/heads/feature" },
      reason: "only a job on the default branch",
    },
    { name: "a pull request's merge ref", claims: { ...job, ref: "refs/pull/7/merge" }, reason: "only a job on the default branch" },
    { name: "a job with no environment (a build job)", claims: Struct.omit(job, ["environment"]), reason: "only a deploy job may call" },
    { name: "a job whose environment is empty", claims: { ...job, environment: "" }, reason: "only a deploy job may call" },
  ])("refuses $name", ({ claims, reason }) => {
    expect(orgDeployGate(claims)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
  });

  test("fails closed when ORGANIZATION_SOURCE_REPOSITORY_ID is unset, blank, or non-numeric", () => {
    for (const maybeExpectedSourceRepositoryId of [
      Option.none(),
      Option.some(""),
      Option.some("   "),
      Option.some("0"),
      Option.some("042"),
      Option.some("4 2"),
      Option.some("jive-sh/jive-sh-organization"),
    ]) {
      expect(organizationDeployJobOf(Option.some(job), { ...expected, maybeExpectedSourceRepositoryId })).toEqual({
        status: "refused",
        reason: expect.stringContaining(SOURCE_REPOSITORY_ID_VARIABLE),
      });
    }
  });

  test("fails closed when the owner id or identity is missing", () => {
    expect(organizationDeployJobOf(Option.none(), expectedOrgDeploy).status).toBe("refused");
    expect(organizationDeployJobOf(Option.some(job), { ...expectedOrgDeploy, maybeGithubOwnerId: Option.none() })).toEqual({
      status: "refused",
      reason: expect.stringContaining("knows no GitHub owner"),
    });
  });

  test("enforces the recorded repository id through connector-declared claim names", () => {
    const renamed = {
      ...GITHUB_PIPELINE,
      issuer: "https://pipelines.example.test",
      claims: { ...GITHUB_PIPELINE.claims, repositoryId: "project_id", ref: "git_ref" },
    };
    const { repository_id, ref, ...rest } = job;
    const token = { ...rest, issuer: renamed.issuer, project_id: repository_id, git_ref: ref };
    const renamedExpected: OrganizationDeployGateExpectation = { ...expectedOrgDeploy, pipelineIdentities: [renamed] };
    expect(organizationDeployJobOf(Option.some(token), renamedExpected)).toMatchObject({ status: "allowed", job: { repository: { id: repository_id } } });
    expect(organizationDeployJobOf(Option.some({ ...token, project_id: "99" }), renamedExpected)).toEqual({
      status: "refused",
      reason: expect.stringContaining("recorded infrastructure repository (42)"),
    });
  });
});

describe("sourceRepositoryIdOfServer", () => {
  const maybeSourceRepoBefore = Option.fromUndefinedOr(process.env[SOURCE_REPOSITORY_ID_VARIABLE]);
  afterEach(() => {
    if (Option.isSome(maybeSourceRepoBefore)) process.env[SOURCE_REPOSITORY_ID_VARIABLE] = maybeSourceRepoBefore.value;
    else Reflect.deleteProperty(process.env, SOURCE_REPOSITORY_ID_VARIABLE);
  });

  test("trims and returns a positive numeric repository id", () => {
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "42";
    expect(sourceRepositoryIdOfServer()).toEqual(Option.some("42"));
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "  42 \n";
    expect(sourceRepositoryIdOfServer()).toEqual(Option.some("42"));
  });

  test("returns none when unset, blank, or non-numeric", () => {
    Reflect.deleteProperty(process.env, SOURCE_REPOSITORY_ID_VARIABLE);
    expect(sourceRepositoryIdOfServer()).toEqual(Option.none());
    for (const value of ["", "   ", "0", "042", "4 2", "jive-sh/jive-sh-organization", "-42"]) {
      process.env[SOURCE_REPOSITORY_ID_VARIABLE] = value;
      expect(sourceRepositoryIdOfServer()).toEqual(Option.none());
    }
  });
});
