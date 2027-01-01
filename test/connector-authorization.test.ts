import { describe, expect, test } from "bun:test";
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Result } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import type { PipelineCiJob, PipelineJob } from "../app/ci-gate/claims";
import {
  authorizeConnectorAction,
  authorizeConnectorIssue,
  evaluateResourceGrantChecks,
  evaluateWorkflowGrantChecks,
  extractPermissionChecks,
  isBuiltInCiTelemetryIngest,
  organizationAuthz,
  resolveDeclaredImmutableId,
  resolveImmutableId,
  type ConnectorActionSchema,
} from "../app/connectors/authorization";
import type { CliCaller } from "../app/connectors/cli-caller";
import {
  ADMIN_TEAM,
  CONNECTOR_SPEC_DEFAULTS,
  REPOSITORY_GRANTS_DEFAULTS,
  TEAM_DEFAULTS,
  connector,
  connectorResourceGrant,
  createOrganizationAuthzPolicy,
  createTeamPolicy,
  defineRepositoryGrants,
  defineTeam,
  defineWorkflowGrants,
  orgPermissions,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  teamFunctions,
  teamTables,
} from "../app/index";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";
const GITHUB = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity });
const GIT = resourceProvider(gitHost);

const REPO_SCHEMA: ConnectorActionSchema = {
  provider: "git-host",
  name: "repository",
  module: "repositories",
  requires: { create: "write", get: "read", list: "read", update: "administer", remove: "administer" },
  createTakesOwner: false,
  maybeIdParts: Option.some(["organization", "name"]),
  operations: [
    {
      name: "mergePullRequest",
      requires: "write",
      maybeAuthorizeAt: Option.none(),
      maybeExecution: Option.none(),
      ownerTarget: "none",
      idArguments: [{ argument: "fork", resourceType: "repository", permission: "read" }],
    },
    {
      name: "createDeployment",
      requires: "deploy",
      maybeAuthorizeAt: Option.some("createdIn"),
      maybeExecution: Option.none(),
      ownerTarget: "none",
      idArguments: [],
    },
  ],
};

const METRIC_SCHEMA: ConnectorActionSchema = {
  provider: "observability",
  name: "metric",
  module: "metrics",
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  createTakesOwner: false,
  maybeIdParts: Option.none(),
  operations: [
    {
      name: "ingestBatch",
      requires: "ingest",
      maybeAuthorizeAt: Option.some("createdIn"),
      maybeExecution: Option.none(),
      ownerTarget: "none",
      idArguments: [],
    },
  ],
};

const deployJob: PipelineJob = {
  repository: { id: "101", owner: "acme", name: "app" },
  repositoryOwnerId: "9001",
  workflowRef: "acme/app/.github/workflows/pipeline.yml@refs/heads/main",
  jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  eventName: "push",
  environment: "Production",
};

const ciJob: PipelineCiJob = {
  repository: { id: "101", owner: "acme", name: "app" },
  repositoryOwnerId: "9001",
  workflowRef: "acme/app/.github/workflows/pipeline.yml@refs/pull/7/merge",
  jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/pull/7/merge",
  eventName: "pull_request",
  maybeEnvironment: Option.none(),
};

const deployCaller: Extract<CliCaller, { readonly kind: "job" }> = {
  kind: "job",
  holder: "repository:101",
  job: deployJob,
};

const narrowCiCaller: Extract<CliCaller, { readonly kind: "ci-job" }> = {
  kind: "ci-job",
  holder: "ci-job:101",
  job: ciJob,
};

const personCaller = (account: string): Extract<CliCaller, { readonly kind: "person" }> => ({
  kind: "person",
  holder: `account:${account}`,
  account,
  sessionId: `sess-${account}`,
  maybeDeviceId: Option.none(),
  maybeDeviceName: Option.none(),
});

describe("extractPermissionChecks", () => {
  test("extracts wildcard-only for list, idParts/parent for create, dual rename checks for update, named-only for createdIn, and idArguments", () => {
    expect(extractPermissionChecks(REPO_SCHEMA, "list", {})).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "read",
          instance: "*",
          maybeParentInstance: Option.none(),
          matchMode: "wildcard-only",
          maybeArgKey: Option.none(),
        },
      ]),
    );

    expect(extractPermissionChecks(REPO_SCHEMA, "list", { parent: { organization: "acme" } })).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "read",
          instance: "acme",
          maybeParentInstance: Option.none(),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.none(),
        },
      ]),
    );

    expect(extractPermissionChecks(REPO_SCHEMA, "create", { spec: { organization: "acme", name: "new-repo" } })).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "write",
          instance: "acme/new-repo",
          maybeParentInstance: Option.some("acme"),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.none(),
        },
      ]),
    );

    expect(extractPermissionChecks(REPO_SCHEMA, "create", {})).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "write",
          instance: "*",
          maybeParentInstance: Option.none(),
          matchMode: "wildcard-only",
          maybeArgKey: Option.none(),
        },
      ]),
    );

    expect(extractPermissionChecks(REPO_SCHEMA, "update", { id: "acme/app", changes: { id: "acme/app-renamed" } })).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "administer",
          instance: "acme/app",
          maybeParentInstance: Option.none(),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.some("id"),
        },
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "administer",
          instance: "acme/app-renamed",
          maybeParentInstance: Option.none(),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.none(),
        },
      ]),
    );

    expect(extractPermissionChecks(REPO_SCHEMA, "createDeployment", { id: "acme/app" })).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "deploy",
          instance: "acme/app",
          maybeParentInstance: Option.none(),
          matchMode: "named-only",
          maybeArgKey: Option.some("id"),
        },
      ]),
    );

    expect(extractPermissionChecks(REPO_SCHEMA, "mergePullRequest", { id: "acme/app", fork: "acme/fork" })).toEqual(
      Result.succeed([
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "write",
          instance: "acme/app",
          maybeParentInstance: Option.none(),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.some("id"),
        },
        {
          provider: "git-host",
          resourceType: "repository",
          permission: "read",
          instance: "acme/fork",
          maybeParentInstance: Option.none(),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.some("fork"),
        },
      ]),
    );
  });

  test("fails closed on undeclared actions, missing ids, invalid idArguments, and empty permissions", () => {
    expect(Result.isFailure(extractPermissionChecks(REPO_SCHEMA, "unknownOp", { id: "acme/app" }))).toBe(true);
    expect(Result.isFailure(extractPermissionChecks(REPO_SCHEMA, "get", {}))).toBe(true);
    expect(Result.isFailure(extractPermissionChecks(REPO_SCHEMA, "get", { id: "   " }))).toBe(true);
    expect(Result.isFailure(extractPermissionChecks(REPO_SCHEMA, "mergePullRequest", { id: "acme/app", fork: 42 }))).toBe(true);
    const emptyPermSchema: ConnectorActionSchema = { ...REPO_SCHEMA, requires: { ...REPO_SCHEMA.requires, get: "" } };
    expect(Result.isFailure(extractPermissionChecks(emptyPermSchema, "get", { id: "acme/app" }))).toBe(true);
  });

  test("authorizes parent-scoped create and list (e.g. compute.worker pool grant) without granting cross-pool or child get/remove", () => {
    const workerSchema: ConnectorActionSchema = {
      provider: "compute",
      name: "worker",
      module: "workers",
      requires: { create: "run", get: "run", list: "administer", update: "administer", remove: "run" },
      createTakesOwner: false,
      operations: [],
      maybeIdParts: Option.some(["pool", "name"]),
    };
    const poolGrant = connectorResourceGrant({
      connector: GITHUB,
      provider: "compute",
      resourceType: "worker",
      module: "workers",
      instance: "renovate",
      maybeImmutableId: Option.none(),
      permissions: ["run", "administer"],
    });

    const createInPool = Result.getOrThrow(extractPermissionChecks(workerSchema, "create", { spec: { pool: "renovate", name: "runner" } }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:operators",
        declaredResources: [],
        grants: [{ source: "team:operators", grant: poolGrant }],
        connectorMount: "github",
        checks: createInPool,
        args: { spec: { pool: "renovate", name: "runner" } },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("allowed");

    const createOtherPool = Result.getOrThrow(extractPermissionChecks(workerSchema, "create", { spec: { pool: "other", name: "runner" } }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:operators",
        declaredResources: [],
        grants: [{ source: "team:operators", grant: poolGrant }],
        connectorMount: "github",
        checks: createOtherPool,
        args: { spec: { pool: "other", name: "runner" } },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");

    const listInPool = Result.getOrThrow(extractPermissionChecks(workerSchema, "list", { parent: { pool: "renovate" } }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:operators",
        declaredResources: [],
        grants: [{ source: "team:operators", grant: poolGrant }],
        connectorMount: "github",
        checks: listInPool,
        args: { parent: { pool: "renovate" } },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("allowed");

    const listOtherPool = Result.getOrThrow(extractPermissionChecks(workerSchema, "list", { parent: { pool: "other" } }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:operators",
        declaredResources: [],
        grants: [{ source: "team:operators", grant: poolGrant }],
        connectorMount: "github",
        checks: listOtherPool,
        args: { parent: { pool: "other" } },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");

    const listUnscoped = Result.getOrThrow(extractPermissionChecks(workerSchema, "list", { parent: {} }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:operators",
        declaredResources: [],
        grants: [{ source: "team:operators", grant: poolGrant }],
        connectorMount: "github",
        checks: listUnscoped,
        args: { parent: {} },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");

    const getChild = Result.getOrThrow(extractPermissionChecks(workerSchema, "get", { id: "renovate/runner" }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:operators",
        declaredResources: [],
        grants: [{ source: "team:operators", grant: poolGrant }],
        connectorMount: "github",
        checks: getChild,
        args: { id: "renovate/runner" },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");
  });
});

describe("resolveImmutableId and evaluateResourceGrantChecks", () => {
  const pinnedRepo = GIT.resource("repository", { connector: GITHUB, id: "acme/app" }, { maybeImmutableId: Option.some("101"), maybeName: Option.none() });
  const forkRepo = GIT.resource("repository", { connector: GITHUB, id: "acme/fork" }, { maybeImmutableId: Option.some("202"), maybeName: Option.none() });

  test("rewrites primary id and idArguments to immutable IDs and enforces wildcard-only vs named-only modes", () => {
    const wildcardGrant = connectorResourceGrant({
      connector: GITHUB,
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      instance: "*",
      maybeImmutableId: Option.none(),
      permissions: ["read", "write", "deploy"],
    });
    const namedGrant = connectorResourceGrant({
      connector: GITHUB,
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      instance: "acme/app",
      maybeImmutableId: Option.some("101"),
      permissions: ["read", "write", "deploy"],
    });

    // wildcard-only (`list`) refuses a named grant and accepts `"*"`.
    const listChecks = Result.getOrThrow(extractPermissionChecks(REPO_SCHEMA, "list", {}));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:dev",
        declaredResources: [pinnedRepo],
        grants: [{ source: "team:dev", grant: namedGrant }],
        connectorMount: "github",
        checks: listChecks,
        args: {},
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:dev",
        declaredResources: [pinnedRepo],
        grants: [{ source: "team:dev", grant: wildcardGrant }],
        connectorMount: "github",
        checks: listChecks,
        args: {},
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("allowed");

    // named-only (`authorizeAt: "createdIn"`) refuses wildcard `"*"` and accepts named grant.
    const deployChecks = Result.getOrThrow(extractPermissionChecks(REPO_SCHEMA, "createDeployment", { id: "Acme/App" }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:dev",
        declaredResources: [pinnedRepo],
        grants: [{ source: "team:dev", grant: wildcardGrant }],
        connectorMount: "github",
        checks: deployChecks,
        args: { id: "Acme/App" },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:dev",
        declaredResources: [pinnedRepo],
        grants: [{ source: "team:dev", grant: namedGrant }],
        connectorMount: "github",
        checks: deployChecks,
        args: { id: "Acme/App" },
        maybeEnabledResources: Option.none(),
      }),
    ).toEqual({
      status: "allowed",
      matchedBy: "team:dev",
      resolvedArgs: { id: "101" },
      resolvedInstance: "101",
    });

    // Multi-check operation rewrites both `id` and `idArguments` (`fork`) to immutable IDs.
    const mergeChecks = Result.getOrThrow(extractPermissionChecks(REPO_SCHEMA, "mergePullRequest", { id: "acme/app", fork: "acme/fork", pr: 9 }));
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:dev",
        declaredResources: [pinnedRepo, forkRepo],
        grants: [{ source: "team:dev", grant: wildcardGrant }],
        connectorMount: "github",
        checks: mergeChecks,
        args: { id: "acme/app", fork: "acme/fork", pr: 9 },
        maybeEnabledResources: Option.some([{ provider: "git-host", resourceType: "repository" }]),
      }),
    ).toEqual({
      status: "allowed",
      matchedBy: "team:dev",
      resolvedArgs: { id: "101", fork: "202", pr: 9 },
      resolvedInstance: "101",
    });

    // Disabled resource on the connection refuses even when granted.
    expect(
      evaluateResourceGrantChecks({
        principalLabel: "team:dev",
        declaredResources: [pinnedRepo],
        grants: [{ source: "team:dev", grant: wildcardGrant }],
        connectorMount: "github",
        checks: listChecks,
        args: {},
        maybeEnabledResources: Option.some([{ provider: "git-host", resourceType: "site" }]),
      }),
    ).toEqual({ status: "refused", reason: "repository is not enabled on this connection." });
  });

  test("fails closed when two declarations disagree on the immutable ID", () => {
    const conflictA = GIT.resource("repository", { connector: GITHUB, id: "acme/app" }, { maybeImmutableId: Option.some("101"), maybeName: Option.none() });
    const conflictB = GIT.resource("repository", { connector: GITHUB, id: "acme/app" }, { maybeImmutableId: Option.some("999"), maybeName: Option.none() });
    const resolved = resolveImmutableId({
      declaredResources: [conflictA, conflictB],
      matchedGrants: [],
      connectorMount: "github",
      provider: "git-host",
      resourceType: "repository",
      instance: "acme/app",
    });
    expect(Result.isFailure(resolved)).toBe(true);
    expect(resolveDeclaredImmutableId([conflictA], { connectorMount: "github", provider: "git-host", resourceType: "repository", id: "acme/app" })).toBe("101");
  });
});

describe("authorizeConnectorAction, authorizeConnectorIssue, and evaluateWorkflowGrantChecks", () => {
  const pinnedRepo = GIT.resource("repository", { connector: GITHUB, id: "acme/app" }, { maybeImmutableId: Option.some("101"), maybeName: Option.none() });
  const prodOnlyGrant = defineRepositoryGrants({
    ...REPOSITORY_GRANTS_DEFAULTS,
    repositoryId: "101",
    scope: "deploy",
    maybeEnvironment: Option.some("Production"),
    permissions: [
      connectorResourceGrant({
        connector: GITHUB,
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        instance: "acme/app",
        maybeImmutableId: Option.some("101"),
        permissions: ["read", "write"],
      }),
    ],
  });
  const ciReadGrant = defineRepositoryGrants({
    ...REPOSITORY_GRANTS_DEFAULTS,
    repositoryId: "101",
    scope: "ci",
    permissions: [
      connectorResourceGrant({
        connector: GITHUB,
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        instance: "acme/app",
        maybeImmutableId: Option.some("101"),
        permissions: ["read"],
      }),
    ],
  });
  const workflowGrant = defineWorkflowGrants({
    workflow: "dependencyUpdates",
    permissions: [
      connectorResourceGrant({
        connector: GITHUB,
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        instance: "*",
        maybeImmutableId: Option.none(),
        permissions: ["read"],
      }),
    ],
  });
  const teamPolicy = createTeamPolicy(ORGANIZATION, [
    defineTeam({
      ...TEAM_DEFAULTS,
      name: ADMIN_TEAM,
      permissions: [orgPermissions.all],
    }),
    defineTeam({
      ...TEAM_DEFAULTS,
      name: "engineering",
      permissions: [orgPermissions.connectors.read, GIT.permissions.repository.read(pinnedRepo)],
    }),
  ]);
  const policy = createOrganizationAuthzPolicy({
    organization: ORGANIZATION,
    teamPolicy,
    declaredResources: [pinnedRepo],
    repositoryGrants: [prodOnlyGrant, ciReadGrant],
    workflowGrants: [workflowGrant],
  });

  const makeCtxApp = () =>
    convexTest(defineSchema({ ...sessionSyncTables, ...teamTables }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () => Promise.resolve(teamFunctions({ organization: ORGANIZATION, policy: teamPolicy })),
    });

  test("strictly isolates deploy vs narrow CI rules and environment restrictions, and rewrites immutable IDs", async () => {
    const app = makeCtxApp();
    const settings = organizationAuthz(policy);

    // Deploy job in Production gets write; Staging deploy job is refused; narrow ci-job gets read ONLY (never deploy write!).
    const prodWrite = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings,
        caller: deployCaller,
        connectorMount: "github",
        schema: REPO_SCHEMA,
        action: "mergePullRequest",
        source: "default",
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(prodWrite).toEqual({
      status: "allowed",
      matchedBy: "repository:101",
      resolvedArgs: { id: "101" },
      resolvedInstance: "101",
    });

    const stagingCaller: Extract<CliCaller, { readonly kind: "job" }> = {
      ...deployCaller,
      job: { ...deployJob, environment: "Staging" },
    };
    const stagingWrite = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings,
        caller: stagingCaller,
        connectorMount: "github",
        schema: REPO_SCHEMA,
        action: "mergePullRequest",
        source: "default",
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(stagingWrite.status).toBe("refused");

    const ciRead = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings,
        caller: narrowCiCaller,
        connectorMount: "github",
        schema: REPO_SCHEMA,
        action: "get",
        source: "default",
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(ciRead).toEqual({
      status: "allowed",
      matchedBy: "ci-job:101",
      resolvedArgs: { id: "101" },
      resolvedInstance: "101",
    });

    const ciWrite = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings,
        caller: narrowCiCaller,
        connectorMount: "github",
        schema: REPO_SCHEMA,
        action: "mergePullRequest",
        source: "default",
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(ciWrite.status).toBe("refused");
  });

  test("authorizes humans strictly from DB-backed team memberships", async () => {
    const app = makeCtxApp();
    await seedSyncedSession(app.run.bind(app), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "alice",
      teams: ["engineering"],
    });
    const settings = organizationAuthz(policy);

    const aliceRead = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings,
        caller: personCaller("alice"),
        connectorMount: "github",
        schema: REPO_SCHEMA,
        action: "get",
        source: "default",
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(aliceRead).toEqual({
      status: "allowed",
      matchedBy: "team:engineering",
      resolvedArgs: { id: "101" },
      resolvedInstance: "101",
    });

    const bobRead = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings,
        caller: personCaller("bob"),
        connectorMount: "github",
        schema: REPO_SCHEMA,
        action: "get",
        source: "default",
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(bobRead.status).toBe("refused");
  });

  test("authorizes built-in CI telemetry ingest only for CI jobs on binding/default with id: cicd", async () => {
    expect(
      isBuiltInCiTelemetryIngest({
        caller: narrowCiCaller,
        provider: "observability",
        resourceType: "metric",
        action: "ingestBatch",
        source: "default",
        args: { id: "cicd" },
      }),
    ).toBe(true);
    expect(
      isBuiltInCiTelemetryIngest({
        caller: narrowCiCaller,
        provider: "observability",
        resourceType: "metric",
        action: "ingestBatch",
        source: "explicit",
        args: { id: "cicd" },
      }),
    ).toBe(false);
    expect(
      isBuiltInCiTelemetryIngest({
        caller: personCaller("alice"),
        provider: "observability",
        resourceType: "metric",
        action: "ingestBatch",
        source: "default",
        args: { id: "cicd" },
      }),
    ).toBe(false);

    const app = makeCtxApp();
    const allowed = await app.run((ctx) =>
      authorizeConnectorAction(ctx, {
        organization: ORGANIZATION,
        settings: organizationAuthz(policy),
        caller: narrowCiCaller,
        connectorMount: "observabilityMaple",
        schema: METRIC_SCHEMA,
        action: "ingestBatch",
        source: "binding",
        args: { id: "cicd", metrics: [] },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(allowed).toEqual({
      status: "allowed",
      matchedBy: "ci-telemetry:101",
      resolvedArgs: { id: "cicd", metrics: [] },
      resolvedInstance: "cicd",
    });
  });

  test("authorizes workflow grants and deploy credential issue with immutable ID resolution", async () => {
    const getChecks = Result.getOrThrow(extractPermissionChecks(REPO_SCHEMA, "get", { id: "acme/app" }));
    expect(
      evaluateWorkflowGrantChecks({
        policy,
        workflow: "dependencyUpdates",
        connectorMount: "github",
        checks: getChecks,
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }),
    ).toEqual({
      status: "allowed",
      matchedBy: "workflow:dependencyUpdates",
      resolvedArgs: { id: "101" },
      resolvedInstance: "101",
    });
    expect(
      evaluateWorkflowGrantChecks({
        policy,
        workflow: "otherWorkflow",
        connectorMount: "github",
        checks: getChecks,
        args: { id: "acme/app" },
        maybeEnabledResources: Option.none(),
      }).status,
    ).toBe("refused");

    const app = makeCtxApp();
    const issued = await app.run((ctx) =>
      authorizeConnectorIssue(ctx, {
        organization: ORGANIZATION,
        settings: organizationAuthz(policy),
        caller: deployCaller,
        connectorMount: "github",
        grant: { resourceType: "repository", instance: "acme/app", permission: "write" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(issued).toEqual({
      status: "allowed",
      matchedBy: "repository:101",
      resolvedGrant: { resourceType: "repository", instance: "101", permission: "write" },
    });

    const deniedIssue = await app.run((ctx) =>
      authorizeConnectorIssue(ctx, {
        organization: ORGANIZATION,
        settings: organizationAuthz(policy),
        caller: deployCaller,
        connectorMount: "github",
        grant: { resourceType: "repository", instance: "acme/other", permission: "write" },
        maybeEnabledResources: Option.none(),
      }),
    );
    expect(deniedIssue.status).toBe("refused");
  });

  test("refuses launcher-only actions (bound and machine contracts) even with wildcard grants", async () => {
    const computeSchema: ConnectorActionSchema = {
      provider: "compute",
      name: "worker",
      module: "workers",
      requires: { create: "run", get: "run", list: "run", update: "run", remove: "run" },
      createTakesOwner: false,
      maybeIdParts: Option.none(),
      operations: [
        { name: "createBound", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "arg", idArguments: [] },
        { name: "getBound", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "arg", idArguments: [] },
        { name: "removeBound", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "arg", idArguments: [] },
        { name: "createMachine", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "none", idArguments: [] },
        { name: "getMachine", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "none", idArguments: [] },
        { name: "destroyMachine", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "none", idArguments: [] },
        { name: "listMachines", requires: "run", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), ownerTarget: "none", idArguments: [] },
      ],
    };
    const wildcardPolicy = createOrganizationAuthzPolicy({
      organization: ORGANIZATION,
      teamPolicy,
      declaredResources: [],
      repositoryGrants: [
        defineRepositoryGrants({
          ...REPOSITORY_GRANTS_DEFAULTS,
          repositoryId: "101",
          scope: "deploy",
          permissions: [
            connectorResourceGrant({
              connector: "computeDigitalOcean",
              provider: "compute",
              resourceType: "worker",
              module: "workers",
              instance: "*",
              maybeImmutableId: Option.none(),
              permissions: ["run"],
            }),
          ],
        }),
      ],
      workflowGrants: [],
    });
    const app = makeCtxApp();
    for (const action of ["createBound", "getBound", "removeBound", "createMachine", "getMachine", "destroyMachine", "listMachines"]) {
      const checks = extractPermissionChecks(computeSchema, action, { id: "pool/w1" });
      expect(Result.isFailure(checks)).toBe(true);
      const decision = await app.run((ctx) =>
        authorizeConnectorAction(ctx, {
          organization: ORGANIZATION,
          settings: organizationAuthz(wildcardPolicy),
          caller: deployCaller,
          connectorMount: "computeDigitalOcean",
          schema: computeSchema,
          action,
          source: "default",
          args: { id: "pool/w1" },
          maybeEnabledResources: Option.none(),
        }),
      );
      expect(decision).toEqual({
        status: "refused",
        reason: `Action ${action} is reserved for the compute launcher and cannot be called directly.`,
      });
    }
  });
});
