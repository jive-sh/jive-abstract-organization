import { Array, Option, Predicate, String } from "effect";
import type { GitHostPipelineIdentity } from "jive-resource-provider-git-host";
import { GITHUB_OWNER_ID_VARIABLE } from "../../src/shared/organization-ci";
import { SOURCE_REPOSITORY_ID_VARIABLE } from "../../src/shared/source-repository";
import type { InstalledConnector } from "../connectors/inventory";

/**
 * THE CI GATE: which pipeline jobs may call this organization's server, decided from the job's own OIDC token, which the
 * HTTP entry point checks against the keys and issuer of one of the organization's installed git host connectors (its
 * `pipelineIdentity`), this organization's audience and the token's expiry. Which claim holds each fact the gate checks is
 * that connector's to say, never this file's. These are the checks Jive's server makes before it hands a deploy job a connector's
 * credential (`pipelineCaller.ts`, `connectorPermissions.ts` and `pipelineSessions.ts` in jive-sh/server), here against
 * this organization's own GitHub owner instead of Jive's repository registry.
 */

/** How one git host connector identifies its pipeline jobs: its tokens' issuer, its keys and its claim names. */
export type PipelineIdentity = GitHostPipelineIdentity;

/** Every claim a pipeline identity names. A record, so that one added to the type doesn't compile until it is added here. */
const PIPELINE_CLAIMS = Object.keys({
  repository: true,
  repositoryId: true,
  repositoryOwnerId: true,
  workflowRef: true,
  jobWorkflowRef: true,
  ref: true,
  refProtected: true,
  eventName: true,
  runnerEnvironment: true,
  environment: true,
} satisfies Record<keyof PipelineIdentity["claims"], true>);

const isPipelineIdentity = (value: unknown): value is PipelineIdentity => {
  if (!Predicate.isObject(value) || !Predicate.isString(value["issuer"]) || !Predicate.isString(value["jwksUrl"])) return false;
  const claims = value["claims"];
  return Predicate.isObject(claims) && PIPELINE_CLAIMS.every((claim) => Predicate.isString(claims[claim]));
};

/**
 * The pipeline identities of the organization's installed git host connectors, the only issuers its gate trusts. A
 * connector's `pipelineIdentity` that isn't one is refused, which stops the deploy: passed over, it would leave a git
 * host whose jobs the gate turns away with no word of why.
 */
export const pipelineIdentitiesOf = (installed: ReadonlyArray<InstalledConnector>): ReadonlyArray<PipelineIdentity> =>
  installed.flatMap(({ mount, identity }) => {
    if (!Predicate.hasProperty(identity, "pipelineIdentity")) return [];
    if (!isPipelineIdentity(identity.pipelineIdentity)) {
      throw new Error(
        `the connector ${mount} declares a pipelineIdentity this organization can't read: it needs an issuer, a jwksUrl and the claims ${PIPELINE_CLAIMS.join(", ")}`,
      );
    }
    return [identity.pipelineIdentity];
  });

/** The only workflow file of a repository that may call: every Jive package's pipeline is this one. */
export const PIPELINE_WORKFLOW_FILE = "pipeline.yml";

/** Jive's shared pipeline as it is released, from jive-sh/jive's `main`: a job's steps come only from it. */
export const SHARED_PIPELINE_WORKFLOW_REF = "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main";

/** The default branch by Jive's convention; the ID token names no default branch, so another is refused, never guessed. */
export const DEFAULT_BRANCH_REF = "refs/heads/main";

/**
 * How long after GitHub issued it a job's token still opens anything: what a pipeline session on Jive's server lasts
 * (`PIPELINE_SESSION_MS`). GitHub's own expiry may end it sooner; a job asks for a fresh token.
 */
export const JOB_TOKEN_MAX_AGE_MS = 60 * 60 * 1000;

export { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../../src/shared/organization-ci";
export { SOURCE_REPOSITORY_ID_VARIABLE } from "../../src/shared/source-repository";

/** A job the gate let in: the repository it runs for, as GitHub's immutable ids name it, and its own claims. */
export interface PipelineJob {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly repositoryOwnerId: string;
  readonly workflowRef: string;
  /** The GitHub Actions environment the job runs in: only a deploy job has one. */
  readonly environment: string;
  readonly ref: string;
  readonly eventName: "push" | "workflow_dispatch";
  readonly jobWorkflowRef: string;
}

/** A narrow shared-pipeline CI job (context, build, deploy, or same-repo pull_request), distinct from deploy jobs. */
export interface PipelineCiJob {
  readonly repository: { readonly id: string; readonly owner: string; readonly name: string };
  readonly repositoryOwnerId: string;
  readonly workflowRef: string;
  readonly ref: string;
  readonly eventName: "push" | "workflow_dispatch" | "pull_request";
  readonly jobWorkflowRef: string;
  /** None for a job that runs in no GitHub Actions environment, as a build job does. */
  readonly maybeEnvironment: Option.Option<string>;
}

/** What the gate decides against: this organization's own GitHub owner and installed git hosts, and the time now. */
export interface GateExpectation {
  /** Unset until the organization's first deploy, which sets it; until then no job is let in. */
  readonly maybeGithubOwnerId: Option.Option<string>;
  readonly now: number;
  readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>;
}

/** A deploy job of this organization's recorded infrastructure repository, admitted by `organizationDeployJobOf`. */
export type OrganizationDeployJob = PipelineJob;

/**
 * What the organization deploy gate decides against: everything `GateExpectation` checks, plus the immutable id of the
 * single recorded `infrastructureRepository` allowed to deploy this organization's server.
 */
export interface OrganizationDeployGateExpectation extends GateExpectation {
  /** Unset until the organization's deploy records it; until then no organization deploy job is let in. */
  readonly maybeExpectedSourceRepositoryId: Option.Option<string>;
}

type Refused = { readonly status: "refused"; readonly reason: string };
type Gate<Job> = { readonly status: "allowed"; readonly job: Job } | Refused;
export type GateAnswer = Gate<PipelineJob>;
export type CiGateAnswer = Gate<PipelineCiJob>;
export type OrganizationDeployGateAnswer = Gate<OrganizationDeployJob>;
type JobClaims = Omit<PipelineJob, "environment">;

/** The claims of a verified token, by name, or none for a call that carries no token. */
type MaybeClaims = Option.Option<Readonly<Record<string, unknown>>>;

const refused = (reason: string): Refused => ({ status: "refused", reason });

const textOf = Option.liftPredicate((value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 400);

/** `owner/repo/.github/workflows/pipeline.yml@refs/heads/main` → `pipeline.yml`. */
const workflowFileOf = (workflowRef: string): Option.Option<string> =>
  Option.map(String.match(/(?<=^[^/]+\/[^/]+\/\.github\/workflows\/)[^@/]+(?=@)/)(workflowRef), ([file]) => file);

const PULL_REQUEST_MERGE_REF = /^refs\/pull\/[1-9][0-9]*\/merge$/;
const BRANCH_REF = /^refs\/heads\/[^\s]+$/;
const POSITIVE_NUMERIC_ID = /^[1-9][0-9]*$/;
const validSourceRepositoryId = (value: string): Option.Option<string> => Option.filter(Option.some(value.trim()), (id) => POSITIVE_NUMERIC_ID.test(id));

/** The GitHub owner whose repositories are this organization's, as its deploy set it on this server. */
export const githubOwnerIdOfServer = (): Option.Option<string> => Option.fromUndefinedOr(process.env[GITHUB_OWNER_ID_VARIABLE]);

/** The organization's own recorded infrastructure repository (its immutable GitHub id), as its deploy set it on this server. */
export const sourceRepositoryIdOfServer = (): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(process.env[SOURCE_REPOSITORY_ID_VARIABLE]), validSourceRepositoryId);

/** Runner, owner, workflow, shared-pipeline, and token-age checks common to all shared-pipeline CI gates. */
const sharedPipelineClaimsOf = (
  maybeIdentity: MaybeClaims,
  expected: GateExpectation,
): Gate<Omit<PipelineCiJob, "eventName"> & { readonly eventName: string }> => {
  if (Option.isNone(maybeIdentity)) return refused("the call carries no pipeline token for this organization");
  const identity = maybeIdentity.value;
  const maybePipelineIdentity = Array.findFirst(expected.pipelineIdentities, ({ issuer }) => issuer === identity["issuer"]);
  if (Option.isNone(maybePipelineIdentity)) return refused("the call's token comes from no git host connector this organization installs");
  const { claims } = maybePipelineIdentity.value;
  const textClaim = (meaning: keyof PipelineIdentity["claims"]) => textOf(identity[claims[meaning]]);
  const maybeOwnOwnerId = Option.filter(expected.maybeGithubOwnerId, (id) => /^[0-9]+$/.test(id));
  if (Option.isNone(maybeOwnOwnerId)) {
    return refused(`this server knows no GitHub owner of its repositories yet (${GITHUB_OWNER_ID_VARIABLE}); the organization's deploy sets it`);
  }
  const maybeClaims = Option.all({
    repositoryId: textClaim("repositoryId"),
    ownerId: textClaim("repositoryOwnerId"),
    repository: textClaim("repository"),
    workflowRef: textClaim("workflowRef"),
    jobWorkflowRef: textClaim("jobWorkflowRef"),
    ref: textClaim("ref"),
    eventName: textClaim("eventName"),
    runner: textClaim("runnerEnvironment"),
  });
  if (Option.isNone(maybeClaims)) return refused("the caller is not a GitHub Actions job the gate can identify");
  const { repositoryId, ownerId, repository, workflowRef, jobWorkflowRef, ref, eventName, runner } = maybeClaims.value;
  const separator = repository.indexOf("/");
  const owner = repository.slice(0, separator);
  const name = repository.slice(separator + 1);
  if (separator <= 0 || name === "" || name.includes("/")) return refused(`the token's repository claim "${repository}" is not owner/name`);
  if (ownerId !== maybeOwnOwnerId.value) return refused(`${owner}/${name} is not a repository of this organization's GitHub owner`);
  if (!Option.contains(workflowFileOf(workflowRef), PIPELINE_WORKFLOW_FILE))
    return refused(`only .github/workflows/${PIPELINE_WORKFLOW_FILE} may call; this job runs ${workflowRef}`);
  if (runner !== "github-hosted") return refused("the job runs on a self-hosted runner; only GitHub-hosted runners may call");
  if (jobWorkflowRef !== SHARED_PIPELINE_WORKFLOW_REF)
    return refused(`only a job of Jive's shared pipeline, ${SHARED_PIPELINE_WORKFLOW_REF}, may call; this job runs ${jobWorkflowRef}`);
  const issuedAt = identity["iat"];
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt) || expected.now - issuedAt * 1000 > JOB_TOKEN_MAX_AGE_MS) {
    return refused("the job's token was issued over an hour ago; ask GitHub for a fresh one");
  }
  return {
    status: "allowed",
    job: {
      repository: { id: repositoryId, owner, name },
      repositoryOwnerId: ownerId,
      workflowRef,
      ref,
      eventName,
      jobWorkflowRef,
      maybeEnvironment: textClaim("environment"),
    },
  };
};

/** Runner, owner, workflow, branch and token-age checks shared by the deploy and preparation routes. */
const pipelineClaimsOf = (maybeIdentity: MaybeClaims, expected: GateExpectation): Gate<JobClaims & Pick<PipelineCiJob, "maybeEnvironment">> => {
  const gate = sharedPipelineClaimsOf(maybeIdentity, expected);
  if (gate.status === "refused") return gate;
  const { ref, eventName } = gate.job;
  if (eventName !== "push" && eventName !== "workflow_dispatch") return refused(`a ${eventName} run may not call; only push and workflow_dispatch may`);
  if (ref !== DEFAULT_BRANCH_REF) return refused(`only a job on the default branch, ${DEFAULT_BRANCH_REF}, may call; this job runs on ${ref}`);
  return { status: "allowed", job: { ...gate.job, eventName } };
};

/** Normal CI routes admit only a job running in a GitHub Actions environment. */
export const pipelineJobOf = (maybeIdentity: MaybeClaims, expected: GateExpectation): GateAnswer => {
  const gate = pipelineClaimsOf(maybeIdentity, expected);
  if (gate.status === "refused") return gate;
  const { maybeEnvironment, ...job } = gate.job;
  if (Option.isNone(maybeEnvironment)) return refused("the job runs in no GitHub Actions environment; only a deploy job may call");
  return { status: "allowed", job: { ...job, environment: maybeEnvironment.value } };
};

/**
 * Dedicated organization deploy gate: layers on top of `pipelineJobOf` (keeping `pipelineJobOf` and `pipelineCiJobOf`
 * org-wide for sibling repositories) and additionally requires the job's verified immutable repository id to match
 * this server's recorded `infrastructureRepository` id (`ORGANIZATION_SOURCE_REPOSITORY_ID`). Fails closed when the
 * expected repository id is unset, blank, or non-numeric.
 */
export const organizationDeployJobOf = (maybeIdentity: MaybeClaims, expected: OrganizationDeployGateExpectation): OrganizationDeployGateAnswer => {
  const gate = pipelineJobOf(maybeIdentity, expected);
  if (gate.status === "refused") return gate;
  const maybeSourceRepositoryId = Option.flatMap(expected.maybeExpectedSourceRepositoryId, validSourceRepositoryId);
  if (Option.isNone(maybeSourceRepositoryId)) {
    return refused(`this server knows no recorded infrastructure repository id yet (${SOURCE_REPOSITORY_ID_VARIABLE}); the organization's deploy sets it`);
  }
  const { repository } = gate.job;
  if (repository.id !== maybeSourceRepositoryId.value) {
    return refused(
      `${repository.owner}/${repository.name} (repository id ${repository.id}) is not this organization's recorded infrastructure repository (${maybeSourceRepositoryId.value})`,
    );
  }
  return gate;
};

/**
 * Narrow CI gate for non-deploy shared-pipeline jobs (`context`, `build`, and same-repo `pull_request` runs):
 * requires the same git-host issuer, organization owner, `pipeline.yml`, `SHARED_PIPELINE_WORKFLOW_REF`, GitHub-hosted
 * runner, and 1-hour `iat` age cap as `pipelineJobOf`, while refusing `pull_request_target` and `schedule` (GitHub
 * omits `id-token: write` for fork `pull_request` runs). Callers admitted here receive a separate `ci-job:<repoId>`
 * holder and never reach deploy-only `repository:<repoId>` grants.
 */
export const pipelineCiJobOf = (maybeIdentity: MaybeClaims, expected: GateExpectation): CiGateAnswer => {
  const gate = sharedPipelineClaimsOf(maybeIdentity, expected);
  if (gate.status === "refused") return gate;
  const { ref, eventName } = gate.job;
  if (eventName !== "push" && eventName !== "workflow_dispatch" && eventName !== "pull_request") {
    return refused(`a ${eventName} run may not call; only push, workflow_dispatch and pull_request may`);
  }
  if (eventName === "pull_request") {
    if (!PULL_REQUEST_MERGE_REF.test(ref)) return refused(`a pull_request job must run on a pull request merge ref; this job runs on ${ref}`);
  } else if (!BRANCH_REF.test(ref)) {
    return refused(`a ${eventName} job must run on a branch ref; this job runs on ${ref}`);
  }
  return { status: "allowed", job: { ...gate.job, eventName } };
};

/** The lock callback is a preparation step in a dispatch. The callback separately checks its bound run. */
export const lockPreparationJobOf = (maybeIdentity: MaybeClaims, expected: GateExpectation): Gate<JobClaims> => {
  const gate = pipelineClaimsOf(maybeIdentity, expected);
  if (gate.status === "refused") return gate;
  if (gate.job.eventName !== "workflow_dispatch") return refused("only a workflow_dispatch run may return a prepared lock");
  return gate;
};

/** The holder a deploy job's grants name: its repository, by GitHub's immutable id, since a name can be reused. */
export const jobHolder = (job: PipelineJob): string => `repository:${job.repository.id}`;

/** The separate, narrower holder for non-deploy shared-pipeline CI jobs (`context`, `build`, same-repo `pull_request`). */
export const ciJobHolder = (job: PipelineCiJob): string => `ci-job:${job.repository.id}`;
