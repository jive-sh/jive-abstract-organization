import { describe, expect, test } from "bun:test";
import {
  TaskSchema,
  Workflow,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workflowAdmissionTables,
  type WorkflowGraph,
} from "@jive-sh/workflow-platform";
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type DefaultFunctionArgs,
  type FunctionVisibility,
  type MutationBuilder,
  type QueryBuilder,
  type RegisteredAction,
  type RegisteredMutation,
  type RegisteredQuery,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array, Option, Record, Schema } from "effect";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { githubIdentity } from "jive-connector-github";
import { compute } from "jive-resource-provider-compute";
import { gitHost } from "jive-resource-provider-git-host";
import {
  CONNECTOR_DEFAULTS,
  ORGANIZATION_DEFAULTS,
  REQUIRE_2FA_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  TEAM_DEFAULTS,
  TWO_FACTOR_FUNCTIONS_DEFAULTS,
  connector,
  connectorCliTables,
  connectorFunctions,
  createOrganization,
  createTwoFactorPolicy,
  defineTeam,
  hydrateOrganizationDefinition,
  orgPermissions,
  require2FA,
  requiresTwoFactor,
  resourceGroup,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  teamAuth,
  teamFunctions,
  teamTables,
  twoFactorAuth,
  twoFactorFunctions,
  twoFactorTables,
  validateOrganizationDefinition,
  workflowFunctions,
  type TwoFactorRuleEntry,
} from "../app/index";
import { componentFunction } from "../app/connectors/component-function";
import { generateConvexApp, type BuildOrganizationSpec } from "../src/build/generate-convex";
import { NULL } from "./callers";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";

const github = connector({
  mount: "github",
  identity: githubIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

const doCompute = connector({
  mount: "computeDigitalOcean",
  identity: digitalOceanIdentity,
  requestedResources: true,
  modelGroups: false,
  movesFrom: [],
});

const git = resourceProvider(gitHost);
const computeProvider = resourceProvider(compute);

const apiRepo = git.resource("repository", { connector: github, id: "Acme/API" }, { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("apiRepo") });
const webRepo = git.on(github).resource("repository", "acme/web", { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("webRepo") });
const coreRepos = resourceGroup("core-repos", [apiRepo, webRepo]);
const workerPool = computeProvider.resource(
  "worker",
  { connector: doCompute, id: "default-pool" },
  { ...RESOURCE_METADATA_DEFAULTS, maybeName: Option.some("defaultPool") },
);

const engineering = defineTeam({
  ...TEAM_DEFAULTS,
  name: "engineering",
  maybeDescription: Option.some("Read and write core repositories"),
  permissions: [
    orgPermissions.connectors.read,
    orgPermissions.workflows.read,
    git.permissions.repository.read(coreRepos),
    git.permissions.repository["write-source"](coreRepos),
  ],
});

const COMMIT_ARGS = {
  repositoryImmutableId: "11",
  ownerImmutableId: "22",
  branch: "main",
  expectedHead: "a".repeat(40),
  title: "Apply approved change",
  files: [{ path: "README.md", contents: "updated" }],
  deletions: [],
};

const step = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const reviewBase = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review",
  maybePackage: Option.some({ name: "review-workflow", version: "1.0.0" }),
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 1, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (steps) => ({ write: steps.code(step) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { end: "done" } },
  ],
});

const reviewGraph: WorkflowGraph = {
  ...reviewBase.graph,
  resources: {
    code: { provider: "git-host", type: "repository", permissions: ["read", "write-source", "administer"] },
  },
  steps: reviewBase.graph.steps.map((one) => ({
    ...one,
    access: { services: [], resources: ["code"] },
  })),
};

const reviewWorkflow = { ...reviewBase, graph: reviewGraph };

const actionOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredAction<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"action", Args, Answer>(name);
const mutationOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredMutation<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"mutation", Args, Answer>(name);
const queryOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredQuery<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"query", Args, Answer>(name);

const fakeConnectorTables = {
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
  grants: defineTable({
    connection: v.string(),
    organization: v.string(),
    holder: v.string(),
    resourceType: v.string(),
    instance: v.string(),
    permission: v.string(),
    immutableId: v.optional(v.string()),
  }).index("by_connection_holder", ["connection", "holder"]),
};
const githubSchema = defineSchema(fakeConnectorTables);
type FakeConnectorModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof fakeConnectorTables, true>>;

const fakeQuery: QueryBuilder<FakeConnectorModel, "public"> = queryGeneric;
const fakeMutation: MutationBuilder<FakeConnectorModel, "public"> = mutationGeneric;
const encodeNullExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

const TwoFactorRequiredSchema = Schema.Struct({
  status: Schema.Literal("two_factor_required"),
  challengeId: Schema.String,
  actor: Schema.Literals(["human", "agent"]),
  provider: Schema.String,
  resourceType: Schema.String,
  connectorMount: Schema.String,
  instance: Schema.String,
  permission: Schema.String,
  functionName: Schema.String,
  expiresAt: Schema.Number,
});

const RefusedSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

interface RecordedConnectorCall {
  readonly fn: string;
  readonly args: Readonly<Record<string, unknown>>;
}

const makeRuntimeServer = async (twoFactor: ReadonlyArray<TwoFactorRuleEntry>) => {
  const executedCalls: Array<RecordedConnectorCall> = [];
  const orgDef = createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: ORGANIZATION,
    connectors: [github],
    workflows: [reviewWorkflow],
    resources: [coreRepos],
    teams: [engineering],
    twoFactor,
  });

  const teamsApi = teamFunctions({
    organization: orgDef,
    components: componentsGeneric(),
  });
  const sessionSyncApi = sessionSyncFunctions({ organization: ORGANIZATION });
  const twoFactorApi = twoFactorFunctions({
    ...TWO_FACTOR_FUNCTIONS_DEFAULTS,
    organization: ORGANIZATION,
    policy: orgDef.twoFactorPolicy,
    teams: teamAuth(orgDef.policy),
  });
  const connectorsApi = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    ...teamAuth(orgDef.policy),
    ...twoFactorAuth(orgDef.twoFactorPolicy),
    organization: ORGANIZATION,
    installed: [github],
    declaredResources: orgDef.resources,
    workflows: orgDef.workflows,
    components: componentsGeneric(),
  });
  const workflowsApi = workflowFunctions(
    {
      workflowNames: ["review"],
      workflows: [reviewWorkflow],
      components: componentsGeneric(),
      connectors: { organization: ORGANIZATION, installed: [github] },
      workerModelResources: {},
      otherUses: [],
    },
    teamAuth(orgDef.policy),
    twoFactorAuth(orgDef.twoFactorPolicy),
  );

  const schema = defineSchema({
    ...teamTables,
    ...twoFactorTables,
    ...sessionSyncTables,
    ...connectorCliTables,
    ...resourceTables,
    ...computeLauncherTables,
    ...spendingLimitTables,
    ...workflowAdmissionTables,
  });

  const t = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    "./convex/sessionSync.ts": async () => sessionSyncApi,
    "./convex/teams.ts": async () => teamsApi,
    "./convex/twoFactor.ts": async () => twoFactorApi,
    "./convex/connectors.ts": async () => connectorsApi,
    "./convex/workflows.ts": async () => workflowsApi,
  });

  t.registerComponent("github", githubSchema, {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: githubSchema }),
    "./component/connection.ts": async () => ({
      types: fakeQuery({
        args: {},
        handler: async () => [{ provider: "git-host", type: "repository", permissions: ["read", "provision", "administer", "write-source"] }],
      }),
      schema: fakeQuery({
        args: {},
        handler: async () => [
          {
            provider: "git-host",
            resourceTypes: [
              {
                name: "repository",
                module: "repositories",
                label: "Repositories",
                description: "Git repositories",
                permissions: ["read", "provision", "administer", "write-source"],
                requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
                spec: {},
                resource: {},
                changes: {},
                parent: {},
                idParts: ["organization", "repository"],
                operations: [
                  {
                    name: "commitSource",
                    requires: "write-source",
                    idArguments: [],
                    args: {},
                    returns: {},
                  },
                ],
              },
            ],
          },
        ],
      }),
      forOrganization: fakeQuery({
        args: { organization: v.string() },
        handler: async (ctx, { organization }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q) => q.eq("organization", organization))
            .take(256);
          return rows.map((row) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            ...encodeNullExpiresAt({ expiresAt: Option.none() }),
          }));
        },
      }),
      allow: fakeMutation({
        args: {
          connection: v.string(),
          organization: v.string(),
          holder: v.string(),
          grants: v.array(
            v.object({
              resourceType: v.string(),
              instance: v.string(),
              permission: v.string(),
              immutableId: v.optional(v.string()),
            }),
          ),
        },
        handler: async (ctx, args) => {
          const existing = await ctx.db
            .query("grants")
            .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
            .take(256);
          for (const row of existing) await ctx.db.delete(row._id);
          for (const g of args.grants) {
            await ctx.db.insert("grants", {
              connection: args.connection,
              organization: args.organization,
              holder: args.holder,
              resourceType: g.resourceType,
              instance: g.instance,
              permission: g.permission,
              ...Record.getSomes({ immutableId: Option.fromUndefinedOr(g.immutableId) }),
            });
          }
        },
      }),
      seed: fakeMutation({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
    }),
    "./component/repositories.ts": async () => ({
      get: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        executedCalls.push({ fn: "repositories.get", args });
        return { status: "found", resource: { id: String(args["id"]) } };
      }),
      commitSource: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        executedCalls.push({ fn: "repositories.commitSource", args });
        return { status: "committed", id: String(args["id"]) };
      }),
    }),
  });

  t.registerComponent("review", defineSchema({}), {
    "./review/_generated/api.ts": async () => ({}),
    "./review/workflows.ts": async () => ({
      get: queryGeneric(() => ({
        graph: reviewGraph,
        version: "v1",
        budgets: { agents: 1, cpu: 1 },
        package: { name: "review-workflow", version: "1.0.0" },
      })),
    }),
    "./review/worker.ts": async () => ({
      runOf: queryGeneric((_ctx, args: Readonly<Record<string, unknown>>) =>
        args["run"] === "r1" ? { run: "r1", status: "running", workflow: "review", step: "write" } : NULL,
      ),
    }),
  });

  const connectionId = Schema.decodeUnknownSync(Schema.String)(
    await t.run(
      async (ctx) =>
        await ctx.runMutation(componentFunction<"mutation">(componentsGeneric(), { mount: "github", module: "connection", name: "seed" }), {
          organization: ORGANIZATION,
          accountId: "gh-1",
          accountName: "acme-bot",
        }),
    ),
  );

  await t.run(async ({ db }) => {
    await db.insert("resourceBindings", {
      workflow: "review",
      resource: "code",
      provider: "git-host",
      type: "repository",
      connection: `github:${connectionId}`,
      instance: "acme/api",
    });
  });

  const fns = {
    teams: {
      bootstrapAdmin: mutationOf("teams:bootstrapAdmin", teamsApi.bootstrapAdmin),
      setMemberTeams: mutationOf("teams:setMemberTeams", teamsApi.setMemberTeams),
      syncResourceGrants: actionOf("teams:syncResourceGrants", teamsApi.syncResourceGrants),
    },
    twoFactor: {
      listRules: queryOf("twoFactor:listRules", twoFactorApi.listRules),
      listPending: queryOf("twoFactor:listPending", twoFactorApi.listPending),
      getChallenge: queryOf("twoFactor:getChallenge", twoFactorApi.getChallenge),
      approve: mutationOf("twoFactor:approve", twoFactorApi.approve),
      deny: mutationOf("twoFactor:deny", twoFactorApi.deny),
    },
    connectors: {
      on: actionOf("connectors:on", connectorsApi.on),
      call: actionOf("connectors:call", connectorsApi.call),
    },
    workflows: {
      callResource: actionOf("workflows:callResource", workflowsApi.callResource),
    },
  };

  const ownerToken = await seedSyncedSession(t.run.bind(t), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-owner",
  });
  const aliceToken = await seedSyncedSession(t.run.bind(t), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-alice",
  });
  const bobToken = await seedSyncedSession(t.run.bind(t), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-bob",
  });

  await t.mutation(fns.teams.bootstrapAdmin, { account: "acct-owner" });
  await t.mutation(fns.teams.setMemberTeams, {
    account: "acct-alice",
    teams: ["engineering"],
    sessionToken: ownerToken,
  });
  await t.mutation(fns.teams.setMemberTeams, {
    account: "acct-bob",
    teams: ["engineering"],
    sessionToken: ownerToken,
  });
  await t.action(fns.teams.syncResourceGrants, {});

  return { t, fns, executedCalls, connectionId, ownerToken, aliceToken, bobToken, orgDef };
};

describe("declarative require2FA IaC, validation, policy evaluation, and serialization", () => {
  test("declares actor-grouped 2FA rules, merges shared permissions cleanly, and returns [] for empty defaults", () => {
    expect(REQUIRE_2FA_DEFAULTS).toEqual({
      human: [],
      agent: [],
      maybeFunctions: Option.none(),
      maybeDescription: Option.none(),
    });
    expect(require2FA(REQUIRE_2FA_DEFAULTS)).toEqual([]);
    expect(require2FA()).toEqual([]);

    const critical = [git.permissions.repository.administer(coreRepos), computeProvider.permissions.worker.run(workerPool)];
    const merged = require2FA({
      ...REQUIRE_2FA_DEFAULTS,
      human: [...critical],
      agent: [...critical, git.permissions.repository["write-source"](apiRepo)],
      maybeDescription: Option.some("Confirm critical actions"),
    });
    expect(merged).toEqual([
      {
        _tag: "ResourceTwoFactorRule",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        maybeImmutableId: Option.none(),
        maybeResourceName: Option.some("apiRepo"),
        permissions: ["administer"],
        maybeFunctions: Option.none(),
        human: true,
        agent: true,
        maybeDescription: Option.some("Confirm critical actions"),
      },
      {
        _tag: "ResourceTwoFactorRule",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        maybeImmutableId: Option.none(),
        maybeResourceName: Option.some("apiRepo"),
        permissions: ["write-source"],
        maybeFunctions: Option.none(),
        human: false,
        agent: true,
        maybeDescription: Option.some("Confirm critical actions"),
      },
      {
        _tag: "ResourceTwoFactorRule",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/web",
        maybeImmutableId: Option.none(),
        maybeResourceName: Option.some("webRepo"),
        permissions: ["administer"],
        maybeFunctions: Option.none(),
        human: true,
        agent: true,
        maybeDescription: Option.some("Confirm critical actions"),
      },
      {
        _tag: "ResourceTwoFactorRule",
        provider: "compute",
        resourceType: "worker",
        module: "workers",
        connectorMount: "computeDigitalOcean",
        instance: "default-pool",
        maybeImmutableId: Option.none(),
        maybeResourceName: Option.some("defaultPool"),
        permissions: ["run"],
        maybeFunctions: Option.none(),
        human: true,
        agent: true,
        maybeDescription: Option.some("Confirm critical actions"),
      },
    ]);

    const mergedPolicy = createTwoFactorPolicy(ORGANIZATION, merged);
    expect(
      requiresTwoFactor(mergedPolicy, {
        actor: "human",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/api",
        permission: "administer",
        maybeFunction: Option.some("update"),
      }),
    ).toBe(true);
    expect(
      requiresTwoFactor(mergedPolicy, {
        actor: "human",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        maybeFunction: Option.some("commitSource"),
      }),
    ).toBe(false);
    expect(
      requiresTwoFactor(mergedPolicy, {
        actor: "agent",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        maybeFunction: Option.some("commitSource"),
      }),
    ).toBe(true);

    const fnRestricted = require2FA({
      ...REQUIRE_2FA_DEFAULTS,
      agent: [git.grant(apiRepo, ["write-source", "administer"])],
      maybeFunctions: Option.some(["remove", "commitSource", "commitSource"]),
    });
    expect(fnRestricted).toHaveLength(1);
    const maybeFirstRestricted = Array.head(fnRestricted);
    expect(Option.map(maybeFirstRestricted, (rule) => rule.permissions)).toEqual(Option.some(["administer", "write-source"]));
    expect(Option.flatMap(maybeFirstRestricted, (rule) => rule.maybeFunctions)).toEqual(Option.some(["commitSource", "remove"]));
    expect(Option.map(maybeFirstRestricted, (rule) => ({ human: rule.human, agent: rule.agent }))).toEqual(Option.some({ human: false, agent: true }));

    const composedOrg = createOrganization({
      ...ORGANIZATION_DEFAULTS,
      name: ORGANIZATION,
      connectors: [github],
      resources: [coreRepos],
      twoFactor: [
        require2FA({
          ...REQUIRE_2FA_DEFAULTS,
          human: [git.permissions.repository["write-source"](apiRepo)],
          maybeDescription: Option.some("Human push approval"),
        }),
        require2FA({
          ...REQUIRE_2FA_DEFAULTS,
          agent: [git.permissions.repository.administer(coreRepos)],
          maybeFunctions: Option.some(["remove"]),
          maybeDescription: Option.some("Agent repo deletion approval"),
        }),
      ],
    });
    expect(composedOrg.twoFactorRules).toHaveLength(3);
  });

  test("validates require2FA inputs, uninstalled connector mounts, createTwoFactorPolicy, and validateOrganizationDefinition", () => {
    expect(() =>
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        agent: [git.permissions.repository["write-source"](apiRepo)],
        maybeFunctions: Option.some([]),
      }),
    ).toThrow(/must name at least one function/);

    expect(() =>
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
        maybeFunctions: Option.some([" commitSource "]),
      }),
    ).toThrow(/Invalid function name/);

    expect(() =>
      createTwoFactorPolicy(ORGANIZATION, [
        {
          _tag: "ResourceTwoFactorRule",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "acme/api",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.none(),
          permissions: ["write-source"],
          maybeFunctions: Option.none(),
          human: false,
          agent: false,
          maybeDescription: Option.none(),
        },
      ]),
    ).toThrow(/at least one of `human` or `agent`/);

    expect(() =>
      createOrganization({
        ...ORGANIZATION_DEFAULTS,
        name: ORGANIZATION,
        connectors: [doCompute],
        twoFactor: require2FA({
          ...REQUIRE_2FA_DEFAULTS,
          human: [git.permissions.repository["write-source"](apiRepo)],
        }),
      }),
    ).toThrow(/not installed/);

    const badRaw = {
      _tag: "OrganizationDefinition",
      name: ORGANIZATION,
      connectors: [{ mount: "computeDigitalOcean" }],
      teams: [{ name: "admin", capabilities: ["*"], resourceGrants: [] }],
      teamNames: ["admin"],
      twoFactorRules: [
        { connectorMount: "github", human: true, agent: false },
        { connectorMount: "computeDigitalOcean", human: false, agent: false },
      ],
    };
    const problems = validateOrganizationDefinition(badRaw, Option.some(ORGANIZATION));
    expect(problems).toEqual([expect.stringContaining("uninstalled connector mount"), expect.stringContaining("at least one of `human` or `agent`")]);
  });

  test("evaluates requiresTwoFactor purely across actors, permissions, instances, wildcards, and function filters", () => {
    const allRepos = git.resource("repository", { connector: github, id: "*" });
    const policy = createTwoFactorPolicy(ORGANIZATION, [
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        agent: [git.permissions.repository.administer(allRepos)],
        maybeFunctions: Option.some(["remove"]),
      }),
    ]);

    expect(
      requiresTwoFactor(policy, {
        actor: "human",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "Acme/API",
        permission: "write-source",
        maybeFunction: Option.some("commitSource"),
      }),
    ).toBe(true);

    expect(
      requiresTwoFactor(policy, {
        actor: "agent",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        maybeFunction: Option.some("commitSource"),
      }),
    ).toBe(false);

    expect(
      requiresTwoFactor(policy, {
        actor: "human",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/api",
        permission: "read",
        maybeFunction: Option.some("get"),
      }),
    ).toBe(false);

    expect(
      requiresTwoFactor(policy, {
        actor: "agent",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/any-repo",
        permission: "administer",
        maybeFunction: Option.some("remove"),
      }),
    ).toBe(true);

    expect(
      requiresTwoFactor(policy, {
        actor: "agent",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/any-repo",
        permission: "administer",
        maybeFunction: Option.some("update"),
      }),
    ).toBe(false);
  });

  test("round-trips twoFactorRules through SerializedOrganizationSnapshot, hydrateOrganizationDefinition, and generateConvexApp", () => {
    const snapshot = {
      name: ORGANIZATION,
      workflowNames: [],
      resources: [
        {
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          id: "acme/api",
          immutableId: "",
          hasImmutableId: false,
          name: "apiRepo",
          hasName: true,
          availablePermissions: ["read", "write-source", "administer"],
        },
      ],
      teams: [
        {
          name: "admin",
          description: "Full administrative access to the organization.",
          hasDescription: true,
          capabilities: ["*" as const],
          passkeys: [],
          resourceGrants: [],
        },
      ],
      twoFactorRules: [
        {
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "acme/api",
          immutableId: "",
          hasImmutableId: false,
          resourceName: "apiRepo",
          hasResourceName: true,
          permissions: ["write-source"],
          functions: ["commitSource"],
          hasFunctions: true,
          human: true,
          agent: true,
          description: "Require 2FA on production commits",
          hasDescription: true,
        },
      ],
    };

    const hydrated = hydrateOrganizationDefinition({ snapshot, connectors: [github], workflows: [] });
    expect(hydrated.twoFactorRules).toEqual([
      {
        _tag: "ResourceTwoFactorRule",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        maybeImmutableId: Option.none(),
        maybeResourceName: Option.some("apiRepo"),
        permissions: ["write-source"],
        maybeFunctions: Option.some(["commitSource"]),
        human: true,
        agent: true,
        maybeDescription: Option.some("Require 2FA on production commits"),
      },
    ]);

    const spec: BuildOrganizationSpec = {
      name: ORGANIZATION,
      connectors: [
        {
          mount: "github",
          packageName: "jive-connector-github",
          maybeIdentityExport: Option.some("githubIdentity"),
          identityJson: "{}",
          requestedResources: true,
          modelGroups: false,
          movesFromJson: "[]",
          componentEnv: {},
        },
      ],
      workflowNames: [],
      workflowPackages: [],
      workflowReviews: {},
      snapshot,
      maybeWorkers: Option.none(),
      maybeCompute: Option.none(),
      maybeRepositoryAccounts: Option.none(),
      maybeDependencies: Option.none(),
      comments: false,
      proposals: false,
      maybeExtensions: Option.none(),
    };
    const files = new Map(generateConvexApp(spec).map((f) => [f.path, f.contents]));
    const contentOf = (filePath: string): string => Option.getOrThrow(Option.fromUndefinedOr(files.get(filePath)));
    expect(contentOf("convex/organizationDefinition.ts")).toContain('"twoFactorRules"');
    expect(contentOf("convex/organizationDefinition.ts")).toContain('"commitSource"');
    expect(contentOf("convex/twoFactor.ts")).toContain("twoFactorFunctions({");
    expect(contentOf("convex/schema.ts")).toContain("...twoFactorTables,");
  });
});

describe("runtime 2FA enforcement across human (connectors:on / connectors:call) and agent (workflows:callResource)", () => {
  test("human-only require2FA blocks human actions until 2FA approved while allowing agent actions", async () => {
    const { t, fns, executedCalls, connectionId, aliceToken, bobToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
        maybeDescription: Option.some("Human source push requires 2FA"),
      }),
    );

    // Unrelated read action succeeds immediately for human.
    const readRes = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "get",
      args: { id: "acme/api" },
      sessionToken: aliceToken,
    });
    expect(readRes.status).toBe("answered");

    // Unrelated repo write succeeds immediately for human.
    const webRes = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/web", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    expect(webRes.status).toBe("answered");
    expect(executedCalls.map((c) => c.fn)).toEqual(["repositories.get", "repositories.commitSource"]);

    // Guarded repo write via connectors:on is blocked with two_factor_required.
    const blockedOn = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    const challengeOn = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(blockedOn);
    expect(challengeOn.actor).toBe("human");
    expect(challengeOn.instance).toBe("acme/api");
    expect(challengeOn.permission).toBe("write-source");
    expect(executedCalls).toHaveLength(2);

    // Pending challenge is visible to Alice, not to Bob (non-admin).
    const rulesList = await t.query(fns.twoFactor.listRules, { sessionToken: aliceToken });
    expect(rulesList).toHaveLength(1);
    const fetchedChallenge = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(fetchedChallenge.status).toBe("found");
    const bobFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challengeOn.challengeId,
      sessionToken: bobToken,
    });
    expect(bobFetched.status).toBe("missing");

    const alicePending = await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken });
    expect(alicePending.map((c) => c.challengeId)).toEqual([challengeOn.challengeId]);
    const bobPending = await t.query(fns.twoFactor.listPending, { sessionToken: bobToken });
    expect(bobPending).toEqual([]);

    // Bob cannot approve Alice's human challenge.
    await expect(
      t.mutation(fns.twoFactor.approve, {
        challengeId: challengeOn.challengeId,
        verification: { method: "passkey", proof: "bob-proof" },
        sessionToken: bobToken,
      }),
    ).rejects.toThrow(/TwoFactorAccessRefused/);

    // Empty proof is refused.
    await expect(
      t.mutation(fns.twoFactor.approve, {
        challengeId: challengeOn.challengeId,
        verification: { method: "passkey", proof: "   " },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationRequired/);

    // Alice approves with a verified passkey proof, then retries connectors:on with the approval ID.
    const approvedOn = await t.mutation(fns.twoFactor.approve, {
      challengeId: challengeOn.challengeId,
      verification: { method: "passkey", proof: "alice-passkey-assertion-1" },
      sessionToken: aliceToken,
    });
    expect(approvedOn.status).toBe("approved");

    const allowedOn = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      twoFactorApprovalId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedOn.status).toBe("answered");
    expect(executedCalls).toHaveLength(3);

    // Reusing a consumed approval is refused (single-use).
    const replayOn = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      twoFactorApprovalId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(replayOn).reason).toContain("already been used");
    expect(executedCalls).toHaveLength(3);

    // Same enforcement applies to connectors:call.
    const blockedCall = await t.action(fns.connectors.call, {
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    const challengeCall = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(blockedCall);
    await t.mutation(fns.twoFactor.approve, {
      challengeId: challengeCall.challengeId,
      verification: { method: "totp", proof: "123456" },
      sessionToken: aliceToken,
    });
    const allowedCall = await t.action(fns.connectors.call, {
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      twoFactorApprovalId: challengeCall.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedCall).toEqual({ status: "committed", id: "acme/api" });
    expect(executedCalls).toHaveLength(4);

    // Agent action succeeds immediately because agent: false.
    const agentRes = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(agentRes).toEqual({ status: "committed", id: "acme/api" });
    expect(executedCalls).toHaveLength(5);
  });

  test("agent-only require2FA blocks agent actions until a human with authority approves while allowing human actions", async () => {
    const { t, fns, executedCalls, ownerToken, aliceToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        agent: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    // Human action succeeds immediately because human: false.
    const humanRes = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    expect(humanRes.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);

    // Agent read action (not write-source) succeeds immediately.
    const agentRead = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "get",
    });
    expect(agentRead).toEqual({ status: "found", resource: { id: "acme/api" } });
    expect(executedCalls).toHaveLength(2);

    // Agent write-source action is blocked with two_factor_required.
    const blockedAgent = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    const challenge = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(blockedAgent);
    expect(challenge.actor).toBe("agent");
    expect(challenge.instance).toBe("acme/api");
    expect(executedCalls).toHaveLength(2);

    // Retrying while pending reuses the same challengeId without duplicating rows.
    const retryPending = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: COMMIT_ARGS,
      }),
    );
    expect(retryPending.challengeId).toBe(challenge.challengeId);

    // Unprivileged member (engineering) cannot see or approve the agent challenge.
    expect(await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken })).toEqual([]);
    await expect(
      t.mutation(fns.twoFactor.approve, {
        challengeId: challenge.challengeId,
        verification: { method: "passkey", proof: "alice-proof" },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorAccessRefused/);

    // Admin sees and approves the pending agent challenge.
    const adminPending = await t.query(fns.twoFactor.listPending, { sessionToken: ownerToken });
    expect(adminPending.map((c) => c.challengeId)).toEqual([challenge.challengeId]);
    await t.mutation(fns.twoFactor.approve, {
      challengeId: challenge.challengeId,
      verification: { method: "webauthn", proof: "owner-webauthn-assertion" },
      sessionToken: ownerToken,
    });

    // Agent retries the exact same call (without needing an approval ID arg, matching workers:resourceCall) -> succeeds!
    const allowedAgent = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(allowedAgent).toEqual({ status: "committed", id: "acme/api" });
    expect(executedCalls).toHaveLength(3);

    // A subsequent agent call requires a fresh approval (single-use consumption).
    const nextBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: COMMIT_ARGS,
      }),
    );
    expect(nextBlocked.challengeId).not.toBe(challenge.challengeId);
  });

  test("shared human and agent require2FA blocks both actors and honors denial", async () => {
    const critical = [git.permissions.repository["write-source"](apiRepo)];
    const { t, fns, executedCalls, ownerToken, aliceToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [...critical],
        agent: [...critical],
      }),
    );

    const humanChallenge = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: aliceToken,
      }),
    );
    const agentChallenge = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: COMMIT_ARGS,
      }),
    );
    expect(executedCalls).toHaveLength(0);

    // Admin denies the agent challenge; retrying with that challengeId is refused.
    const denied = await t.mutation(fns.twoFactor.deny, {
      challengeId: agentChallenge.challengeId,
      sessionToken: ownerToken,
    });
    expect(denied.status).toBe("denied");
    const afterDeny = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
      twoFactorApprovalId: agentChallenge.challengeId,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(afterDeny).reason).toContain("was denied");
    expect(executedCalls).toHaveLength(0);

    // Approving human challenge allows human call.
    await t.mutation(fns.twoFactor.approve, {
      challengeId: humanChallenge.challengeId,
      verification: { method: "passkey", proof: "alice-proof" },
      sessionToken: aliceToken,
    });
    const humanAllowed = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    expect(humanAllowed.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);
  });

  test("empty require2FA(REQUIRE_2FA_DEFAULTS) leaves both human and agent resource actions unchanged", async () => {
    const { t, fns, executedCalls, connectionId, aliceToken } = await makeRuntimeServer(require2FA(REQUIRE_2FA_DEFAULTS));

    const onRes = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    expect(onRes.status).toBe("answered");

    const callRes = await t.action(fns.connectors.call, {
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    expect(callRes).toEqual({ status: "committed", id: "acme/api" });

    const agentRes = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(agentRes).toEqual({ status: "committed", id: "acme/api" });
    expect(executedCalls).toHaveLength(3);
  });
});
