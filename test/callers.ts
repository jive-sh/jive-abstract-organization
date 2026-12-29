import { Option, Schema, Struct } from "effect";
import { JOB_TOKEN_MAX_AGE_MS } from "../app/ci-gate/claims";
import { GITHUB_ACTIONS_ISSUER } from "./github-pipeline";
import { SYNCED_CALLER_DEFAULTS, syncedCaller } from "./synced-session-fixture";

/** Who may call an organization's server, and everyone who may not. */
export const ORGANIZATION = "jive-sh";
export const GITHUB_OWNER_ID = "1001";
/** What Convex and JSON send for nothing. */
export const NULL = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))("null");
/** What an answer's headers say, each empty where the answer has none of that name. */
export const headersOf = (response: Response, ...names: ReadonlyArray<string>) =>
  names.map((name) => Option.getOrElse(Option.fromNullOr(response.headers.get(name)), () => ""));

export const owner = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-owner",
  organization: ORGANIZATION,
  isAdmin: true,
});
export const otherOwner = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-owner-2",
  organization: ORGANIZATION,
  isAdmin: true,
});
export const member = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "account-member",
  organization: ORGANIZATION,
  isAdmin: false,
});
const legacyWorker = {
  issuer: "https://api.jive.sh",
  subject: "device-1",
  organization: ORGANIZATION,
  purpose: "work",
  device: "device-1",
  deviceName: "laptop",
  workflows: ["reviewing"],
};

const nowInSeconds = () => Math.floor(Date.now() / 1000);
export const deployJob = {
  issuer: GITHUB_ACTIONS_ISSUER,
  subject: "repo:jive-sh/jive:environment:Production",
  repository_id: "42",
  repository_owner_id: GITHUB_OWNER_ID,
  repository: "jive-sh/jive",
  workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: nowInSeconds() - 30,
};
/** A job of the shared pipeline that deploys nothing. */
export const buildJob = Struct.omit(deployJob, ["environment"]);
export const pullRequestJob = {
  ...buildJob,
  event_name: "pull_request",
  ref: "refs/pull/12/merge",
  workflow_ref: "jive-sh/jive/.github/workflows/pipeline.yml@refs/pull/12/merge",
};
/** The jobs of the shared pipeline: none of them manages anything. */
export const JOBS: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "a deploy job", maybeIdentity: Option.some(deployJob) },
  { name: "a build job", maybeIdentity: Option.some(buildJob) },
  { name: "a pull request's job", maybeIdentity: Option.some(pullRequestJob) },
];
/** Every caller that is neither a person of the organization nor a job of its shared pipeline, and the call with no token at all. */
export const STRANGERS: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "a call with no token", maybeIdentity: Option.none() },
  ...[
    {
      name: "an owner of another organization",
      identity: syncedCaller({
        ...SYNCED_CALLER_DEFAULTS,
        accountId: "account-owner",
        organization: "other-org",
        isAdmin: true,
      }),
    },
    {
      name: "a legacy Jive JWT",
      identity: {
        issuer: "https://api.jive.sh",
        subject: "account-owner",
        organization: ORGANIZATION,
        role: "owner",
      },
    },
    { name: "a worker", identity: legacyWorker },
    {
      name: "a job of another owner's repository",
      identity: {
        ...buildJob,
        repository_owner_id: "9999",
        repository: "evil/repo",
      },
    },
    {
      name: "a pull_request_target job",
      identity: { ...buildJob, event_name: "pull_request_target" },
    },
    {
      name: "a scheduled job",
      identity: { ...buildJob, event_name: "schedule" },
    },
    {
      name: "a job on a runner of its own",
      identity: { ...buildJob, runner_environment: "self-hosted" },
    },
    {
      name: "a job of another shared workflow",
      identity: {
        ...buildJob,
        job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/evil",
      },
    },
    {
      name: "a job of another workflow file",
      identity: {
        ...buildJob,
        workflow_ref: "jive-sh/jive/.github/workflows/other.yml@refs/heads/main",
      },
    },
    {
      name: "a job whose token is over an hour old",
      identity: {
        ...buildJob,
        iat: nowInSeconds() - JOB_TOKEN_MAX_AGE_MS / 1000 - 10,
      },
    },
    {
      name: "a pull request's job on a branch",
      identity: { ...pullRequestJob, ref: "refs/heads/main" },
    },
  ].map(({ name, identity }) => ({
    name,
    maybeIdentity: Option.some(identity),
  })),
];
