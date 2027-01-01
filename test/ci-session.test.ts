import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { DEFAULT_BRANCH_REF, JOB_TOKEN_MAX_AGE_MS, SHARED_PIPELINE_WORKFLOW_REF, type PipelineCiJob, type PipelineJob } from "../app/ci-gate/claims";
import { CI_SESSION_PREFIX, isCiSessionToken, mintCiSessionToken, verifyCiSessionToken } from "../app/session-sync/ci-session";

const ORGANIZATION = "jive-sh";
const OWNER_ID = "1001";
const maybeSecret = Option.some("test-hmac-secret-material-for-ci-sessions");
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

const deployJob: PipelineJob = {
  repository: { id: "42", owner: "jive-sh", name: "jive" },
  repositoryOwnerId: OWNER_ID,
  workflowRef: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
  jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF,
  ref: DEFAULT_BRANCH_REF,
  eventName: "push",
  environment: "Production",
};

const prJob: PipelineCiJob = {
  repository: { id: "42", owner: "jive-sh", name: "jive" },
  repositoryOwnerId: OWNER_ID,
  workflowRef: "jive-sh/jive/.github/workflows/pipeline.yml@refs/pull/19/merge",
  jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF,
  ref: "refs/pull/19/merge",
  eventName: "pull_request",
  maybeEnvironment: Option.none(),
};

describe("stateless CI session tokens (mintCiSessionToken / verifyCiSessionToken)", () => {
  test("mints and verifies a deploy job token with strict expiry capping", async () => {
    const minted = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: deployJob,
      oidcExpSeconds: Math.floor(NOW / 1000) + 7200,
      oidcIatSeconds: Math.floor(NOW / 1000) - 120,
      now: NOW,
      maybeSecret,
    });
    expect(minted.status).toBe("authenticated");
    if (minted.status !== "authenticated") throw new Error("expected authenticated");
    expect(isCiSessionToken(minted.sessionToken)).toBe(true);
    expect(minted.sessionToken.startsWith(CI_SESSION_PREFIX)).toBe(true);
    expect(minted.kind).toBe("job");
    expect(minted.holder).toBe("repository:42");
    expect(minted.expiresAt).toBe(NOW - 120_000 + JOB_TOKEN_MAX_AGE_MS);

    const verified = await verifyCiSessionToken({
      organization: ORGANIZATION,
      token: minted.sessionToken,
      maybeGithubOwnerId: Option.some(OWNER_ID),
      now: NOW + 1000,
      maybeSecret,
    });
    expect(verified).toEqual({
      status: "allowed",
      kind: "job",
      holder: "repository:42",
      job: deployJob,
      expiresAt: minted.expiresAt,
    });
  });

  test("mints and verifies a narrow pull_request ci-job token", async () => {
    const minted = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "ci-job",
      job: prJob,
      oidcExpSeconds: Math.floor(NOW / 1000) + 300,
      oidcIatSeconds: Math.floor(NOW / 1000) - 10,
      now: NOW,
      maybeSecret,
    });
    expect(minted.status).toBe("authenticated");
    if (minted.status !== "authenticated") throw new Error("expected authenticated");
    expect(minted.kind).toBe("ci-job");
    expect(minted.holder).toBe("ci-job:42");
    expect(minted.expiresAt).toBe(NOW + 300_000);

    const verified = await verifyCiSessionToken({
      organization: ORGANIZATION,
      token: minted.sessionToken,
      maybeGithubOwnerId: Option.some(OWNER_ID),
      now: NOW + 1000,
      maybeSecret,
    });
    expect(verified).toEqual({
      status: "allowed",
      kind: "ci-job",
      holder: "ci-job:42",
      job: prJob,
      expiresAt: minted.expiresAt,
    });
  });

  test("refuses expired OIDC tokens and missing signing secret at mint time", async () => {
    expect(
      await mintCiSessionToken({
        organization: ORGANIZATION,
        kind: "job",
        job: deployJob,
        oidcExpSeconds: Math.floor(NOW / 1000) - 1,
        oidcIatSeconds: Math.floor(NOW / 1000) - 60,
        now: NOW,
        maybeSecret,
      }),
    ).toEqual({ status: "refused", reason: "The job's OIDC token has already expired.", httpStatus: 403 });

    expect(
      await mintCiSessionToken({
        organization: ORGANIZATION,
        kind: "job",
        job: deployJob,
        oidcExpSeconds: Math.floor(NOW / 1000) + 300,
        oidcIatSeconds: Math.floor(NOW / 1000),
        now: NOW,
        maybeSecret: Option.none(),
      }),
    ).toMatchObject({ status: "refused", httpStatus: 503 });
  });

  test("refuses tampered MAC, cross-org replay, wrong owner ID, expired session, wrong secret, and non-CI tokens", async () => {
    const minted = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: deployJob,
      oidcExpSeconds: Math.floor(NOW / 1000) + 300,
      oidcIatSeconds: Math.floor(NOW / 1000),
      now: NOW,
      maybeSecret,
    });
    if (minted.status !== "authenticated") throw new Error("expected authenticated");
    const token = minted.sessionToken;

    const cases = [
      { organization: "other-org", token, maybeGithubOwnerId: Option.some(OWNER_ID), now: NOW, maybeSecret },
      { organization: ORGANIZATION, token, maybeGithubOwnerId: Option.some("9999"), now: NOW, maybeSecret },
      { organization: ORGANIZATION, token, maybeGithubOwnerId: Option.none(), now: NOW, maybeSecret },
      { organization: ORGANIZATION, token, maybeGithubOwnerId: Option.some(OWNER_ID), now: minted.expiresAt, maybeSecret },
      { organization: ORGANIZATION, token, maybeGithubOwnerId: Option.some(OWNER_ID), now: NOW, maybeSecret: Option.some("different-secret") },
      {
        organization: ORGANIZATION,
        token: `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`,
        maybeGithubOwnerId: Option.some(OWNER_ID),
        now: NOW,
        maybeSecret,
      },
      { organization: ORGANIZATION, token: "jive_org_human_token_not_ci", maybeGithubOwnerId: Option.some(OWNER_ID), now: NOW, maybeSecret },
    ];
    for (const input of cases) {
      expect((await verifyCiSessionToken(input)).status).toBe("refused");
    }
  });
});
