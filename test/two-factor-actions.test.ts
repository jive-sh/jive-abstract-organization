import { describe, expect, test } from "bun:test";
import {
  TaskSchema,
  Workflow,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workflowAdmissionTables,
  workflowHolder,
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
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type DefaultFunctionArgs,
  type FunctionVisibility,
  type GenericDataModel,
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
  DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN,
  DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
  GITHUB_OWNER_ID_VARIABLE,
  ORGANIZATION_DEFAULTS,
  REQUIRE_2FA_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  SESSION_SYNC_SECRET_VARIABLE,
  SHARED_PIPELINE_WORKFLOW_REF,
  TEAM_DEFAULTS,
  TWO_FACTOR_DEFAULTS,
  TWO_FACTOR_FUNCTIONS_DEFAULTS,
  androidOriginOfFingerprint,
  canonicalTwoFactorJson,
  computeBoundWebAuthnChallenge,
  connector,
  connectorCliTables,
  connectorFunctions,
  createOrganization,
  createTwoFactorPolicy,
  defineTeam,
  derEcdsaToRawP256,
  deriveOrgSessionToken,
  deriveOrgSessionTokenHash,
  encodeCoseEc2P256Key,
  enforceResolvedActionTwoFactor,
  hashActionArgs,
  hashTwoFactorActionArgs,
  humanizeActionLabel,
  humanizeResourceTypeLabel,
  humanizeTargetLabel,
  hydrateOrganizationDefinition,
  mintCiSessionToken,
  orgPermissions,
  organizationAuthz,
  rawP256SignatureToDer,
  require2FA,
  requiresTwoFactor,
  resourceGroup,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  summarizeActionArgs,
  summarizeResourceAction,
  teamAuth,
  teamFunctions,
  teamTables,
  toBase64Url,
  twoFactorAuth,
  twoFactorFingerprint,
  twoFactorFunctions,
  twoFactorTables,
  validateOrganizationDefinition,
  verifyWebAuthnAssertion,
  workflowFunctions,
  type FetchAssetLinks,
  type TwoFactorRuleEntry,
  type VerifyTwoFactorProof,
  type WebAuthnAssertionPayload,
} from "../app/index";
import { DEFAULT_BRANCH_REF } from "../app/ci-gate/claims";
import { componentFunction } from "../app/connectors/component-function";
import { getWorkerSessionToken } from "../app/session-sync/crypto";
import { generateConvexApp, type BuildOrganizationSpec } from "../src/build/generate-convex";
import { hashTwoFactorActionArgs as rootHashTwoFactorActionArgs } from "../src/index";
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
  challengeNonce: Schema.String,
  webAuthnChallenge: Schema.OptionFromOptionalKey(Schema.String),
  argsHash: Schema.String,
  submittedArgsHash: Schema.OptionFromOptionalKey(Schema.String),
  actor: Schema.Literals(["human", "agent"]),
  provider: Schema.String,
  resourceType: Schema.String,
  connectorMount: Schema.String,
  connectionId: Schema.OptionFromOptionalKey(Schema.String),
  instance: Schema.String,
  permission: Schema.String,
  functionName: Schema.String,
  changeSummary: Schema.String,
  actionLabel: Schema.String,
  resourceTypeLabel: Schema.String,
  targetLabel: Schema.String,
  deviceId: Schema.OptionFromOptionalKey(Schema.String),
  deviceName: Schema.OptionFromOptionalKey(Schema.String),
  expiresAt: Schema.Number,
});

const RefusedSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});

interface TestPasskey {
  readonly credentialId: string;
  readonly publicKeyCose: string;
  readonly publicKeySpki: string;
  readonly privateKey: CryptoKey;
}

const createTestPasskey = async (): Promise<TestPasskey> => {
  const generated = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  if (!("privateKey" in generated)) throw new Error("Expected P-256 key pair");
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey("raw", generated.publicKey));
  const spkiPublic = new Uint8Array(await crypto.subtle.exportKey("spki", generated.publicKey));
  const cosePublic = Option.getOrThrow(encodeCoseEc2P256Key(rawPublic));
  const credentialId = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  return {
    credentialId,
    publicKeyCose: toBase64Url(cosePublic),
    publicKeySpki: toBase64Url(spkiPublic),
    privateKey: generated.privateKey,
  };
};

interface SignAssertionOptions {
  readonly passkey: TestPasskey;
  readonly challenge: string;
  readonly rpId: string;
  readonly origin: string;
  readonly type: string;
  readonly flags: number;
  readonly signCount: number;
  readonly crossOrigin: boolean;
}

const SIGN_ASSERTION_DEFAULTS: Omit<SignAssertionOptions, "passkey" | "challenge"> = {
  rpId: DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
  origin: DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN,
  type: "webauthn.get",
  flags: 0x05,
  signCount: 1,
  crossOrigin: false,
};

const signTestWebAuthnAssertion = async (options: SignAssertionOptions): Promise<WebAuthnAssertionPayload> => {
  const clientDataObj = {
    type: options.type,
    challenge: options.challenge,
    origin: options.origin,
    ...(options.crossOrigin ? { crossOrigin: true } : {}),
  };
  const clientDataBytes = new TextEncoder().encode(JSON.stringify(clientDataObj));
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(options.rpId)));
  const authData = new Uint8Array(new ArrayBuffer(37));
  authData.set(rpIdHash, 0);
  authData[32] = options.flags;
  new DataView(authData.buffer).setUint32(33, options.signCount, false);

  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = new Uint8Array(new ArrayBuffer(authData.byteLength + clientDataHash.byteLength));
  signedData.set(authData, 0);
  signedData.set(clientDataHash, authData.byteLength);

  const rawSig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, options.passkey.privateKey, signedData));
  const derSig = Option.getOrThrow(rawP256SignatureToDer(rawSig));
  return {
    id: options.passkey.credentialId,
    rawId: options.passkey.credentialId,
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(clientDataBytes),
      authenticatorData: toBase64Url(authData),
      signature: toBase64Url(derSig),
    },
  };
};

interface RecordedConnectorCall {
  readonly fn: string;
  readonly args: Readonly<Record<string, unknown>>;
}

const makeRuntimeServer = async (
  twoFactor: ReadonlyArray<TwoFactorRuleEntry>,
  maybeVerifyProof: Option.Option<VerifyTwoFactorProof> = Option.none(),
  maybeFetchAssetLinks: Option.Option<FetchAssetLinks> = Option.none(),
) => {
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
  });
  const sessionSyncApi = sessionSyncFunctions({ organization: ORGANIZATION });
  const twoFactorApi = twoFactorFunctions({
    ...TWO_FACTOR_FUNCTIONS_DEFAULTS,
    organization: ORGANIZATION,
    policy: orgDef.twoFactorPolicy,
    teams: teamAuth(orgDef.policy),
    maybeVerifyProof,
    maybeFetchAssetLinks,
  });
  const connectorsApi = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    ...organizationAuthz(orgDef.authzPolicy),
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
    organizationAuthz(orgDef.authzPolicy),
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
      immutableId: "11",
    });
  });

  const fns = {
    sessionSync: {
      applyEvent: mutationOf("sessionSync:_applyEvent", sessionSyncApi._applyEvent),
    },
    teams: {
      bootstrapAdmin: mutationOf("teams:bootstrapAdmin", teamsApi.bootstrapAdmin),
      setMemberTeams: mutationOf("teams:setMemberTeams", teamsApi.setMemberTeams),
    },
    twoFactor: {
      listRules: queryOf("twoFactor:listRules", twoFactorApi.listRules),
      listPending: queryOf("twoFactor:listPending", twoFactorApi.listPending),
      getChallenge: queryOf("twoFactor:getChallenge", twoFactorApi.getChallenge),
      approve: actionOf("twoFactor:approve", twoFactorApi.approve),
      deny: mutationOf("twoFactor:deny", twoFactorApi.deny),
      _commitApprove: mutationOf("twoFactor:_commitApprove", twoFactorApi._commitApprove),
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
    maybeDeviceId: Option.some("dev-alice-laptop"),
    maybeDeviceName: Option.some("Alice's MacBook Pro"),
  });
  const bobToken = await seedSyncedSession(t.run.bind(t), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-bob",
  });

  const ownerPasskey = await createTestPasskey();
  const alicePasskey = await createTestPasskey();
  const bobPasskey = await createTestPasskey();
  const syncNow = Date.now();
  await t.mutation(fns.sessionSync.applyEvent, {
    seq: 1,
    sentAt: syncNow,
    event: { kind: "syncPasskeys", accountId: "acct-owner", passkeys: [{ credentialId: ownerPasskey.credentialId, publicKey: ownerPasskey.publicKeyCose }] },
  });
  await t.mutation(fns.sessionSync.applyEvent, {
    seq: 2,
    sentAt: syncNow,
    event: { kind: "syncPasskeys", accountId: "acct-alice", passkeys: [{ credentialId: alicePasskey.credentialId, publicKey: alicePasskey.publicKeyCose }] },
  });
  await t.mutation(fns.sessionSync.applyEvent, {
    seq: 3,
    sentAt: syncNow,
    event: { kind: "syncPasskeys", accountId: "acct-bob", passkeys: [{ credentialId: bobPasskey.credentialId, publicKey: bobPasskey.publicKeySpki }] },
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

  return { t, fns, executedCalls, connectionId, ownerToken, aliceToken, bobToken, ownerPasskey, alicePasskey, bobPasskey, orgDef };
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
      repositoryGrants: [],
      workflowGrants: [],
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
      maybeWorkflowsModule: Option.none(),
      snapshot,
      maybeWorkers: Option.none(),
      maybeCompute: Option.none(),
      maybeRepositoryAccounts: Option.none(),
      maybeDependencies: Option.none(),
      maybeComments: Option.none(),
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
    const { t, fns, executedCalls, connectionId, aliceToken, bobToken, alicePasskey } = await makeRuntimeServer(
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

    // Guarded repo write via connectors:on is blocked with two_factor_required and a cryptographic challengeNonce.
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
    expect(challengeOn.challengeNonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challengeOn.argsHash).toMatch(/^[a-f0-9]{64}$/);
    expect(challengeOn.changeSummary).toBe('Commit to main: "Apply approved change" (1 file: README.md)');
    expect(challengeOn.actionLabel).toBe("Commit source");
    expect(challengeOn.resourceTypeLabel).toBe("Repositories");
    expect(challengeOn.targetLabel).toBe("apiRepo");
    expect(challengeOn.deviceId).toEqual(Option.some("dev-alice-laptop"));
    expect(challengeOn.deviceName).toEqual(Option.some("Alice's MacBook Pro"));
    expect(executedCalls).toHaveLength(2);

    // Pending challenge is visible to Alice (with challengeNonce + bound webAuthnChallenge), not to Bob (non-admin).
    const rulesList = await t.query(fns.twoFactor.listRules, { sessionToken: aliceToken });
    expect(rulesList).toHaveLength(1);
    const fetchedChallenge = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(fetchedChallenge.status).toBe("found");
    if (fetchedChallenge.status !== "found") throw new Error("Expected challenge to be found");
    expect(fetchedChallenge.challenge.challengeNonce).toBe(challengeOn.challengeNonce);
    expect(fetchedChallenge.challenge.webAuthnChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fetchedChallenge.challenge.webAuthnChallenge).not.toBe(challengeOn.challengeNonce);
    expect(challengeOn.webAuthnChallenge).toEqual(Option.some(fetchedChallenge.challenge.webAuthnChallenge));
    expect(fetchedChallenge.challenge.argsHash).toBe(challengeOn.argsHash);
    expect(fetchedChallenge.challenge.changeSummary).toBe(challengeOn.changeSummary);
    expect(fetchedChallenge.challenge.actionLabel).toBe("Commit source");
    expect(fetchedChallenge.challenge.resourceTypeLabel).toBe("Repositories");
    expect(fetchedChallenge.challenge.targetLabel).toBe("apiRepo");
    expect(Option.fromUndefinedOr(fetchedChallenge.challenge.deviceId)).toEqual(Option.some("dev-alice-laptop"));
    expect(Option.fromUndefinedOr(fetchedChallenge.challenge.deviceName)).toEqual(Option.some("Alice's MacBook Pro"));

    const bobFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challengeOn.challengeId,
      sessionToken: bobToken,
    });
    expect(bobFetched.status).toBe("missing");

    const alicePending = await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken });
    expect(alicePending.map((c) => ({ id: c.challengeId, nonce: c.challengeNonce, bound: c.webAuthnChallenge }))).toEqual([
      { id: challengeOn.challengeId, nonce: challengeOn.challengeNonce, bound: fetchedChallenge.challenge.webAuthnChallenge },
    ]);
    expect(alicePending.map((c) => Option.fromUndefinedOr(c.deviceName))).toEqual([Option.some("Alice's MacBook Pro")]);
    const bobPending = await t.query(fns.twoFactor.listPending, { sessionToken: bobToken });
    expect(bobPending).toEqual([]);

    // Bob cannot approve Alice's human challenge.
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challengeOn.challengeId,
        verification: { method: "passkey", proof: "bob-proof" },
        sessionToken: bobToken,
      }),
    ).rejects.toThrow(/TwoFactorAccessRefused/);

    // Empty proof is refused.
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challengeOn.challengeId,
        verification: { method: "passkey", proof: "   " },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationRequired/);

    // Unverified arbitrary proof string is refused by the default cryptographic verifier.
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challengeOn.challengeId,
        verification: { method: "passkey", proof: "alice-passkey-assertion-1" },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);

    // Alice approves with a cryptographically signed passkey assertion over webAuthnChallenge, then retries connectors:on.
    const aliceAssertionOn = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: fetchedChallenge.challenge.webAuthnChallenge,
    });
    const approvedOn = await t.action(fns.twoFactor.approve, {
      challengeId: challengeOn.challengeId,
      verification: { method: "passkey", assertion: aliceAssertionOn },
      sessionToken: aliceToken,
    });
    expect(approvedOn.status).toBe("approved");
    expect(Option.fromUndefinedOr(approvedOn.verificationCredentialId)).toEqual(Option.some(alicePasskey.credentialId));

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

    // Same enforcement applies to connectors:call (approving via JSON-encoded proof string).
    const blockedCall = await t.action(fns.connectors.call, {
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      sessionToken: aliceToken,
    });
    const challengeCall = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(blockedCall);
    expect(challengeCall.deviceId).toEqual(Option.some("dev-alice-laptop"));
    expect(challengeCall.deviceName).toEqual(Option.some("Alice's MacBook Pro"));
    const fetchedCall = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challengeCall.challengeId,
      sessionToken: aliceToken,
    });
    if (fetchedCall.status !== "found") throw new Error("Expected connectors:call challenge to be found");
    const aliceAssertionCall = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: fetchedCall.challenge.webAuthnChallenge,
    });
    await t.action(fns.twoFactor.approve, {
      challengeId: challengeCall.challengeId,
      verification: { method: "webauthn", proof: JSON.stringify(aliceAssertionCall) },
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
    expect(agentRes).toEqual({ status: "committed", id: "11" });
    expect(executedCalls).toHaveLength(5);
  });

  test("agent-only require2FA blocks agent actions until a human with authority approves while allowing human actions", async () => {
    const { t, fns, executedCalls, ownerToken, aliceToken, ownerPasskey } = await makeRuntimeServer(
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
    expect(agentRead).toEqual({ status: "found", resource: { id: "11" } });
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

    // Retrying while pending reuses the same challengeId and challengeNonce without duplicating rows.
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
    expect(retryPending.challengeNonce).toBe(challenge.challengeNonce);

    // Unprivileged member (engineering) cannot see or approve the agent challenge.
    expect(await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken })).toEqual([]);
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge.challengeId,
        verification: { method: "passkey", proof: "alice-proof" },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorAccessRefused/);

    // Admin sees and approves the pending agent challenge with a real WebAuthn assertion over webAuthnChallenge.
    expect(challenge.deviceId).toEqual(Option.none());
    expect(challenge.deviceName).toEqual(Option.none());
    expect(challenge.webAuthnChallenge).toEqual(Option.none());
    const adminPending = await t.query(fns.twoFactor.listPending, { sessionToken: ownerToken });
    expect(adminPending.map((c) => c.challengeId)).toEqual([challenge.challengeId]);
    const maybePendingAgent = Array.head(adminPending);
    if (Option.isNone(maybePendingAgent)) throw new Error("Expected admin pending agent challenge");
    expect("deviceId" in maybePendingAgent.value).toBe(false);
    expect("deviceName" in maybePendingAgent.value).toBe(false);
    const ownerAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: ownerPasskey,
      challenge: maybePendingAgent.value.webAuthnChallenge,
    });
    await t.action(fns.twoFactor.approve, {
      challengeId: challenge.challengeId,
      verification: { method: "webauthn", assertion: ownerAssertion },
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
    expect(allowedAgent).toEqual({ status: "committed", id: "11" });
    expect(executedCalls).toHaveLength(3);

    // A subsequent agent call requires a fresh approval with a distinct challengeNonce (single-use consumption).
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
    expect(nextBlocked.challengeNonce).not.toBe(challenge.challengeNonce);
  });

  test("shared human and agent require2FA blocks both actors and honors denial", async () => {
    const critical = [git.permissions.repository["write-source"](apiRepo)];
    const { t, fns, executedCalls, ownerToken, aliceToken, alicePasskey } = await makeRuntimeServer(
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

    // Approving human challenge with a real passkey assertion over webAuthnChallenge allows human call.
    const fetchedHuman = await t.query(fns.twoFactor.getChallenge, {
      challengeId: humanChallenge.challengeId,
      sessionToken: aliceToken,
    });
    if (fetchedHuman.status !== "found") throw new Error("Expected human challenge to be found");
    const aliceAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: fetchedHuman.challenge.webAuthnChallenge,
    });
    await t.action(fns.twoFactor.approve, {
      challengeId: humanChallenge.challengeId,
      verification: { method: "passkey", assertion: aliceAssertion },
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
    expect(agentRes).toEqual({ status: "committed", id: "11" });
    expect(executedCalls).toHaveLength(3);
  });

  test("snapshots optional deviceName onto 2FA challenges and exposes or omits it cleanly in listPending and getChallenge", async () => {
    const { t, fns, ownerToken, aliceToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
        agent: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    // 1. Named human session exposes both deviceId and deviceName on two_factor_required, getChallenge, and listPending.
    const aliceBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: aliceToken,
      }),
    );
    expect(aliceBlocked.deviceId).toEqual(Option.some("dev-alice-laptop"));
    expect(aliceBlocked.deviceName).toEqual(Option.some("Alice's MacBook Pro"));

    const aliceFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: aliceBlocked.challengeId,
      sessionToken: ownerToken,
    });
    expect(aliceFetched.status).toBe("found");
    if (aliceFetched.status !== "found") throw new Error("Expected Alice challenge to be found");
    expect(Option.fromUndefinedOr(aliceFetched.challenge.deviceId)).toEqual(Option.some("dev-alice-laptop"));
    expect(Option.fromUndefinedOr(aliceFetched.challenge.deviceName)).toEqual(Option.some("Alice's MacBook Pro"));

    // 2. Human session with deviceId but no deviceName exposes deviceId and strictly omits deviceName.
    const bobUnnamedDeviceToken = await seedSyncedSession(t.run.bind(t), {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-bob",
      maybeSessionId: Option.some("sess-bob-unnamed-device"),
      maybeDeviceId: Option.some("dev-bob-unnamed"),
    });
    const bobBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: bobUnnamedDeviceToken,
      }),
    );
    expect(bobBlocked.deviceId).toEqual(Option.some("dev-bob-unnamed"));
    expect(bobBlocked.deviceName).toEqual(Option.none());

    const bobFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: bobBlocked.challengeId,
      sessionToken: ownerToken,
    });
    expect(bobFetched.status).toBe("found");
    if (bobFetched.status !== "found") throw new Error("Expected Bob challenge to be found");
    expect(Option.fromUndefinedOr(bobFetched.challenge.deviceId)).toEqual(Option.some("dev-bob-unnamed"));
    expect("deviceName" in bobFetched.challenge).toBe(false);

    // 3. Agent request strictly omits both deviceId and deviceName.
    const agentBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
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
    expect(agentBlocked.deviceId).toEqual(Option.none());
    expect(agentBlocked.deviceName).toEqual(Option.none());

    const agentFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: agentBlocked.challengeId,
      sessionToken: ownerToken,
    });
    expect(agentFetched.status).toBe("found");
    if (agentFetched.status !== "found") throw new Error("Expected agent challenge to be found");
    expect("deviceId" in agentFetched.challenge).toBe(false);
    expect("deviceName" in agentFetched.challenge).toBe(false);

    // 4. listPending surfaces deviceName when present and omits the key cleanly when absent.
    const pending = await t.query(fns.twoFactor.listPending, { sessionToken: ownerToken });
    const maybeAliceSummary = Array.findFirst(pending, (c) => c.challengeId === aliceBlocked.challengeId);
    const maybeBobSummary = Array.findFirst(pending, (c) => c.challengeId === bobBlocked.challengeId);
    const maybeAgentSummary = Array.findFirst(pending, (c) => c.challengeId === agentBlocked.challengeId);
    if (Option.isNone(maybeAliceSummary) || Option.isNone(maybeBobSummary) || Option.isNone(maybeAgentSummary)) {
      throw new Error("Expected Alice, Bob, and agent challenges in listPending");
    }
    expect(Option.fromUndefinedOr(maybeAliceSummary.value.deviceName)).toEqual(Option.some("Alice's MacBook Pro"));
    expect(Option.fromUndefinedOr(maybeBobSummary.value.deviceId)).toEqual(Option.some("dev-bob-unnamed"));
    expect("deviceName" in maybeBobSummary.value).toBe(false);
    expect("deviceId" in maybeAgentSummary.value).toBe(false);
    expect("deviceName" in maybeAgentSummary.value).toBe(false);

    // 5. deviceName is snapshotted at challenge creation: clearing it on syncedSessions preserves existing challenges while new challenges omit it.
    const dynamicRaw = "jive_session_dynamic_device_name";
    const dynamicToken = await deriveOrgSessionToken(dynamicRaw, ORGANIZATION);
    const dynamicHash = await deriveOrgSessionTokenHash(dynamicRaw, ORGANIZATION);
    const syncNow = Date.now();
    const expiresAt = syncNow + 3_600_000;
    await t.mutation(fns.sessionSync.applyEvent, {
      seq: 10,
      sentAt: syncNow,
      event: {
        kind: "upsert",
        session: {
          sessionId: "sess-alice-dynamic",
          accountId: "acct-alice",
          orgTokenHash: dynamicHash,
          deviceId: "dev-alice-studio",
          deviceName: "Initial Studio",
          expiresAt,
        },
      },
    });
    const firstDynamic = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS, title: "First dynamic change" },
        sessionToken: dynamicToken,
      }),
    );
    expect(firstDynamic.deviceName).toEqual(Option.some("Initial Studio"));

    await t.mutation(fns.sessionSync.applyEvent, {
      seq: 11,
      sentAt: syncNow,
      event: {
        kind: "upsert",
        session: {
          sessionId: "sess-alice-dynamic",
          accountId: "acct-alice",
          orgTokenHash: dynamicHash,
          deviceId: "dev-alice-studio",
          expiresAt,
        },
      },
    });

    const firstDynamicFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: firstDynamic.challengeId,
      sessionToken: ownerToken,
    });
    expect(firstDynamicFetched.status).toBe("found");
    if (firstDynamicFetched.status !== "found") throw new Error("Expected first dynamic challenge to be found");
    expect(Option.fromUndefinedOr(firstDynamicFetched.challenge.deviceName)).toEqual(Option.some("Initial Studio"));

    const secondDynamic = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS, title: "Second dynamic change" },
        sessionToken: dynamicToken,
      }),
    );
    expect(secondDynamic.deviceId).toEqual(Option.some("dev-alice-studio"));
    expect(secondDynamic.deviceName).toEqual(Option.none());
    const secondDynamicFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: secondDynamic.challengeId,
      sessionToken: ownerToken,
    });
    expect(secondDynamicFetched.status).toBe("found");
    if (secondDynamicFetched.status !== "found") throw new Error("Expected second dynamic challenge to be found");
    expect(Option.fromUndefinedOr(secondDynamicFetched.challenge.deviceId)).toEqual(Option.some("dev-alice-studio"));
    expect("deviceName" in secondDynamicFetched.challenge).toBe(false);
  });
});

describe("cryptographic WebAuthn/passkey assertion verification", () => {
  test("verifies valid ES256 (COSE & SPKI) and RS256 assertions and rejects tampered inputs", async () => {
    const passkey = await createTestPasskey();
    const challenge = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const valid = await signTestWebAuthnAssertion({ ...SIGN_ASSERTION_DEFAULTS, passkey, challenge });
    const toDecoded = (payload: WebAuthnAssertionPayload) => ({
      id: payload.id,
      maybeRawId: Option.fromUndefinedOr(payload.rawId),
      type: payload.type,
      response: {
        clientDataJSON: payload.response.clientDataJSON,
        authenticatorData: payload.response.authenticatorData,
        signature: payload.response.signature,
        maybeUserHandle: Option.fromUndefinedOr(payload.response.userHandle),
      },
    });

    // Valid ES256 with COSE_Key (matching @jive-sh/server passkeys.publicKey) and SPKI.
    const coseOk = await verifyWebAuthnAssertion({
      assertion: toDecoded(valid),
      credential: { credentialId: passkey.credentialId, publicKey: passkey.publicKeyCose },
      expectedChallenge: challenge,
      expectedRpId: DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
      expectedOrigins: [DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN],
      requireUserVerification: true,
    });
    expect(coseOk).toEqual({ verified: true, credentialId: passkey.credentialId, signCount: 1 });

    const spkiOk = await verifyWebAuthnAssertion({
      assertion: toDecoded(valid),
      credential: { credentialId: passkey.credentialId, publicKey: passkey.publicKeySpki },
      expectedChallenge: challenge,
      expectedRpId: DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
      expectedOrigins: [DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN],
      requireUserVerification: true,
    });
    expect(spkiOk).toEqual({ verified: true, credentialId: passkey.credentialId, signCount: 1 });

    // Valid RS256 SPKI assertion.
    const rsaGenerated = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in rsaGenerated)) throw new Error("Expected RSA key pair");
    const rsaSpki = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", rsaGenerated.publicKey)));
    const rsaClientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin: DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN }));
    const rsaRpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID)));
    const rsaAuthData = new Uint8Array(new ArrayBuffer(37));
    rsaAuthData.set(rsaRpHash, 0);
    rsaAuthData[32] = 0x05;
    const rsaClientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", rsaClientData));
    const rsaSigned = new Uint8Array(new ArrayBuffer(rsaAuthData.byteLength + rsaClientHash.byteLength));
    rsaSigned.set(rsaAuthData, 0);
    rsaSigned.set(rsaClientHash, rsaAuthData.byteLength);
    const rsaSig = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, rsaGenerated.privateKey, rsaSigned));
    const rsaOk = await verifyWebAuthnAssertion({
      assertion: {
        id: "rsa-cred-1",
        maybeRawId: Option.some("rsa-cred-1"),
        type: "public-key",
        response: {
          clientDataJSON: toBase64Url(rsaClientData),
          authenticatorData: toBase64Url(rsaAuthData),
          signature: toBase64Url(rsaSig),
          maybeUserHandle: Option.none(),
        },
      },
      credential: { credentialId: "rsa-cred-1", publicKey: rsaSpki },
      expectedChallenge: challenge,
      expectedRpId: DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
      expectedOrigins: [DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN],
      requireUserVerification: true,
    });
    expect(rsaOk).toEqual({ verified: true, credentialId: "rsa-cred-1", signCount: 0 });

    // Rejects wrong type ("webauthn.create"), crossOrigin: true, missing UP, missing UV, and malformed DER.
    const wrongType = await signTestWebAuthnAssertion({ ...SIGN_ASSERTION_DEFAULTS, passkey, challenge, type: "webauthn.create" });
    const wrongTypeOutcome = await verifyWebAuthnAssertion({
      assertion: toDecoded(wrongType),
      credential: { credentialId: passkey.credentialId, publicKey: passkey.publicKeyCose },
      expectedChallenge: challenge,
      expectedRpId: DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
      expectedOrigins: [DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN],
      requireUserVerification: true,
    });
    expect(wrongTypeOutcome.verified).toBe(false);

    const crossOrigin = await signTestWebAuthnAssertion({ ...SIGN_ASSERTION_DEFAULTS, passkey, challenge, crossOrigin: true });
    const crossOriginOutcome = await verifyWebAuthnAssertion({
      assertion: toDecoded(crossOrigin),
      credential: { credentialId: passkey.credentialId, publicKey: passkey.publicKeyCose },
      expectedChallenge: challenge,
      expectedRpId: DEFAULT_TWO_FACTOR_WEBAUTHN_RP_ID,
      expectedOrigins: [DEFAULT_TWO_FACTOR_WEBAUTHN_ORIGIN],
      requireUserVerification: true,
    });
    expect(crossOriginOutcome.verified).toBe(false);

    expect(Option.isNone(derEcdsaToRawP256(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01])))).toBe(true);
    expect(Option.isNone(derEcdsaToRawP256(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01])))).toBe(true);
  });

  test("rejects wrong challenge, RP ID, origin, UP/UV flags, signature, wrong-user passkey, and replayed assertions", async () => {
    const { t, fns, aliceToken, bobToken, alicePasskey, bobPasskey } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    const challenge1 = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: aliceToken,
      }),
    );
    const fetched1 = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challenge1.challengeId,
      sessionToken: aliceToken,
    });
    if (fetched1.status !== "found") throw new Error("Expected challenge1 to be found");
    const boundChallenge1 = fetched1.challenge.webAuthnChallenge;

    // 0. Signing the raw challengeNonce (instead of the bound webAuthnChallenge) -> refused.
    const rawNonceAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: challenge1.challengeNonce,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: rawNonceAssertion },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/challenge mismatch/);

    // 1. Wrong random challenge -> refused.
    const wrongChallenge = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: wrongChallenge },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/challenge mismatch/);

    // 2. Wrong RP ID -> refused.
    const wrongRpId = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: boundChallenge1,
      rpId: "evil.example.com",
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: wrongRpId },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/RP ID hash/);

    // 3. Wrong origin -> refused.
    const wrongOrigin = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: boundChallenge1,
      origin: "https://evil.example.com",
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: wrongOrigin },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/origin/);

    // 4. Missing UP flag (flags = 0x04) -> refused.
    const missingUp = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: boundChallenge1,
      flags: 0x04,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: missingUp },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/User Present/);

    // 5. Missing UV flag (flags = 0x01) -> refused.
    const missingUv = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: boundChallenge1,
      flags: 0x01,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: missingUv },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/User Verified/);

    // 6. Invalid signature (signed with a different unregistered private key under Alice's credentialId) -> refused.
    const rogueKey = await createTestPasskey();
    const invalidSig = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: { ...alicePasskey, privateKey: rogueKey.privateKey },
      challenge: boundChallenge1,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: invalidSig },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/signature verification failed/);

    // 7. Wrong-user passkey assertion (Bob's validly registered passkey signed for Alice's challenge, submitted by Alice) -> refused.
    const bobsAssertionForAlice = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: bobPasskey,
      challenge: boundChallenge1,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: bobsAssertionForAlice },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/not registered to the approving account/);

    // 8. Unconfigured TOTP fails closed by default.
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "totp", proof: "123456" },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);

    // 9. Valid assertion approves challenge1, then replaying it on challenge1 fails (not pending).
    const validAssertion1 = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: boundChallenge1,
    });
    const approved1 = await t.action(fns.twoFactor.approve, {
      challengeId: challenge1.challengeId,
      verification: { method: "passkey", assertion: validAssertion1 },
      sessionToken: aliceToken,
    });
    expect(approved1.status).toBe("approved");

    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge1.challengeId,
        verification: { method: "passkey", assertion: validAssertion1 },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorChallengeNotPending/);

    // Consume challenge1 and open a fresh challenge2; replaying validAssertion1 against challenge2 fails due to fresh bound challenge.
    const allowed1 = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      twoFactorApprovalId: challenge1.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowed1.status).toBe("answered");

    const challenge2 = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: aliceToken,
      }),
    );
    expect(challenge2.challengeNonce).not.toBe(challenge1.challengeNonce);
    const fetched2 = await t.query(fns.twoFactor.getChallenge, {
      challengeId: challenge2.challengeId,
      sessionToken: aliceToken,
    });
    if (fetched2.status !== "found") throw new Error("Expected challenge2 to be found");
    expect(fetched2.challenge.webAuthnChallenge).not.toBe(boundChallenge1);
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge2.challengeId,
        verification: { method: "passkey", assertion: validAssertion1 },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/challenge mismatch/);

    // Removing Alice's passkey via sessionSync immediately revokes its ability to approve challenges.
    await t.mutation(fns.sessionSync.applyEvent, {
      seq: 10,
      sentAt: Date.now(),
      event: { kind: "syncPasskeys", accountId: "acct-alice", passkeys: [] },
    });
    const aliceAssertion2 = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: fetched2.challenge.webAuthnChallenge,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge2.challengeId,
        verification: { method: "passkey", assertion: aliceAssertion2 },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/not registered to the approving account/);

    // Bob's SPKI passkey works for Bob's own challenge (with deviceId absent when not set on session).
    const bobChallenge = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: bobToken,
      }),
    );
    expect(bobChallenge.deviceId).toEqual(Option.none());
    expect(bobChallenge.deviceName).toEqual(Option.none());
    const fetchedBob = await t.query(fns.twoFactor.getChallenge, {
      challengeId: bobChallenge.challengeId,
      sessionToken: bobToken,
    });
    if (fetchedBob.status !== "found") throw new Error("Expected bobChallenge to be found");
    expect("deviceId" in fetchedBob.challenge).toBe(false);
    expect("deviceName" in fetchedBob.challenge).toBe(false);
    const bobAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: bobPasskey,
      challenge: fetchedBob.challenge.webAuthnChallenge,
    });
    const bobApproved = await t.action(fns.twoFactor.approve, {
      challengeId: bobChallenge.challengeId,
      verification: { method: "passkey", assertion: bobAssertion },
      sessionToken: bobToken,
    });
    expect(bobApproved.status).toBe("approved");
  });

  test("preserves injectable maybeVerifyProof for custom TOTP or verifier integrations", async () => {
    const seenNonces: Array<string> = [];
    const customVerifier: VerifyTwoFactorProof = ({ challengeNonce, verification }) => {
      seenNonces.push(challengeNonce);
      return verification.method === "totp" && Option.contains(Option.fromUndefinedOr(verification.proof), "654321");
    };
    const { t, fns, aliceToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
      Option.some(customVerifier),
    );

    const challenge = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: aliceToken,
      }),
    );

    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: challenge.challengeId,
        verification: { method: "totp", proof: "000000" },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);

    const approved = await t.action(fns.twoFactor.approve, {
      challengeId: challenge.challengeId,
      verification: { method: "totp", proof: "654321" },
      sessionToken: aliceToken,
    });
    expect(approved.status).toBe("approved");
    expect(seenNonces).toEqual([challenge.challengeNonce, challenge.challengeNonce]);
  });

  test("binds exact action arguments and approver identity into fingerprint and webAuthnChallenge", async () => {
    const hashA = await hashActionArgs({ a: 1, b: { y: 2, x: 3 }, sessionToken: "jive_org_1" });
    const hashB = await hashActionArgs({ b: { x: 3, y: 2 }, a: 1, twoFactorApprovalId: "tfa_prev" });
    const hashC = await hashActionArgs({ a: 1, b: { x: 3, y: 99 } });
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);

    const { t, fns, executedCalls, ownerToken, aliceToken, ownerPasskey, alicePasskey } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    const readmeArgs = { id: "acme/api", ...COMMIT_ARGS };
    const otherFileArgs = {
      id: "acme/api",
      ...COMMIT_ARGS,
      title: "Modify workflow",
      files: [{ path: ".github/workflows/release.yml", contents: "changed" }],
    };

    const readmeChallenge = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: readmeArgs,
        sessionToken: aliceToken,
      }),
    );

    // Owner and Alice receive distinct approver-bound webAuthnChallenges for the same challenge row.
    const aliceFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: readmeChallenge.challengeId,
      sessionToken: aliceToken,
    });
    const ownerFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: readmeChallenge.challengeId,
      sessionToken: ownerToken,
    });
    if (aliceFetched.status !== "found" || ownerFetched.status !== "found") {
      throw new Error("Expected challenge visible to Alice and Owner");
    }
    expect(aliceFetched.challenge.webAuthnChallenge).not.toBe(ownerFetched.challenge.webAuthnChallenge);

    // Owner signing Alice's webAuthnChallenge fails verification.
    const wrongApproverAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: ownerPasskey,
      challenge: aliceFetched.challenge.webAuthnChallenge,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: readmeChallenge.challengeId,
        verification: { method: "passkey", assertion: wrongApproverAssertion },
        sessionToken: ownerToken,
      }),
    ).rejects.toThrow(/challenge mismatch/);

    // Alice approves the README.md commit challenge.
    const aliceAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: aliceFetched.challenge.webAuthnChallenge,
    });
    await t.action(fns.twoFactor.approve, {
      challengeId: readmeChallenge.challengeId,
      verification: { method: "passkey", assertion: aliceAssertion },
      sessionToken: aliceToken,
    });

    // Attempting to spend the README.md approval on a different file commit is refused (explicit approval ID)
    // and opens a separate pending challenge (without approval ID) rather than consuming the README.md approval.
    const crossExplicit = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: otherFileArgs,
      twoFactorApprovalId: readmeChallenge.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(crossExplicit).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(0);

    const crossImplicit = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: otherFileArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(crossImplicit.challengeId).not.toBe(readmeChallenge.challengeId);
    expect(crossImplicit.argsHash).not.toBe(readmeChallenge.argsHash);
    expect(executedCalls).toHaveLength(0);

    // The original README.md approval still succeeds for the exact README.md commit.
    const allowedOriginal = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: readmeArgs,
      twoFactorApprovalId: readmeChallenge.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedOriginal.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);
  });

  test("generates secret-free approval summaries and human-readable labels including wildcard targets", () => {
    expect(summarizeActionArgs({})).toBe("No arguments");
    expect(summarizeActionArgs(COMMIT_ARGS)).toBe('Commit to main: "Apply approved change" (1 file: README.md)');
    expect(
      summarizeActionArgs({
        branch: "release",
        title: "Update service",
        files: [
          { path: "a.ts", contents: "TOP_SECRET_FILE_BODY" },
          { path: "b.ts", contents: "ANOTHER_SECRET" },
        ],
        deletions: ["old.ts"],
        apiKey: "sk-secret-1",
      }),
    ).toBe('Commit to release: "Update service" (2 files: a.ts, b.ts; 1 deletion: old.ts)');

    const redactedSummary = summarizeActionArgs({
      name: "prod-worker",
      region: "nyc3",
      secretValue: "s-val-1",
      accessToken: "t-val-2",
      password: "p-val-3",
      passwd: "p-val-4",
      apiKey: "k-val-5",
      authorization: "a-val-6",
      cookie: "c-val-7",
      credential: "cr-val-8",
      privatePem: "pr-val-9",
      bearer: "b-val-10",
      signature: "sig-val-11",
      proof: "prf-val-12",
      nested: { clientSecret: "nested-secret-13", safeFlag: true },
    });
    expect(redactedSummary).toContain('name="prod-worker"');
    expect(redactedSummary).toContain('region="nyc3"');
    expect(redactedSummary).toContain("nested={safeFlag}");
    expect(redactedSummary.length).toBeLessThanOrEqual(200);
    for (const leaked of [
      "s-val-1",
      "t-val-2",
      "p-val-3",
      "p-val-4",
      "k-val-5",
      "a-val-6",
      "c-val-7",
      "cr-val-8",
      "pr-val-9",
      "b-val-10",
      "sig-val-11",
      "prf-val-12",
      "nested-secret-13",
    ]) {
      expect(redactedSummary).not.toContain(leaked);
    }

    expect(summarizeActionArgs({ secretToken: "only-secret" })).toBe("Sensitive fields redacted");
    expect(humanizeActionLabel("commitSource", "write-source")).toBe("Commit source");
    expect(humanizeActionLabel("remove", "administer")).toBe("Remove");
    expect(humanizeActionLabel("", "write-source")).toBe("Write source");
    expect(humanizeResourceTypeLabel("repository", Option.some("Repositories"))).toBe("Repositories");
    expect(humanizeResourceTypeLabel("repository", Option.none())).toBe("Repository");
    expect(humanizeResourceTypeLabel("worker", Option.none())).toBe("Worker");
    expect(
      humanizeTargetLabel({
        instance: "*",
        resourceTypeLabel: "Repositories",
        connectorMount: "github",
        maybeResourceName: Option.none(),
      }),
    ).toBe("All repositories");
    expect(
      humanizeTargetLabel({
        instance: "*",
        resourceTypeLabel: "Worker",
        connectorMount: "computeDigitalOcean",
        maybeResourceName: Option.none(),
      }),
    ).toBe("All workers");
    expect(
      humanizeTargetLabel({
        instance: "acme/api",
        resourceTypeLabel: "Repositories",
        connectorMount: "github",
        maybeResourceName: Option.some("apiRepo"),
      }),
    ).toBe("apiRepo");
    expect(
      humanizeTargetLabel({
        instance: "acme/web",
        resourceTypeLabel: "Repositories",
        connectorMount: "github",
        maybeResourceName: Option.none(),
      }),
    ).toBe("acme/web");
  });

  test("fails closed in workflows:callResource when run or bound resource is missing under an agent 2FA rule", async () => {
    const { t, fns, executedCalls } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        agent: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    const missingRun = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(missingRun).reason).toContain("running step");
    expect(executedCalls).toHaveLength(0);

    const unboundResource = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "unbound-repo",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(unboundResource).status).toBe("refused");
    expect(executedCalls).toHaveLength(0);
  });

  test("keeps fresh pending challenges visible in listPending past >200 expired rows and marks expired rows", async () => {
    const { t, fns, aliceToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    const expiredAt = Date.now() - 60_000;
    await t.run(async ({ db }) => {
      for (let i = 0; i < 205; i += 1) {
        await db.insert("twoFactorChallenges", {
          organization: ORGANIZATION,
          challengeId: `tfa_expired_${i}`,
          challengeNonce: `nonce_${i}`,
          fingerprint: `stale_fp_${i}`,
          argsHash: `stale_hash_${i}`,
          actor: "human",
          requestedBy: "account:acct-alice",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "acme/api",
          permission: "write-source",
          functionName: "commitSource",
          changeSummary: "Old change",
          actionLabel: "Commit source",
          resourceTypeLabel: "Repositories",
          targetLabel: "apiRepo",
          status: "pending",
          createdAt: expiredAt - 1000,
          expiresAt: expiredAt,
        });
      }
    });

    const fresh = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: aliceToken,
      }),
    );

    const pending = await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken });
    expect(pending.map((row) => row.challengeId)).toEqual([fresh.challengeId]);

    // Explicitly passing an expired challengeId transitions that row to status: "expired".
    const expiredId = "tfa_expired_same_fp";
    await t.run(async ({ db }) => {
      const maybeBase = Option.fromNullOr(
        await db
          .query("twoFactorChallenges")
          .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", fresh.challengeId))
          .first(),
      );
      if (Option.isNone(maybeBase)) throw new Error("Expected fresh challenge row");
      const base = maybeBase.value;
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: expiredId,
        challengeNonce: "expired_nonce",
        fingerprint: base.fingerprint,
        argsHash: fresh.argsHash,
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        ...Record.getSomes({
          connectionId: Option.fromUndefinedOr(base.connectionId),
          submittedArgsHash: Option.fromUndefinedOr(base.submittedArgsHash),
        }),
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        status: "pending",
        createdAt: expiredAt - 1000,
        expiresAt: expiredAt,
      });
    });

    const expiredRetry = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS },
      twoFactorApprovalId: expiredId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(expiredRetry).reason).toContain("has expired");

    const maybeUpdatedStatus = await t.run(async ({ db }) => {
      const maybeRow = Option.fromNullOr(
        await db
          .query("twoFactorChallenges")
          .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", expiredId))
          .first(),
      );
      return Option.map(maybeRow, (doc) => doc.status);
    });
    expect(maybeUpdatedStatus).toEqual(Option.some("expired"));
  });

  test("enforces denial cooldown so denied agent calls do not reopen identical pending challenges", async () => {
    const { t, fns, executedCalls, ownerToken } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        agent: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    const initial = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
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

    const denied = await t.mutation(fns.twoFactor.deny, {
      challengeId: initial.challengeId,
      sessionToken: ownerToken,
    });
    expect(denied.status).toBe("denied");

    // Retrying the exact same agent call WITHOUT twoFactorApprovalId is refused during denial cooldown
    // and does NOT create a new pending challenge.
    const retryAfterDeny = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(retryAfterDeny).reason).toContain("was denied");
    expect(await t.query(fns.twoFactor.listPending, { sessionToken: ownerToken })).toEqual([]);
    expect(executedCalls).toHaveLength(0);

    // A different change (distinct argsHash) is allowed to open its own fresh pending challenge.
    const distinctChange = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: { ...COMMIT_ARGS, title: "Different approved change", files: [{ path: "CHANGELOG.md", contents: "new" }] },
      }),
    );
    expect(distinctChange.challengeId).not.toBe(initial.challengeId);
    expect(distinctChange.argsHash).not.toBe(initial.argsHash);
    expect((await t.query(fns.twoFactor.listPending, { sessionToken: ownerToken })).map((row) => row.challengeId)).toEqual([distinctChange.challengeId]);
  });

  test("accepts authorized Android passkey origins via assetlinks.json, rejects unauthorized apps, and skips fetches for browser origins", async () => {
    const authorizedFingerprint = "00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:10:20:30:40:50:60:70:80:90:A0:B0:C0:D0:E0:F0:01";
    const handleUrlsOnlyFingerprint = "AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA:AA";
    const unauthorizedFingerprint = "FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:01:02:03:04:05:06:07:08:09:0A:0B:0C:0D:0E:0F:10";

    const authorizedOrigin = androidOriginOfFingerprint(authorizedFingerprint);
    const handleUrlsOnlyOrigin = androidOriginOfFingerprint(handleUrlsOnlyFingerprint);
    const unauthorizedOrigin = androidOriginOfFingerprint(unauthorizedFingerprint);
    expect(authorizedOrigin).toMatch(/^android:apk-key-hash:[A-Za-z0-9_-]{43}$/);
    expect(authorizedOrigin).not.toContain("=");

    const fetchedUrls: Array<string> = [];
    const fetchAssetLinks: FetchAssetLinks = async (url) => {
      fetchedUrls.push(url);
      return {
        ok: true,
        json: async () => [
          {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
              namespace: "android_app",
              package_name: "sh.jive.links_only",
              sha256_cert_fingerprints: [handleUrlsOnlyFingerprint],
            },
          },
          {
            relation: ["delegate_permission/common.get_login_creds"],
            target: {
              namespace: "web",
              site: "https://jive.sh",
              sha256_cert_fingerprints: [unauthorizedFingerprint],
            },
          },
          {
            relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
            target: {
              namespace: "android_app",
              package_name: "sh.jive.app",
              sha256_cert_fingerprints: [authorizedFingerprint],
            },
          },
        ],
      };
    };

    const { t, fns, executedCalls, aliceToken, alicePasskey } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
      Option.none(),
      Option.some(fetchAssetLinks),
    );

    const openChallenge = async (title: string) => {
      const blocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
        await t.action(fns.connectors.on, {
          provider: "git-host",
          resource: "repository",
          action: "commitSource",
          args: { id: "acme/api", ...COMMIT_ARGS, title },
          sessionToken: aliceToken,
        }),
      );
      const fetched = await t.query(fns.twoFactor.getChallenge, {
        challengeId: blocked.challengeId,
        sessionToken: aliceToken,
      });
      if (fetched.status !== "found") throw new Error("Expected challenge to be found");
      return fetched.challenge;
    };

    // 1. Browser origin makes ZERO assetlinks.json fetches.
    const browserChallenge = await openChallenge("Browser origin approval");
    const browserAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: browserChallenge.webAuthnChallenge,
    });
    const browserApproved = await t.action(fns.twoFactor.approve, {
      challengeId: browserChallenge.challengeId,
      verification: { method: "passkey", assertion: browserAssertion },
      sessionToken: aliceToken,
    });
    expect(browserApproved.status).toBe("approved");
    expect(fetchedUrls).toEqual([]);

    // 2. Unauthorized Android app hash (not in assetlinks.json) and app lacking get_login_creds are refused.
    const androidChallenge = await openChallenge("Android origin approval");
    const unauthorizedAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: androidChallenge.webAuthnChallenge,
      origin: unauthorizedOrigin,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: androidChallenge.challengeId,
        verification: { method: "passkey", assertion: unauthorizedAssertion },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/origin.*is not allowed/);
    expect(fetchedUrls).toEqual(["https://jive.sh/.well-known/assetlinks.json"]);

    const handleUrlsOnlyAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: androidChallenge.webAuthnChallenge,
      origin: handleUrlsOnlyOrigin,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: androidChallenge.challengeId,
        verification: { method: "passkey", assertion: handleUrlsOnlyAssertion },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/origin.*is not allowed/);

    // 3. Authorized Android app origin passes with real ECDSA P-256 signature, RP ID, bound challenge, UP/UV, and synced passkey.
    const authorizedAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: androidChallenge.webAuthnChallenge,
      origin: authorizedOrigin,
    });
    const androidApproved = await t.action(fns.twoFactor.approve, {
      challengeId: androidChallenge.challengeId,
      verification: { method: "passkey", assertion: authorizedAssertion },
      sessionToken: aliceToken,
    });
    expect(androidApproved.status).toBe("approved");
    expect(Option.fromUndefinedOr(androidApproved.verificationCredentialId)).toEqual(Option.some(alicePasskey.credentialId));

    const allowedAfterAndroid = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { id: "acme/api", ...COMMIT_ARGS, title: "Android origin approval" },
      twoFactorApprovalId: androidChallenge.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedAfterAndroid.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);

    // 4. Asset links fetch failure fails closed with TwoFactorVerificationFailed.
    const failingFetch: FetchAssetLinks = async () => ({
      ok: false,
      json: async () => [],
    });
    const failing = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
      Option.none(),
      Option.some(failingFetch),
    );
    const blockedFail = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await failing.t.action(failing.fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS },
        sessionToken: failing.aliceToken,
      }),
    );
    const fetchedFail = await failing.t.query(failing.fns.twoFactor.getChallenge, {
      challengeId: blockedFail.challengeId,
      sessionToken: failing.aliceToken,
    });
    if (fetchedFail.status !== "found") throw new Error("Expected failing challenge to be found");
    const failingAndroidAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: failing.alicePasskey,
      challenge: fetchedFail.challenge.webAuthnChallenge,
      origin: authorizedOrigin,
    });
    await expect(
      failing.t.action(failing.fns.twoFactor.approve, {
        challengeId: blockedFail.challengeId,
        verification: { method: "passkey", assertion: failingAndroidAssertion },
        sessionToken: failing.aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);
  });

  test("enforces atomic _commitApprove transactional invariants and returns serverNow on all challenge summaries", async () => {
    const { t, fns, aliceToken, bobToken, alicePasskey } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );

    const before = Date.now();
    const blocked1 = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS, title: "Concurrent approve test" },
        sessionToken: aliceToken,
      }),
    );

    const pending = await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken });
    const maybeFirstPending = Array.head(pending);
    if (Option.isNone(maybeFirstPending)) throw new Error("Expected pending challenge in listPending");
    expect(maybeFirstPending.value.serverNow).toBeGreaterThanOrEqual(before);
    expect(maybeFirstPending.value.serverNow).toBeLessThanOrEqual(Date.now());

    const fetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: blocked1.challengeId,
      sessionToken: aliceToken,
    });
    if (fetched.status !== "found") throw new Error("Expected challenge to be found");
    expect(fetched.challenge.serverNow).toBeGreaterThanOrEqual(before);
    expect(fetched.challenge.serverNow).toBeLessThanOrEqual(Date.now());

    // Concurrent approvals: exactly one succeeds and the other receives TwoFactorChallengeNotPending.
    const assertion1 = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: fetched.challenge.webAuthnChallenge,
    });
    const concurrentResults = await Promise.allSettled([
      t.action(fns.twoFactor.approve, {
        challengeId: blocked1.challengeId,
        verification: { method: "passkey", assertion: assertion1 },
        sessionToken: aliceToken,
      }),
      t.action(fns.twoFactor.approve, {
        challengeId: blocked1.challengeId,
        verification: { method: "passkey", assertion: assertion1 },
        sessionToken: aliceToken,
      }),
    ]);
    const fulfilled = concurrentResults.filter((r) => r.status === "fulfilled");
    const rejected = concurrentResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const maybeApprovedSummary = Array.head(fulfilled);
    if (Option.isNone(maybeApprovedSummary)) throw new Error("Expected one fulfilled concurrent approval");
    expect(maybeApprovedSummary.value.value.status).toBe("approved");
    expect(maybeApprovedSummary.value.value.serverNow).toBeGreaterThanOrEqual(before);
    const maybeRejected = Array.head(rejected);
    if (Option.isNone(maybeRejected)) throw new Error("Expected one rejected concurrent approval");
    expect(String(maybeRejected.value.reason)).toMatch(/TwoFactorChallengeNotPending/);

    // Direct _commitApprove invariant checks on a fresh challenge: missing, access refused, nonce/args mismatch, expired.
    const blocked2 = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS, title: "Commit invariant test" },
        sessionToken: aliceToken,
      }),
    );
    const fetched2 = await t.query(fns.twoFactor.getChallenge, {
      challengeId: blocked2.challengeId,
      sessionToken: aliceToken,
    });
    if (fetched2.status !== "found") throw new Error("Expected challenge2 to be found");

    await expect(
      t.mutation(fns.twoFactor._commitApprove, {
        challengeId: "tfa_nonexistent",
        sessionToken: aliceToken,
        expectedChallengeNonce: fetched2.challenge.challengeNonce,
        expectedArgsHash: fetched2.challenge.argsHash,
        ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(fetched2.challenge.submittedArgsHash) }),
        expectedWebAuthnChallenge: fetched2.challenge.webAuthnChallenge,
        verificationMethod: "passkey",
        verificationCredentialId: alicePasskey.credentialId,
        verificationProof: "{}",
      }),
    ).rejects.toThrow(/TwoFactorChallengeNotFound/);

    await expect(
      t.mutation(fns.twoFactor._commitApprove, {
        challengeId: blocked2.challengeId,
        sessionToken: bobToken,
        expectedChallengeNonce: fetched2.challenge.challengeNonce,
        expectedArgsHash: fetched2.challenge.argsHash,
        ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(fetched2.challenge.submittedArgsHash) }),
        expectedWebAuthnChallenge: fetched2.challenge.webAuthnChallenge,
        verificationMethod: "passkey",
        verificationCredentialId: alicePasskey.credentialId,
        verificationProof: "{}",
      }),
    ).rejects.toThrow(/TwoFactorAccessRefused/);

    // Mutated challengeNonce / mismatched bound webAuthnChallenge is refused with TwoFactorVerificationFailed.
    await expect(
      t.mutation(fns.twoFactor._commitApprove, {
        challengeId: blocked2.challengeId,
        sessionToken: aliceToken,
        expectedChallengeNonce: "mutated-nonce",
        expectedArgsHash: fetched2.challenge.argsHash,
        ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(fetched2.challenge.submittedArgsHash) }),
        expectedWebAuthnChallenge: fetched2.challenge.webAuthnChallenge,
        verificationMethod: "passkey",
        verificationCredentialId: alicePasskey.credentialId,
        verificationProof: "{}",
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);

    await expect(
      t.mutation(fns.twoFactor._commitApprove, {
        challengeId: blocked2.challengeId,
        sessionToken: aliceToken,
        expectedChallengeNonce: fetched2.challenge.challengeNonce,
        expectedArgsHash: fetched2.challenge.argsHash,
        ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(fetched2.challenge.submittedArgsHash) }),
        expectedWebAuthnChallenge: "mutated-bound-challenge",
        verificationMethod: "passkey",
        verificationCredentialId: alicePasskey.credentialId,
        verificationProof: "{}",
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);

    // Deny also returns serverNow.
    const denied = await t.mutation(fns.twoFactor.deny, {
      challengeId: blocked2.challengeId,
      sessionToken: aliceToken,
    });
    expect(denied.status).toBe("denied");
    expect(denied.serverNow).toBeGreaterThanOrEqual(before);
    expect(denied.serverNow).toBeLessThanOrEqual(Date.now());

    // Calling approve on an expired challenge patches it to expired and throws TwoFactorChallengeExpired.
    const expiredId = "tfa_expired_approve_test";
    const past = Date.now() - 5000;
    await t.run(async ({ db }) => {
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: expiredId,
        challengeNonce: "expired-nonce",
        fingerprint: "expired-fp",
        argsHash: "expired-hash",
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        status: "pending",
        createdAt: past - 1000,
        expiresAt: past,
      });
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: expiredId,
        verification: { method: "passkey", proof: "unused" },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorChallengeExpired/);

    const maybeExpiredStatus = await t.run(async ({ db }) => {
      const maybeRow = Option.fromNullOr(
        await db
          .query("twoFactorChallenges")
          .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", expiredId))
          .first(),
      );
      return Option.map(maybeRow, (doc) => doc.status);
    });
    expect(maybeExpiredStatus).toEqual(Option.some("expired"));

    // Mid-flight nonce mutation between _prepareApprove and _commitApprove is refused with TwoFactorVerificationFailed.
    const raceFingerprint = "11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00";
    const raceOrigin = androidOriginOfFingerprint(raceFingerprint);
    const midFlightHook: { run: () => Promise<void> } = { run: async () => {} };
    const raceServer = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
      }),
      Option.none(),
      Option.some(async () => {
        await midFlightHook.run();
        return {
          ok: true,
          json: async () => [
            {
              relation: ["delegate_permission/common.get_login_creds"],
              target: { namespace: "android_app", sha256_cert_fingerprints: [raceFingerprint] },
            },
          ],
        };
      }),
    );
    const raceBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await raceServer.t.action(raceServer.fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/api", ...COMMIT_ARGS, title: "Mid-flight nonce race" },
        sessionToken: raceServer.aliceToken,
      }),
    );
    const raceFetched = await raceServer.t.query(raceServer.fns.twoFactor.getChallenge, {
      challengeId: raceBlocked.challengeId,
      sessionToken: raceServer.aliceToken,
    });
    if (raceFetched.status !== "found") throw new Error("Expected race challenge to be found");
    midFlightHook.run = async () => {
      await raceServer.t.run(async ({ db }) => {
        const maybeRow = Option.fromNullOr(
          await db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", raceBlocked.challengeId))
            .first(),
        );
        if (Option.isSome(maybeRow)) {
          await db.patch(maybeRow.value._id, { challengeNonce: "replaced-mid-flight-nonce" });
        }
      });
    };
    const raceAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: raceServer.alicePasskey,
      challenge: raceFetched.challenge.webAuthnChallenge,
      origin: raceOrigin,
    });
    await expect(
      raceServer.t.action(raceServer.fns.twoFactor.approve, {
        challengeId: raceBlocked.challengeId,
        verification: { method: "passkey", assertion: raceAssertion },
        sessionToken: raceServer.aliceToken,
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);
  });

  test("formats richer human-sentence changeSummary for common resource actions while strictly redacting secrets", () => {
    expect(
      summarizeResourceAction({
        args: { id: "acme/api", pullNumber: 118, base: "main" },
        functionName: "mergePullRequest",
        actionLabel: "Merge pull request",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe("Merge pull request 118 into main");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", pullNumber: 118, baseBranch: "refs/heads/main", mergeMethod: "squash" },
        functionName: "mergePullRequest",
        actionLabel: "Merge pull request",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe("Merge pull request 118 into main (squash)");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", branch: "refs/heads/feature/old" },
        functionName: "deleteBranch",
        actionLabel: "Delete branch",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe("Delete branch feature/old");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", changes: { defaultBranch: "main", visibility: "private" } },
        functionName: "update",
        actionLabel: "Update",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe('Update repository settings: defaultBranch="main", visibility="private"');

    const redactedSettings = summarizeResourceAction({
      args: { id: "acme/api", allowForcePush: false, webhookSecret: "whsec_top_secret" },
      functionName: "updateSettings",
      actionLabel: "Update settings",
      resourceType: "repository",
      resourceTypeLabel: "Repositories",
      targetLabel: "apiRepo",
    });
    expect(redactedSettings).toBe("Update repository settings: allowForcePush=false (1 redacted)");
    expect(redactedSettings).not.toContain("whsec_top_secret");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", changes: { webhookSecret: "whsec_only_secret" } },
        functionName: "update",
        actionLabel: "Update",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe("Update repository settings (1 redacted)");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api" },
        functionName: "remove",
        actionLabel: "Remove",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe("Delete repository acme/api");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", branch: "release/v2", from: "main" },
        functionName: "createBranch",
        actionLabel: "Create branch",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe("Create branch release/v2 from main");

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", title: "Fix auth", head: "fix/auth", base: "main" },
        functionName: "createPullRequest",
        actionLabel: "Create pull request",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe('Create pull request: "Fix auth" (fix/auth -> main)');

    expect(
      summarizeResourceAction({
        args: { id: "acme/api", tagName: "v1.2.0", title: "Release 1.2.0" },
        functionName: "createRelease",
        actionLabel: "Create release",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    ).toBe('Create release v1.2.0: "Release 1.2.0"');

    // summarizeActionArgs accepts optional context via Option.some(...) and falls back cleanly for unknown functions.
    const fallback = summarizeActionArgs(
      { target: "prod", force: true, apiToken: "tok_secret_value" },
      Option.some({
        functionName: "syncCustom",
        actionLabel: "Sync custom",
        resourceType: "repository",
        resourceTypeLabel: "Repositories",
        targetLabel: "apiRepo",
      }),
    );
    expect(fallback).toBe('force=true, target="prod" (1 redacted)');
    expect(fallback).not.toContain("tok_secret_value");
  });

  test("binds resolved connectionId into fingerprints, WebAuthn challenges, and approval consumption across connection switches", async () => {
    // 1. Pure fingerprint and WebAuthn challenge binding: distinct connectionIds never collide, and Some never collides with None.
    const baseFingerprintInput = {
      actor: "human" as const,
      requestedBy: "account:acct-alice",
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      connectorMount: "github",
      instance: "acme/api",
      permission: "write-source",
      functionName: "commitSource",
      maybeWorkflow: Option.none(),
      maybeStep: Option.none(),
      maybeRun: Option.none(),
      argsHash: "hash-1",
      maybeSubmittedArgsHash: Option.none(),
    };
    const fpA = twoFactorFingerprint({ ...baseFingerprintInput, maybeConnectionId: Option.some("github:acct-A") });
    const fpB = twoFactorFingerprint({ ...baseFingerprintInput, maybeConnectionId: Option.some("github:acct-B") });
    const fpEmpty = twoFactorFingerprint({ ...baseFingerprintInput, maybeConnectionId: Option.some("") });
    const fpNone = twoFactorFingerprint({ ...baseFingerprintInput, maybeConnectionId: Option.none() });
    expect(fpA).not.toBe(fpB);
    expect(fpA).not.toBe(fpNone);
    expect(fpEmpty).not.toBe(fpNone);

    const baseWebAuthnInput = {
      organization: ORGANIZATION,
      challengeId: "tfa_conn_bind",
      challengeNonce: "nonce_conn_bind",
      actor: "human" as const,
      requestedBy: "account:acct-alice",
      approverAccountId: "acct-alice",
      provider: "git-host",
      resourceType: "repository",
      connectorMount: "github",
      instance: "acme/api",
      permission: "write-source",
      functionName: "commitSource",
      maybeStep: Option.none(),
      argsHash: "hash-1",
      maybeSubmittedArgsHash: Option.none(),
      expiresAt: 1_900_000_000_000,
    };
    const waA = await computeBoundWebAuthnChallenge({ ...baseWebAuthnInput, maybeConnectionId: Option.some("github:acct-A") });
    const waB = await computeBoundWebAuthnChallenge({ ...baseWebAuthnInput, maybeConnectionId: Option.some("github:acct-B") });
    const waEmpty = await computeBoundWebAuthnChallenge({ ...baseWebAuthnInput, maybeConnectionId: Option.some("") });
    const waNone = await computeBoundWebAuthnChallenge({ ...baseWebAuthnInput, maybeConnectionId: Option.none() });
    expect(waA).not.toBe(waB);
    expect(waA).not.toBe(waNone);
    expect(waEmpty).not.toBe(waNone);

    // 2. Runtime setup with two GitHub connections (connA and connB) on the same mount.
    const { t, fns, executedCalls, connectionId, ownerToken, aliceToken, ownerPasskey, alicePasskey } = await makeRuntimeServer(
      require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
        agent: [git.permissions.repository["write-source"](apiRepo)],
      }),
    );
    const connA = connectionId;

    const connB = Schema.decodeUnknownSync(Schema.String)(
      await t.run(
        async (ctx) =>
          await ctx.runMutation(componentFunction<"mutation">(componentsGeneric(), { mount: "github", module: "connection", name: "seed" }), {
            organization: ORGANIZATION,
            accountId: "gh-2",
            accountName: "acme-secondary-bot",
          }),
      ),
    );
    const fullConnA = `github:${connA}`;
    const fullConnB = `github:${connB}`;

    await t.run(async ({ db }) => {
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "github",
        mount: "github",
        alias: "primary",
        connectionId: fullConnA,
        createdAt: 0,
      });
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "github",
        mount: "github",
        alias: "secondary",
        connectionId: fullConnB,
        createdAt: 0,
      });
      await db.insert("connectorProviderDefaults", {
        organization: ORGANIZATION,
        provider: "git-host",
        connectionId: fullConnA,
        updatedAt: 1,
      });
    });

    const approveAsAlice = async (challengeId: string) => {
      const fetched = await t.query(fns.twoFactor.getChallenge, { challengeId, sessionToken: aliceToken });
      if (fetched.status !== "found") throw new Error("Expected challenge to be found");
      const assertion = await signTestWebAuthnAssertion({
        ...SIGN_ASSERTION_DEFAULTS,
        passkey: alicePasskey,
        challenge: fetched.challenge.webAuthnChallenge,
      });
      await t.action(fns.twoFactor.approve, {
        challengeId,
        verification: { method: "passkey", assertion },
        sessionToken: aliceToken,
      });
      return fetched.challenge;
    };

    // 3. Default-connection switch TOCTOU via connectors:on.
    const defaultCommitArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Default TOCTOU commit" };
    const challengeDefaultA = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: defaultCommitArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(challengeDefaultA.connectionId).toEqual(Option.some(fullConnA));
    const approvedDefaultA = await approveAsAlice(challengeDefaultA.challengeId);
    expect(Option.fromUndefinedOr(approvedDefaultA.connectionId)).toEqual(Option.some(fullConnA));

    // Switch default provider connection to connB before retry.
    await t.run(async ({ db }) => {
      const rows = await db
        .query("connectorProviderDefaults")
        .withIndex("by_org_provider", (q) => q.eq("organization", ORGANIZATION).eq("provider", "git-host"))
        .take(16);
      for (const row of rows) {
        await db.patch(row._id, { connectionId: fullConnB, updatedAt: 2 });
      }
    });

    // Retry with explicit twoFactorApprovalId -> refused, NOT executed on connB.
    const toctouExplicit = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: defaultCommitArgs,
      twoFactorApprovalId: challengeDefaultA.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(toctouExplicit).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(0);

    // Retry without twoFactorApprovalId (matching-prior-approval path) -> opens a fresh challenge for connB, does NOT consume connA's approval.
    const toctouImplicit = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: defaultCommitArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(toctouImplicit.challengeId).not.toBe(challengeDefaultA.challengeId);
    expect(toctouImplicit.connectionId).toEqual(Option.some(fullConnB));
    expect(executedCalls).toHaveLength(0);

    // Positive check: connA's approval is still intact and executes once cleanly when targeting connA.
    const allowedDefaultA = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      connector: "github.primary",
      args: defaultCommitArgs,
      twoFactorApprovalId: challengeDefaultA.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedDefaultA.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);
    expect(Option.map(Array.head(executedCalls), (call) => call.args["connection"])).toEqual(Option.some(connA));

    // 4. Explicit connection swap via connectors:on and connectors:call.
    const explicitCommitArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Explicit swap commit" };
    const challengeExplicitA = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        connector: "github.primary",
        args: explicitCommitArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(challengeExplicitA.connectionId).toEqual(Option.some(fullConnA));
    await approveAsAlice(challengeExplicitA.challengeId);

    const swapOnRefused = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      connector: "github.secondary",
      args: explicitCommitArgs,
      twoFactorApprovalId: challengeExplicitA.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(swapOnRefused).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(1);

    const swapCallRefused = await t.action(fns.connectors.call, {
      connection: fullConnB,
      module: "repositories",
      function: "commitSource",
      args: explicitCommitArgs,
      twoFactorApprovalId: challengeExplicitA.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(swapCallRefused).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(1);

    const swapCallImplicit = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.call, {
        connection: fullConnB,
        module: "repositories",
        function: "commitSource",
        args: explicitCommitArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(swapCallImplicit.challengeId).not.toBe(challengeExplicitA.challengeId);
    expect(swapCallImplicit.connectionId).toEqual(Option.some(fullConnB));
    expect(executedCalls).toHaveLength(1);

    // Retrying connectors:call on the SAME resolved connection (fullConnA) consumes the approval and executes once.
    const allowedCallA = await t.action(fns.connectors.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: explicitCommitArgs,
      twoFactorApprovalId: challengeExplicitA.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedCallA).toEqual({ status: "committed", id: "acme/api" });
    expect(executedCalls).toHaveLength(2);
    expect(Option.map(Array.last(executedCalls), (call) => call.args["connection"])).toEqual(Option.some(connA));

    // 5. Legacy / missing connectionId fail-closed check (both legacy fingerprint and matching fingerprint lacking connectionId).
    const legacyCommitArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Legacy missing connectionId commit" };
    const legacyArgsHash = await hashActionArgs(legacyCommitArgs);
    const matchingFpWithConnA = twoFactorFingerprint({
      actor: "human",
      requestedBy: "account:acct-alice",
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      connectorMount: "github",
      maybeConnectionId: Option.some(fullConnA),
      instance: "acme/api",
      permission: "write-source",
      functionName: "commitSource",
      maybeWorkflow: Option.none(),
      maybeStep: Option.none(),
      maybeRun: Option.none(),
      argsHash: legacyArgsHash,
      maybeSubmittedArgsHash: Option.some(legacyArgsHash),
    });
    const futureExpiry = Date.now() + 600_000;
    await t.run(async ({ db }) => {
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: "tfa_legacy_no_conn_fp",
        challengeNonce: "legacy-nonce-1",
        fingerprint: JSON.stringify([
          "human",
          "account:acct-alice",
          "git-host",
          "repository",
          "repositories",
          "github",
          "acme/api",
          "write-source",
          "commitSource",
          "",
          "",
          "",
          legacyArgsHash,
        ]),
        argsHash: legacyArgsHash,
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        status: "approved",
        createdAt: Date.now(),
        expiresAt: futureExpiry,
      });
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: "tfa_legacy_no_conn_same_fp",
        challengeNonce: "legacy-nonce-2",
        fingerprint: matchingFpWithConnA,
        argsHash: legacyArgsHash,
        submittedArgsHash: legacyArgsHash,
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        status: "approved",
        createdAt: Date.now(),
        expiresAt: futureExpiry,
      });
    });

    const legacyExplicitRefused = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      connector: "github.primary",
      args: legacyCommitArgs,
      twoFactorApprovalId: "tfa_legacy_no_conn_same_fp",
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(legacyExplicitRefused).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(2);

    const legacyImplicitBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        connector: "github.primary",
        args: legacyCommitArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(legacyImplicitBlocked.challengeId).not.toBe("tfa_legacy_no_conn_same_fp");
    expect(legacyImplicitBlocked.challengeId).not.toBe("tfa_legacy_no_conn_fp");
    expect(legacyImplicitBlocked.connectionId).toEqual(Option.some(fullConnA));
    expect(executedCalls).toHaveLength(2);

    // 6. Mid-flight connectionId tamper on pending row fails _commitApprove via webAuthnChallenge binding.
    const tamperFetched = await t.query(fns.twoFactor.getChallenge, {
      challengeId: legacyImplicitBlocked.challengeId,
      sessionToken: aliceToken,
    });
    if (tamperFetched.status !== "found") throw new Error("Expected tamper challenge to be found");
    await t.run(async ({ db }) => {
      const maybeRow = Option.fromNullOr(
        await db
          .query("twoFactorChallenges")
          .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", legacyImplicitBlocked.challengeId))
          .first(),
      );
      if (Option.isSome(maybeRow)) {
        await db.patch(maybeRow.value._id, { connectionId: fullConnB });
      }
    });
    await expect(
      t.mutation(fns.twoFactor._commitApprove, {
        challengeId: legacyImplicitBlocked.challengeId,
        sessionToken: aliceToken,
        expectedChallengeNonce: tamperFetched.challenge.challengeNonce,
        expectedArgsHash: tamperFetched.challenge.argsHash,
        ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(tamperFetched.challenge.submittedArgsHash) }),
        expectedWebAuthnChallenge: tamperFetched.challenge.webAuthnChallenge,
        verificationMethod: "passkey",
        verificationCredentialId: alicePasskey.credentialId,
        verificationProof: "{}",
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);

    // 7. Workflow (workflows:callResource) binds resolved connectionId and rejects consuming approval after binding changes.
    const workflowCommitArgs = { ...COMMIT_ARGS, title: "Workflow connection binding commit" };
    const workflowChallengeA = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: workflowCommitArgs,
      }),
    );
    expect(workflowChallengeA.connectionId).toEqual(Option.some(fullConnA));
    const workflowFetchedA = await t.query(fns.twoFactor.getChallenge, {
      challengeId: workflowChallengeA.challengeId,
      sessionToken: ownerToken,
    });
    if (workflowFetchedA.status !== "found") throw new Error("Expected workflow challenge to be found");
    expect(Option.fromUndefinedOr(workflowFetchedA.challenge.connectionId)).toEqual(Option.some(fullConnA));
    const ownerWorkflowAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: ownerPasskey,
      challenge: workflowFetchedA.challenge.webAuthnChallenge,
    });
    await t.action(fns.twoFactor.approve, {
      challengeId: workflowChallengeA.challengeId,
      verification: { method: "passkey", assertion: ownerWorkflowAssertion },
      sessionToken: ownerToken,
    });

    // Rebind workflow resource from connA to connB.
    await t.run(async ({ db }) => {
      const bindings = await db.query("resourceBindings").withIndex("by_creation_time").take(32);
      for (const row of bindings) {
        if (row.workflow === "review" && row.resource === "code") {
          await db.patch(row._id, { connection: fullConnB });
        }
      }
    });

    const workflowSwapExplicit = await t.action(fns.workflows.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: workflowCommitArgs,
      twoFactorApprovalId: workflowChallengeA.challengeId,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(workflowSwapExplicit).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(2);

    const workflowSwapImplicit = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: workflowCommitArgs,
      }),
    );
    expect(workflowSwapImplicit.challengeId).not.toBe(workflowChallengeA.challengeId);
    expect(workflowSwapImplicit.connectionId).toEqual(Option.some(fullConnB));
    expect(executedCalls).toHaveLength(2);
  });
});

describe("submittedArgsHash and hashTwoFactorActionArgs dual argument digest binding", () => {
  const makeRewriteRuntimeServer = async () => {
    const executedCalls: Array<RecordedConnectorCall> = [];
    const resolvedIds = new Map<string, string>([
      ["acme/app", "1515672628"],
      ["1515672628", "1515672628"],
      ["acme/mirror", "2525252525"],
      ["2525252525", "2525252525"],
    ]);

    const allRepos = git.resource("repository", { connector: github, id: "*" });
    const rewriteTeam = defineTeam({
      ...TEAM_DEFAULTS,
      name: "engineering",
      permissions: [orgPermissions.connectors.read, git.permissions.repository.read(allRepos), git.permissions.repository["write-source"](allRepos)],
    });
    const orgDef = createOrganization({
      ...ORGANIZATION_DEFAULTS,
      name: ORGANIZATION,
      connectors: [github],
      resources: [allRepos],
      teams: [rewriteTeam],
      twoFactor: require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](allRepos), git.permissions.repository.read(allRepos)],
        maybeFunctions: Option.some(["commitSource", "mirrorTo", "list"]),
      }),
    });

    const teamsApi = teamFunctions({ organization: orgDef });
    const sessionSyncApi = sessionSyncFunctions({ organization: ORGANIZATION });
    const twoFactorApi = twoFactorFunctions({
      ...TWO_FACTOR_FUNCTIONS_DEFAULTS,
      organization: ORGANIZATION,
      policy: orgDef.twoFactorPolicy,
      teams: teamAuth(orgDef.policy),
    });
    const connectorsApi = connectorFunctions({
      ...CONNECTOR_DEFAULTS,
      ...organizationAuthz(orgDef.authzPolicy),
      ...twoFactorAuth(orgDef.twoFactorPolicy),
      organization: ORGANIZATION,
      installed: [github],
      declaredResources: orgDef.resources,
      components: componentsGeneric(),
    });

    const schema = defineSchema({
      ...teamTables,
      ...twoFactorTables,
      ...sessionSyncTables,
      ...connectorCliTables,
      ...resourceTables,
    });

    const t = convexTest(schema, {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/schema.ts": async () => ({ default: schema }),
      "./convex/sessionSync.ts": async () => sessionSyncApi,
      "./convex/teams.ts": async () => teamsApi,
      "./convex/twoFactor.ts": async () => twoFactorApi,
      "./convex/connectors.ts": async () => connectorsApi,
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
                    { name: "commitSource", requires: "write-source", idArguments: [], args: {}, returns: {} },
                    {
                      name: "mirrorTo",
                      requires: "write-source",
                      idArguments: [{ argument: "targetRepo", resourceType: "repository", permission: "write-source" }],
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
        seed: fakeMutation({
          args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
          handler: async (ctx, args) => await ctx.db.insert("connections", args),
        }),
      }),
      "./component/repositories.ts": async () => ({
        resolve: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          const maybeResolved = Option.fromUndefinedOr(resolvedIds.get(String(args["name"])));
          return Option.match(maybeResolved, {
            onNone: () => ({ status: "not_found" as const }),
            onSome: (immutableId) => ({ status: "resolved" as const, immutableId }),
          });
        }),
        list: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          executedCalls.push({ fn: "repositories.list", args });
          return { status: "listed", items: [] };
        }),
        commitSource: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          executedCalls.push({ fn: "repositories.commitSource", args });
          return { status: "committed", id: String(args["id"]) };
        }),
        mirrorTo: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          executedCalls.push({ fn: "repositories.mirrorTo", args });
          return { status: "mirrored", id: String(args["id"]), targetRepo: String(args["targetRepo"]) };
        }),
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
    const fullConnectionId = `github:${connectionId}`;

    const fns = {
      sessionSync: { applyEvent: mutationOf("sessionSync:_applyEvent", sessionSyncApi._applyEvent) },
      teams: {
        bootstrapAdmin: mutationOf("teams:bootstrapAdmin", teamsApi.bootstrapAdmin),
        setMemberTeams: mutationOf("teams:setMemberTeams", teamsApi.setMemberTeams),
      },
      twoFactor: {
        listPending: queryOf("twoFactor:listPending", twoFactorApi.listPending),
        getChallenge: queryOf("twoFactor:getChallenge", twoFactorApi.getChallenge),
        approve: actionOf("twoFactor:approve", twoFactorApi.approve),
        _commitApprove: mutationOf("twoFactor:_commitApprove", twoFactorApi._commitApprove),
        _recordOrConsume: mutationOf("twoFactor:_recordOrConsume", twoFactorApi._recordOrConsume),
      },
      connectors: {
        on: actionOf("connectors:on", connectorsApi.on),
        call: actionOf("connectors:call", connectorsApi.call),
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
    const alicePasskey = await createTestPasskey();
    await t.mutation(fns.sessionSync.applyEvent, {
      seq: 1,
      sentAt: Date.now(),
      event: { kind: "syncPasskeys", accountId: "acct-alice", passkeys: [{ credentialId: alicePasskey.credentialId, publicKey: alicePasskey.publicKeyCose }] },
    });
    await t.mutation(fns.teams.bootstrapAdmin, { account: "acct-owner" });
    await t.mutation(fns.teams.setMemberTeams, { account: "acct-alice", teams: ["engineering"], sessionToken: ownerToken });

    return { t, fns, executedCalls, resolvedIds, connectionId, fullConnectionId, aliceToken, alicePasskey };
  };

  test("hashTwoFactorActionArgs normalizes absent/nullish args, is key-order invariant, and never strips transport-like keys", async () => {
    expect(rootHashTwoFactorActionArgs).toBe(hashTwoFactorActionArgs);

    const emptyRecord: Readonly<Record<string, unknown>> = {};
    const absentValue: unknown = emptyRecord["missing"];

    const hashEmpty = await hashTwoFactorActionArgs({});
    const hashAbsent = await hashTwoFactorActionArgs(absentValue);
    const hashNull = await hashTwoFactorActionArgs(NULL);
    expect(hashEmpty).toMatch(/^[a-f0-9]{64}$/);
    expect(hashAbsent).toBe(hashEmpty);
    expect(hashNull).toBe(hashEmpty);

    const keyOrderA = await hashTwoFactorActionArgs({ z: 1, a: { second: true, first: [1, absentValue, 3], omitted: absentValue } });
    const keyOrderB = await hashTwoFactorActionArgs({ a: { first: [1, NULL, 3], second: true }, z: 1 });
    expect(keyOrderA).toBe(keyOrderB);
    expect(keyOrderA).toBe(await hashActionArgs({ z: 1, a: { first: [1, NULL, 3], second: true } }));

    const bytes = new Uint8Array([1, 2, 3]);
    expect(canonicalTwoFactorJson(bytes)).toBe(canonicalTwoFactorJson(bytes.buffer));
    expect(canonicalTwoFactorJson(Number.POSITIVE_INFINITY)).toBe("null");
    expect(canonicalTwoFactorJson(BigInt(42))).toBe('"42"');

    // Never strips sessionToken or twoFactorApprovalId at top level or nested.
    const baseHash = await hashTwoFactorActionArgs({ id: "acme/app" });
    const withSessionA = await hashTwoFactorActionArgs({ id: "acme/app", sessionToken: "tok-a" });
    const withSessionB = await hashTwoFactorActionArgs({ id: "acme/app", sessionToken: "tok-b" });
    const withApprovalA = await hashTwoFactorActionArgs({ id: "acme/app", twoFactorApprovalId: "tfa-a" });
    const withApprovalB = await hashTwoFactorActionArgs({ id: "acme/app", twoFactorApprovalId: "tfa-b" });
    const nestedSessionA = await hashTwoFactorActionArgs({ id: "acme/app", payload: { sessionToken: "tok-a", twoFactorApprovalId: "tfa-a" } });
    const nestedSessionB = await hashTwoFactorActionArgs({ id: "acme/app", payload: { sessionToken: "tok-b", twoFactorApprovalId: "tfa-a" } });
    expect(withSessionA).not.toBe(baseHash);
    expect(withSessionA).not.toBe(withSessionB);
    expect(withApprovalA).not.toBe(baseHash);
    expect(withApprovalA).not.toBe(withApprovalB);
    expect(nestedSessionA).not.toBe(nestedSessionB);

    // Pure fingerprint and WebAuthn challenge distinguish submittedArgsHash values and preserve legacy None shape.
    const baseFp = {
      actor: "human" as const,
      requestedBy: "account:acct-alice",
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      connectorMount: "github",
      maybeConnectionId: Option.some("github:c1"),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeWorkflow: Option.none(),
      maybeStep: Option.none(),
      maybeRun: Option.none(),
      argsHash: "resolved-hash",
    };
    const fpNone = twoFactorFingerprint({ ...baseFp, maybeSubmittedArgsHash: Option.none() });
    const fpEmpty = twoFactorFingerprint({ ...baseFp, maybeSubmittedArgsHash: Option.some("") });
    const fpSubA = twoFactorFingerprint({ ...baseFp, maybeSubmittedArgsHash: Option.some("sub-a") });
    const fpSubB = twoFactorFingerprint({ ...baseFp, maybeSubmittedArgsHash: Option.some("sub-b") });
    expect(fpNone).toBe(
      JSON.stringify([
        "human",
        "account:acct-alice",
        "git-host",
        "repository",
        "repositories",
        "github",
        ["some", "github:c1"],
        "1515672628",
        "write-source",
        "commitSource",
        "",
        "",
        "",
        "resolved-hash",
      ]),
    );
    expect(fpSubA).not.toBe(fpSubB);
    expect(fpSubA).not.toBe(fpNone);
    expect(fpEmpty).not.toBe(fpNone);

    const baseChallenge = {
      organization: ORGANIZATION,
      challengeId: "tfa_sub",
      challengeNonce: "nonce_sub",
      actor: "human" as const,
      requestedBy: "account:acct-alice",
      approverAccountId: "acct-alice",
      provider: "git-host",
      resourceType: "repository",
      connectorMount: "github",
      maybeConnectionId: Option.some("github:c1"),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeStep: Option.none(),
      argsHash: "resolved-hash",
      expiresAt: 1_900_000_000_000,
    };
    const waNone = await computeBoundWebAuthnChallenge({ ...baseChallenge, maybeSubmittedArgsHash: Option.none() });
    const waEmpty = await computeBoundWebAuthnChallenge({ ...baseChallenge, maybeSubmittedArgsHash: Option.some("") });
    const waSubA = await computeBoundWebAuthnChallenge({ ...baseChallenge, maybeSubmittedArgsHash: Option.some("sub-a") });
    const waSubB = await computeBoundWebAuthnChallenge({ ...baseChallenge, maybeSubmittedArgsHash: Option.some("sub-b") });
    expect(waSubA).not.toBe(waSubB);
    expect(waSubA).not.toBe(waNone);
    expect(waEmpty).not.toBe(waNone);
  });

  test("binds submittedArgsHash and argsHash on connectors:on across primary id, secondary idArguments, and transport-named arg keys", async () => {
    const { t, fns, executedCalls, resolvedIds, fullConnectionId, aliceToken, alicePasskey } = await makeRewriteRuntimeServer();

    // 1. Primary id rewrite: "acme/app" -> "1515672628".
    const submittedPrimary = { id: "acme/app", ...COMMIT_ARGS };
    const resolvedPrimary = { id: "1515672628", ...COMMIT_ARGS };
    const expectedSubmittedPrimaryHash = await hashTwoFactorActionArgs(submittedPrimary);
    const expectedResolvedPrimaryHash = await hashTwoFactorActionArgs(resolvedPrimary);
    expect(expectedSubmittedPrimaryHash).not.toBe(expectedResolvedPrimaryHash);

    const blockedPrimary = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: submittedPrimary,
        sessionToken: aliceToken,
      }),
    );
    expect(blockedPrimary.instance).toBe("1515672628");
    expect(blockedPrimary.argsHash).toBe(expectedResolvedPrimaryHash);
    expect(blockedPrimary.submittedArgsHash).toEqual(Option.some(expectedSubmittedPrimaryHash));
    expect(blockedPrimary.connectionId).toEqual(Option.some(fullConnectionId));

    const fetchedPrimary = await t.query(fns.twoFactor.getChallenge, { challengeId: blockedPrimary.challengeId, sessionToken: aliceToken });
    if (fetchedPrimary.status !== "found") throw new Error("Expected primary challenge to be found");
    expect(fetchedPrimary.challenge.argsHash).toBe(expectedResolvedPrimaryHash);
    expect(Option.fromUndefinedOr(fetchedPrimary.challenge.submittedArgsHash)).toEqual(Option.some(expectedSubmittedPrimaryHash));
    expect(Option.fromUndefinedOr(fetchedPrimary.challenge.connectionId)).toEqual(Option.some(fullConnectionId));
    expect(blockedPrimary.webAuthnChallenge).toEqual(Option.some(fetchedPrimary.challenge.webAuthnChallenge));

    const pendingList = await t.query(fns.twoFactor.listPending, { sessionToken: aliceToken });
    const maybeListed = Array.findFirst(pendingList, (item) => item.challengeId === blockedPrimary.challengeId);
    if (Option.isNone(maybeListed)) throw new Error("Expected primary challenge in listPending");
    expect(Option.fromUndefinedOr(maybeListed.value.submittedArgsHash)).toEqual(Option.some(expectedSubmittedPrimaryHash));
    expect(maybeListed.value.argsHash).toBe(expectedResolvedPrimaryHash);
    expect(maybeListed.value.webAuthnChallenge).toBe(fetchedPrimary.challenge.webAuthnChallenge);

    const expectedBoundChallenge = await computeBoundWebAuthnChallenge({
      organization: ORGANIZATION,
      challengeId: blockedPrimary.challengeId,
      challengeNonce: blockedPrimary.challengeNonce,
      actor: "human",
      requestedBy: "account:acct-alice",
      approverAccountId: "acct-alice",
      provider: "git-host",
      resourceType: "repository",
      connectorMount: "github",
      maybeConnectionId: Option.some(fullConnectionId),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeStep: Option.none(),
      argsHash: expectedResolvedPrimaryHash,
      maybeSubmittedArgsHash: Option.some(expectedSubmittedPrimaryHash),
      expiresAt: blockedPrimary.expiresAt,
    });
    expect(fetchedPrimary.challenge.webAuthnChallenge).toBe(expectedBoundChallenge);

    // Signing without submittedArgsHash or with wrong submittedArgsHash is refused.
    const challengeWithoutSubmitted = await computeBoundWebAuthnChallenge({
      organization: ORGANIZATION,
      challengeId: blockedPrimary.challengeId,
      challengeNonce: blockedPrimary.challengeNonce,
      actor: "human",
      requestedBy: "account:acct-alice",
      approverAccountId: "acct-alice",
      provider: "git-host",
      resourceType: "repository",
      connectorMount: "github",
      maybeConnectionId: Option.some(fullConnectionId),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeStep: Option.none(),
      argsHash: expectedResolvedPrimaryHash,
      maybeSubmittedArgsHash: Option.none(),
      expiresAt: blockedPrimary.expiresAt,
    });
    const wrongSubmittedChallenge = await computeBoundWebAuthnChallenge({
      organization: ORGANIZATION,
      challengeId: blockedPrimary.challengeId,
      challengeNonce: blockedPrimary.challengeNonce,
      actor: "human",
      requestedBy: "account:acct-alice",
      approverAccountId: "acct-alice",
      provider: "git-host",
      resourceType: "repository",
      connectorMount: "github",
      maybeConnectionId: Option.some(fullConnectionId),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeStep: Option.none(),
      argsHash: expectedResolvedPrimaryHash,
      maybeSubmittedArgsHash: Option.some("0".repeat(64)),
      expiresAt: blockedPrimary.expiresAt,
    });
    const assertionWithoutSubmitted = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: challengeWithoutSubmitted,
    });
    const assertionWrongSubmitted = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: wrongSubmittedChallenge,
    });
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: blockedPrimary.challengeId,
        verification: { method: "passkey", assertion: assertionWithoutSubmitted },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/challenge mismatch/);
    await expect(
      t.action(fns.twoFactor.approve, {
        challengeId: blockedPrimary.challengeId,
        verification: { method: "passkey", assertion: assertionWrongSubmitted },
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/challenge mismatch/);

    // Signing the full dual-bound webAuthnChallenge succeeds.
    const validPrimaryAssertion = await signTestWebAuthnAssertion({
      ...SIGN_ASSERTION_DEFAULTS,
      passkey: alicePasskey,
      challenge: expectedBoundChallenge,
    });
    const approvedPrimary = await t.action(fns.twoFactor.approve, {
      challengeId: blockedPrimary.challengeId,
      verification: { method: "passkey", assertion: validPrimaryAssertion },
      sessionToken: aliceToken,
    });
    expect(approvedPrimary.status).toBe("approved");
    expect(Option.fromUndefinedOr(approvedPrimary.submittedArgsHash)).toEqual(Option.some(expectedSubmittedPrimaryHash));

    // Retrying when "acme/app" resolves to a DIFFERENT immutable ID (argsHash changes, submittedArgsHash matches) is refused.
    resolvedIds.set("acme/app", "9999999999");
    const driftedResolution = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: submittedPrimary,
      twoFactorApprovalId: blockedPrimary.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(driftedResolution).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(0);
    resolvedIds.set("acme/app", "1515672628");

    // Retrying with DIFFERENT submitted args (direct immutable ID -> argsHash matches, submittedArgsHash changes) is refused.
    const directIdRetry = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: resolvedPrimary,
      twoFactorApprovalId: blockedPrimary.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(directIdRetry).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(0);

    // Retrying with the SAME submitted args consumes the approval and succeeds once with resolved immutable ID.
    const allowedPrimary = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: submittedPrimary,
      twoFactorApprovalId: blockedPrimary.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedPrimary.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);
    expect(Option.map(Array.last(executedCalls), (call) => call.args["id"])).toEqual(Option.some("1515672628"));

    // 2. Secondary idArguments rewrite: targetRepo "acme/mirror" -> "2525252525" while primary id stays "1515672628".
    const submittedSecondary = { id: "acme/app", targetRepo: "acme/mirror", branch: "main" };
    const resolvedSecondary = { id: "1515672628", targetRepo: "2525252525", branch: "main" };
    const expectedSubmittedSecondaryHash = await hashTwoFactorActionArgs(submittedSecondary);
    const expectedResolvedSecondaryHash = await hashTwoFactorActionArgs(resolvedSecondary);
    expect(expectedSubmittedSecondaryHash).not.toBe(expectedResolvedSecondaryHash);

    const blockedSecondary = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "mirrorTo",
        args: submittedSecondary,
        sessionToken: aliceToken,
      }),
    );
    expect(blockedSecondary.argsHash).toBe(expectedResolvedSecondaryHash);
    expect(blockedSecondary.submittedArgsHash).toEqual(Option.some(expectedSubmittedSecondaryHash));

    const fetchedSecondary = await t.query(fns.twoFactor.getChallenge, { challengeId: blockedSecondary.challengeId, sessionToken: aliceToken });
    if (fetchedSecondary.status !== "found") throw new Error("Expected secondary challenge to be found");
    await t.action(fns.twoFactor.approve, {
      challengeId: blockedSecondary.challengeId,
      verification: {
        method: "passkey",
        assertion: await signTestWebAuthnAssertion({
          ...SIGN_ASSERTION_DEFAULTS,
          passkey: alicePasskey,
          challenge: fetchedSecondary.challenge.webAuthnChallenge,
        }),
      },
      sessionToken: aliceToken,
    });

    // Secondary name resolves to a different immutable ID: instance ("1515672628") and submittedArgsHash match, ONLY argsHash changes -> refused.
    resolvedIds.set("acme/mirror", "3636363636");
    const secondaryDriftRefused = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "mirrorTo",
      args: submittedSecondary,
      twoFactorApprovalId: blockedSecondary.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(secondaryDriftRefused).reason).toContain("does not match this resource action");
    resolvedIds.set("acme/mirror", "2525252525");

    // Passing secondary immutable ID directly: instance ("1515672628") and argsHash match, ONLY submittedArgsHash changes -> refused.
    const secondaryDirectRefused = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "mirrorTo",
      args: { id: "acme/app", targetRepo: "2525252525", branch: "main" },
      twoFactorApprovalId: blockedSecondary.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(secondaryDirectRefused).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(1);

    // Exact submitted secondary args succeed.
    const allowedSecondary = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "mirrorTo",
      args: submittedSecondary,
      twoFactorApprovalId: blockedSecondary.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedSecondary.status).toBe("answered");
    expect(executedCalls).toHaveLength(2);
    expect(Option.map(Array.last(executedCalls), (call) => ({ id: call.args["id"], targetRepo: call.args["targetRepo"] }))).toEqual(
      Option.some({ id: "1515672628", targetRepo: "2525252525" }),
    );

    // 3. Action args literally named sessionToken / twoFactorApprovalId are hashed verbatim in both digests.
    const transportNamedArgs = { id: "acme/app", ...COMMIT_ARGS, sessionToken: "payload-session-1", twoFactorApprovalId: "payload-approval-1" };
    const blockedTransportNamed = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: transportNamedArgs,
        sessionToken: aliceToken,
      }),
    );
    expect(blockedTransportNamed.submittedArgsHash).toEqual(Option.some(await hashTwoFactorActionArgs(transportNamedArgs)));
    expect(blockedTransportNamed.argsHash).toBe(await hashTwoFactorActionArgs({ ...transportNamedArgs, id: "1515672628" }));
    expect(blockedTransportNamed.submittedArgsHash).not.toEqual(Option.some(expectedSubmittedPrimaryHash));
    expect(blockedTransportNamed.argsHash).not.toBe(expectedResolvedPrimaryHash);

    const fetchedTransportNamed = await t.query(fns.twoFactor.getChallenge, { challengeId: blockedTransportNamed.challengeId, sessionToken: aliceToken });
    if (fetchedTransportNamed.status !== "found") throw new Error("Expected transport-named challenge to be found");
    await t.action(fns.twoFactor.approve, {
      challengeId: blockedTransportNamed.challengeId,
      verification: {
        method: "passkey",
        assertion: await signTestWebAuthnAssertion({
          ...SIGN_ASSERTION_DEFAULTS,
          passkey: alicePasskey,
          challenge: fetchedTransportNamed.challenge.webAuthnChallenge,
        }),
      },
      sessionToken: aliceToken,
    });

    const mutatedSessionArg = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { ...transportNamedArgs, sessionToken: "payload-session-2" },
      twoFactorApprovalId: blockedTransportNamed.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(mutatedSessionArg).reason).toContain("does not match this resource action");

    const mutatedApprovalArg = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { ...transportNamedArgs, twoFactorApprovalId: "payload-approval-2" },
      twoFactorApprovalId: blockedTransportNamed.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(mutatedApprovalArg).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(2);

    const allowedTransportNamed = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: transportNamedArgs,
      twoFactorApprovalId: blockedTransportNamed.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedTransportNamed.status).toBe("answered");
    expect(executedCalls).toHaveLength(3);
  });

  test("binds submittedArgsHash on connectors:call (including absent args), preserves backwards compatibility, and blocks mid-flight tamper", async () => {
    const { t, fns, executedCalls, fullConnectionId, aliceToken, alicePasskey } = await makeRewriteRuntimeServer();

    const approveAlice = async (challengeId: string) => {
      const fetched = await t.query(fns.twoFactor.getChallenge, { challengeId, sessionToken: aliceToken });
      if (fetched.status !== "found") throw new Error("Expected challenge to be found");
      await t.action(fns.twoFactor.approve, {
        challengeId,
        verification: {
          method: "passkey",
          assertion: await signTestWebAuthnAssertion({
            ...SIGN_ASSERTION_DEFAULTS,
            passkey: alicePasskey,
            challenge: fetched.challenge.webAuthnChallenge,
          }),
        },
        sessionToken: aliceToken,
      });
      return fetched.challenge;
    };

    // 1. connectors:call with immutable-ID rewrite.
    const callSubmitted = { id: "acme/app", ...COMMIT_ARGS, title: "Call rewrite commit" };
    const callResolved = { id: "1515672628", ...COMMIT_ARGS, title: "Call rewrite commit" };
    const blockedCall = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.call, {
        connection: fullConnectionId,
        module: "repositories",
        function: "commitSource",
        args: callSubmitted,
        sessionToken: aliceToken,
      }),
    );
    expect(blockedCall.submittedArgsHash).toEqual(Option.some(await hashTwoFactorActionArgs(callSubmitted)));
    expect(blockedCall.argsHash).toBe(await hashTwoFactorActionArgs(callResolved));
    await approveAlice(blockedCall.challengeId);

    const mismatchedCall = await t.action(fns.connectors.call, {
      connection: fullConnectionId,
      module: "repositories",
      function: "commitSource",
      args: callResolved,
      twoFactorApprovalId: blockedCall.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(mismatchedCall).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(0);

    const allowedCall = await t.action(fns.connectors.call, {
      connection: fullConnectionId,
      module: "repositories",
      function: "commitSource",
      args: callSubmitted,
      twoFactorApprovalId: blockedCall.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedCall).toEqual({ status: "committed", id: "1515672628" });
    expect(executedCalls).toHaveLength(1);

    // 2. connectors:call with absent args treated as {}.
    const emptyArgsHash = await hashTwoFactorActionArgs({});
    const blockedList = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.call, {
        connection: fullConnectionId,
        module: "repositories",
        function: "list",
        sessionToken: aliceToken,
      }),
    );
    expect(blockedList.submittedArgsHash).toEqual(Option.some(emptyArgsHash));
    expect(blockedList.argsHash).toBe(emptyArgsHash);
    await approveAlice(blockedList.challengeId);

    const mismatchedList = await t.action(fns.connectors.call, {
      connection: fullConnectionId,
      module: "repositories",
      function: "list",
      args: { extra: true },
      twoFactorApprovalId: blockedList.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(mismatchedList).reason).toContain("does not match this resource action");
    expect(executedCalls).toHaveLength(1);

    const allowedList = await t.action(fns.connectors.call, {
      connection: fullConnectionId,
      module: "repositories",
      function: "list",
      twoFactorApprovalId: blockedList.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedList).toEqual({ status: "listed", items: [] });
    expect(executedCalls).toHaveLength(2);

    // 3. Backwards compatibility: pre-upgrade row without submittedArgsHash decodes cleanly and cannot be consumed by a new call with submittedArgsHash.
    const legacySubmitted = { id: "acme/app", ...COMMIT_ARGS, title: "Pre-upgrade challenge" };
    const legacyResolved = { id: "1515672628", ...COMMIT_ARGS, title: "Pre-upgrade challenge" };
    const legacySubmittedHash = await hashTwoFactorActionArgs(legacySubmitted);
    const legacyResolvedHash = await hashTwoFactorActionArgs(legacyResolved);
    const legacyNoSubmittedFp = twoFactorFingerprint({
      actor: "human",
      requestedBy: "account:acct-alice",
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      connectorMount: "github",
      maybeConnectionId: Option.some(fullConnectionId),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeWorkflow: Option.none(),
      maybeStep: Option.none(),
      maybeRun: Option.none(),
      argsHash: legacyResolvedHash,
      maybeSubmittedArgsHash: Option.none(),
    });
    const newFp = twoFactorFingerprint({
      actor: "human",
      requestedBy: "account:acct-alice",
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      connectorMount: "github",
      maybeConnectionId: Option.some(fullConnectionId),
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      maybeWorkflow: Option.none(),
      maybeStep: Option.none(),
      maybeRun: Option.none(),
      argsHash: legacyResolvedHash,
      maybeSubmittedArgsHash: Option.some(legacySubmittedHash),
    });
    const futureExpiry = Date.now() + 600_000;
    await t.run(async ({ db }) => {
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: "tfa_pre_upgrade_legacy_fp",
        challengeNonce: "pre-upgrade-nonce-1",
        fingerprint: legacyNoSubmittedFp,
        argsHash: legacyResolvedHash,
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        connectionId: fullConnectionId,
        instance: "1515672628",
        permission: "write-source",
        functionName: "commitSource",
        status: "approved",
        createdAt: Date.now(),
        expiresAt: futureExpiry,
      });
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: "tfa_pre_upgrade_same_fp",
        challengeNonce: "pre-upgrade-nonce-2",
        fingerprint: newFp,
        argsHash: legacyResolvedHash,
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        connectionId: fullConnectionId,
        instance: "1515672628",
        permission: "write-source",
        functionName: "commitSource",
        status: "approved",
        createdAt: Date.now(),
        expiresAt: futureExpiry,
      });
    });

    const fetchedLegacy = await t.query(fns.twoFactor.getChallenge, { challengeId: "tfa_pre_upgrade_legacy_fp", sessionToken: aliceToken });
    expect(fetchedLegacy.status).toBe("found");
    if (fetchedLegacy.status !== "found") throw new Error("Expected legacy challenge to decode cleanly");
    expect("submittedArgsHash" in fetchedLegacy.challenge).toBe(false);

    const legacyExplicitRefused = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: legacySubmitted,
      twoFactorApprovalId: "tfa_pre_upgrade_same_fp",
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(legacyExplicitRefused).reason).toContain("does not match this resource action");

    const legacyImplicitBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: legacySubmitted,
        sessionToken: aliceToken,
      }),
    );
    expect(legacyImplicitBlocked.challengeId).not.toBe("tfa_pre_upgrade_legacy_fp");
    expect(legacyImplicitBlocked.challengeId).not.toBe("tfa_pre_upgrade_same_fp");
    expect(executedCalls).toHaveLength(2);

    // Conversely, an approved challenge WITH submittedArgsHash cannot be consumed by a caller without submittedArgsHash.
    const approvedNew = await approveAlice(legacyImplicitBlocked.challengeId);
    const consumeWithoutSubmitted = await t.mutation(fns.twoFactor._recordOrConsume, {
      actor: "human",
      requestedBy: "account:acct-alice",
      provider: "git-host",
      resourceType: "repository",
      module: "repositories",
      connectorMount: "github",
      connectionId: fullConnectionId,
      instance: "1515672628",
      permission: "write-source",
      functionName: "commitSource",
      argsHash: legacyResolvedHash,
      changeSummary: "Commit",
      actionLabel: "Commit source",
      resourceTypeLabel: "Repositories",
      targetLabel: "1515672628",
      approvalId: approvedNew.challengeId,
      ttlMs: 60_000,
    });
    expect(consumeWithoutSubmitted).toEqual({
      status: "invalid_approval",
      reason: `2FA approval ${approvedNew.challengeId} does not match this resource action.`,
    });

    // 4. Mid-flight submittedArgsHash tamper on a pending challenge is refused by _commitApprove.
    const tamperBlocked = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: { id: "acme/app", ...COMMIT_ARGS, title: "Mid-flight submittedArgsHash tamper" },
        sessionToken: aliceToken,
      }),
    );
    const tamperFetched = await t.query(fns.twoFactor.getChallenge, { challengeId: tamperBlocked.challengeId, sessionToken: aliceToken });
    if (tamperFetched.status !== "found") throw new Error("Expected tamper challenge to be found");
    await t.run(async ({ db }) => {
      const maybeRow = Option.fromNullOr(
        await db
          .query("twoFactorChallenges")
          .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", tamperBlocked.challengeId))
          .first(),
      );
      if (Option.isSome(maybeRow)) {
        await db.patch(maybeRow.value._id, { submittedArgsHash: "f".repeat(64) });
      }
    });
    await expect(
      t.mutation(fns.twoFactor._commitApprove, {
        challengeId: tamperBlocked.challengeId,
        sessionToken: aliceToken,
        expectedChallengeNonce: tamperFetched.challenge.challengeNonce,
        expectedArgsHash: tamperFetched.challenge.argsHash,
        ...Record.getSomes({ expectedSubmittedArgsHash: Option.fromUndefinedOr(tamperFetched.challenge.submittedArgsHash) }),
        expectedWebAuthnChallenge: tamperFetched.challenge.webAuthnChallenge,
        verificationMethod: "passkey",
        verificationCredentialId: alicePasskey.credentialId,
        verificationProof: "{}",
      }),
    ).rejects.toThrow(/TwoFactorVerificationFailed/);
  });
});

describe("fail-closed explicit twoFactorApprovalId verification and consumption across policy changes", () => {
  const probeAction: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

  const makePolicyChangeServer = async (options: { readonly mountTwoFactor: boolean }) => {
    const executedCalls: Array<RecordedConnectorCall> = [];
    const activeOrgDef = createOrganization({
      ...ORGANIZATION_DEFAULTS,
      name: ORGANIZATION,
      connectors: [github],
      workflows: [reviewWorkflow],
      resources: [coreRepos],
      teams: [engineering],
      twoFactor: require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](apiRepo)],
        agent: [git.permissions.repository["write-source"](apiRepo)],
      }),
    });
    const narrowedOrgDef = createOrganization({
      ...ORGANIZATION_DEFAULTS,
      name: ORGANIZATION,
      connectors: [github],
      workflows: [reviewWorkflow],
      resources: [coreRepos],
      teams: [engineering],
      twoFactor: require2FA({
        ...REQUIRE_2FA_DEFAULTS,
        human: [git.permissions.repository["write-source"](webRepo)],
        agent: [git.permissions.repository["write-source"](webRepo)],
      }),
    });

    const teamsApi = teamFunctions({ organization: activeOrgDef });
    const sessionSyncApi = sessionSyncFunctions({ organization: ORGANIZATION });
    const twoFactorApi = twoFactorFunctions({
      ...TWO_FACTOR_FUNCTIONS_DEFAULTS,
      organization: ORGANIZATION,
      policy: activeOrgDef.twoFactorPolicy,
      teams: teamAuth(activeOrgDef.policy),
    });
    const sharedConnectorInput = {
      ...CONNECTOR_DEFAULTS,
      ...organizationAuthz(activeOrgDef.authzPolicy),
      organization: ORGANIZATION,
      installed: [github],
      declaredResources: activeOrgDef.resources,
      workflows: activeOrgDef.workflows,
      components: componentsGeneric(),
    };
    const connectorsActiveApi = connectorFunctions({
      ...sharedConnectorInput,
      ...twoFactorAuth(activeOrgDef.twoFactorPolicy),
      module: "connectors",
    });
    const connectorsNarrowedApi = connectorFunctions({
      ...sharedConnectorInput,
      ...twoFactorAuth(narrowedOrgDef.twoFactorPolicy),
      module: "connectorsNarrowed",
    });
    const connectorsDisabledApi = connectorFunctions({
      ...sharedConnectorInput,
      ...TWO_FACTOR_DEFAULTS,
      module: "connectorsDisabled",
    });
    const sharedWorkflowInput = {
      workflowNames: ["review"],
      workflows: [reviewWorkflow],
      components: componentsGeneric(),
      connectors: { organization: ORGANIZATION, installed: [github] },
      workerModelResources: {},
      otherUses: [],
    };
    const workflowsActiveApi = workflowFunctions(
      sharedWorkflowInput,
      teamAuth(activeOrgDef.policy),
      twoFactorAuth(activeOrgDef.twoFactorPolicy),
      organizationAuthz(activeOrgDef.authzPolicy),
    );
    const workflowsNarrowedApi = workflowFunctions(
      sharedWorkflowInput,
      teamAuth(narrowedOrgDef.policy),
      twoFactorAuth(narrowedOrgDef.twoFactorPolicy),
      organizationAuthz(narrowedOrgDef.authzPolicy),
    );
    const workflowsDisabledApi = workflowFunctions(
      sharedWorkflowInput,
      teamAuth(activeOrgDef.policy),
      TWO_FACTOR_DEFAULTS,
      organizationAuthz(activeOrgDef.authzPolicy),
    );
    const probeApi = {
      checkUnresolved: probeAction({
        args: { approvalId: v.string() },
        handler: async (ctx, args) =>
          await enforceResolvedActionTwoFactor(ctx, {
            settings: TWO_FACTOR_DEFAULTS,
            components: componentsGeneric(),
            actor: "agent",
            requestedBy: "workflow:review",
            connectorMount: "unknownMount",
            maybeConnectionId: Option.none(),
            module: "unknownModule",
            functionName: "unknownAction",
            instance: "acme/api",
            actionArgs: {},
            maybeSubmittedActionArgs: Option.none(),
            maybeProvider: Option.none(),
            maybeResourceType: Option.none(),
            maybeDeviceId: Option.none(),
            maybeDeviceName: Option.none(),
            maybeWorkflow: Option.some("review"),
            maybeStep: Option.some("write"),
            maybeRun: Option.some("r1"),
            maybeApprovalId: Option.some(args.approvalId),
          }),
      }),
    };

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

    const baseModules = {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/schema.ts": async () => ({ default: schema }),
      "./convex/sessionSync.ts": async () => sessionSyncApi,
      "./convex/teams.ts": async () => teamsApi,
      "./convex/connectors.ts": async () => connectorsActiveApi,
      "./convex/connectorsNarrowed.ts": async () => connectorsNarrowedApi,
      "./convex/connectorsDisabled.ts": async () => connectorsDisabledApi,
      "./convex/workflows.ts": async () => workflowsActiveApi,
      "./convex/workflowsNarrowed.ts": async () => workflowsNarrowedApi,
      "./convex/workflowsDisabled.ts": async () => workflowsDisabledApi,
      "./convex/twoFactorProbe.ts": async () => probeApi,
    };

    const t = convexTest(schema, options.mountTwoFactor ? { ...baseModules, "./convex/twoFactor.ts": async () => twoFactorApi } : baseModules);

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
                  operations: [{ name: "commitSource", requires: "write-source", idArguments: [], args: {}, returns: {} }],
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
        seed: fakeMutation({
          args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
          handler: async (ctx, args) => await ctx.db.insert("connections", args),
        }),
      }),
      "./component/repositories.ts": async () => ({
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

    const connA = Schema.decodeUnknownSync(Schema.String)(
      await t.run(
        async (ctx) =>
          await ctx.runMutation(componentFunction<"mutation">(componentsGeneric(), { mount: "github", module: "connection", name: "seed" }), {
            organization: ORGANIZATION,
            accountId: "gh-1",
            accountName: "acme-primary-bot",
          }),
      ),
    );
    const connB = Schema.decodeUnknownSync(Schema.String)(
      await t.run(
        async (ctx) =>
          await ctx.runMutation(componentFunction<"mutation">(componentsGeneric(), { mount: "github", module: "connection", name: "seed" }), {
            organization: ORGANIZATION,
            accountId: "gh-2",
            accountName: "acme-secondary-bot",
          }),
      ),
    );
    const fullConnA = `github:${connA}`;
    const fullConnB = `github:${connB}`;

    await t.run(async ({ db }) => {
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "github",
        mount: "github",
        alias: "primary",
        connectionId: fullConnA,
        createdAt: 0,
      });
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "github",
        mount: "github",
        alias: "secondary",
        connectionId: fullConnB,
        createdAt: 0,
      });
      await db.insert("connectorProviderDefaults", {
        organization: ORGANIZATION,
        provider: "git-host",
        connectionId: fullConnA,
        updatedAt: 1,
      });
      await db.insert("resourceBindings", {
        workflow: "review",
        resource: "code",
        provider: "git-host",
        type: "repository",
        connection: fullConnA,
        instance: "acme/api",
        immutableId: "11",
      });
    });

    const fns = {
      sessionSync: { applyEvent: mutationOf("sessionSync:_applyEvent", sessionSyncApi._applyEvent) },
      teams: {
        bootstrapAdmin: mutationOf("teams:bootstrapAdmin", teamsApi.bootstrapAdmin),
        setMemberTeams: mutationOf("teams:setMemberTeams", teamsApi.setMemberTeams),
      },
      twoFactor: {
        getChallenge: queryOf("twoFactor:getChallenge", twoFactorApi.getChallenge),
        approve: actionOf("twoFactor:approve", twoFactorApi.approve),
        deny: mutationOf("twoFactor:deny", twoFactorApi.deny),
      },
      connectors: {
        on: actionOf("connectors:on", connectorsActiveApi.on),
        call: actionOf("connectors:call", connectorsActiveApi.call),
      },
      connectorsNarrowed: {
        on: actionOf("connectorsNarrowed:on", connectorsNarrowedApi.on),
        call: actionOf("connectorsNarrowed:call", connectorsNarrowedApi.call),
      },
      connectorsDisabled: {
        on: actionOf("connectorsDisabled:on", connectorsDisabledApi.on),
        call: actionOf("connectorsDisabled:call", connectorsDisabledApi.call),
      },
      workflows: {
        callResource: actionOf("workflows:callResource", workflowsActiveApi.callResource),
      },
      workflowsNarrowed: {
        callResource: actionOf("workflowsNarrowed:callResource", workflowsNarrowedApi.callResource),
      },
      workflowsDisabled: {
        callResource: actionOf("workflowsDisabled:callResource", workflowsDisabledApi.callResource),
      },
      probe: {
        checkUnresolved: actionOf("twoFactorProbe:checkUnresolved", probeApi.checkUnresolved),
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
    const ownerPasskey = await createTestPasskey();
    const alicePasskey = await createTestPasskey();
    const now = Date.now();
    await t.mutation(fns.sessionSync.applyEvent, {
      seq: 1,
      sentAt: now,
      event: { kind: "syncPasskeys", accountId: "acct-owner", passkeys: [{ credentialId: ownerPasskey.credentialId, publicKey: ownerPasskey.publicKeyCose }] },
    });
    await t.mutation(fns.sessionSync.applyEvent, {
      seq: 2,
      sentAt: now,
      event: { kind: "syncPasskeys", accountId: "acct-alice", passkeys: [{ credentialId: alicePasskey.credentialId, publicKey: alicePasskey.publicKeyCose }] },
    });
    await t.mutation(fns.teams.bootstrapAdmin, { account: "acct-owner" });
    await t.mutation(fns.teams.setMemberTeams, { account: "acct-alice", teams: ["engineering"], sessionToken: ownerToken });

    const approveChallenge = async (challengeId: string, passkey: TestPasskey, sessionToken: string) => {
      const fetched = await t.query(fns.twoFactor.getChallenge, { challengeId, sessionToken });
      if (fetched.status !== "found") throw new Error("Expected challenge to be found");
      const assertion = await signTestWebAuthnAssertion({
        ...SIGN_ASSERTION_DEFAULTS,
        passkey,
        challenge: fetched.challenge.webAuthnChallenge,
      });
      return await t.action(fns.twoFactor.approve, {
        challengeId,
        verification: { method: "passkey", assertion },
        sessionToken,
      });
    };

    const readChallengeRow = async (challengeId: string) =>
      await t.run(async ({ db }) =>
        Option.fromNullOr(
          await db
            .query("twoFactorChallenges")
            .withIndex("by_org_challenge", (q) => q.eq("organization", ORGANIZATION).eq("challengeId", challengeId))
            .first(),
        ),
      );

    return {
      t,
      fns,
      executedCalls,
      fullConnA,
      fullConnB,
      ownerToken,
      aliceToken,
      ownerPasskey,
      alicePasskey,
      approveChallenge,
      readChallengeRow,
    };
  };

  test("verifies and consumes explicit twoFactorApprovalId after policy narrows across all three entrypoints and refuses replay", async () => {
    const { t, fns, executedCalls, fullConnA, ownerToken, aliceToken, ownerPasskey, alicePasskey, approveChallenge, readChallengeRow } =
      await makePolicyChangeServer({ mountTwoFactor: true });

    // 1. connectors:on: challenge created & approved under active rule -> policy narrows to webRepo -> explicit approval is verified, consumed, and single-use.
    const onArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Policy-narrowed connectors:on" };
    const challengeOn = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: onArgs,
        sessionToken: aliceToken,
      }),
    );
    await approveChallenge(challengeOn.challengeId, alicePasskey, aliceToken);

    const allowedOn = await t.action(fns.connectorsNarrowed.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: onArgs,
      twoFactorApprovalId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedOn.status).toBe("answered");
    expect(executedCalls).toHaveLength(1);
    const maybeConsumedOn = await readChallengeRow(challengeOn.challengeId);
    expect(Option.map(maybeConsumedOn, (row) => row.status)).toEqual(Option.some("consumed"));
    expect(Option.isSome(Option.flatMap(maybeConsumedOn, (row) => Option.fromUndefinedOr(row.consumedAt)))).toBe(true);

    const replayOn = await t.action(fns.connectorsNarrowed.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: onArgs,
      twoFactorApprovalId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(replayOn).reason).toContain("already been used");
    expect(executedCalls).toHaveLength(1);

    // 2. connectors:call: same lifecycle across policy narrowing.
    const callArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Policy-narrowed connectors:call" };
    const challengeCall = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.call, {
        connection: fullConnA,
        module: "repositories",
        function: "commitSource",
        args: callArgs,
        sessionToken: aliceToken,
      }),
    );
    await approveChallenge(challengeCall.challengeId, alicePasskey, aliceToken);

    const allowedCall = await t.action(fns.connectorsNarrowed.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: callArgs,
      twoFactorApprovalId: challengeCall.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedCall).toEqual({ status: "committed", id: "acme/api" });
    expect(executedCalls).toHaveLength(2);
    const maybeConsumedCall = await readChallengeRow(challengeCall.challengeId);
    expect(Option.map(maybeConsumedCall, (row) => row.status)).toEqual(Option.some("consumed"));
    expect(Option.isSome(Option.flatMap(maybeConsumedCall, (row) => Option.fromUndefinedOr(row.consumedAt)))).toBe(true);

    const replayCall = await t.action(fns.connectorsNarrowed.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: callArgs,
      twoFactorApprovalId: challengeCall.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(replayCall).reason).toContain("already been used");
    expect(executedCalls).toHaveLength(2);

    // 3. workflows:callResource: same lifecycle across policy narrowing.
    const wfArgs = { ...COMMIT_ARGS, title: "Policy-narrowed workflows:callResource" };
    const challengeWf = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: wfArgs,
      }),
    );
    await approveChallenge(challengeWf.challengeId, ownerPasskey, ownerToken);

    const allowedWf = await t.action(fns.workflowsNarrowed.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: wfArgs,
      twoFactorApprovalId: challengeWf.challengeId,
    });
    expect(allowedWf).toEqual({ status: "committed", id: "11" });
    expect(executedCalls).toHaveLength(3);
    const maybeConsumedWf = await readChallengeRow(challengeWf.challengeId);
    expect(Option.map(maybeConsumedWf, (row) => row.status)).toEqual(Option.some("consumed"));
    expect(Option.isSome(Option.flatMap(maybeConsumedWf, (row) => Option.fromUndefinedOr(row.consumedAt)))).toBe(true);

    const replayWf = await t.action(fns.workflowsNarrowed.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: wfArgs,
      twoFactorApprovalId: challengeWf.challengeId,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(replayWf).reason).toContain("already been used");
    expect(executedCalls).toHaveLength(3);

    // 4. Calls WITHOUT twoFactorApprovalId under the narrowed policy execute normally.
    const plainOn = await t.action(fns.connectorsNarrowed.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: onArgs,
      sessionToken: aliceToken,
    });
    expect(plainOn.status).toBe("answered");

    const plainCall = await t.action(fns.connectorsNarrowed.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: callArgs,
      sessionToken: aliceToken,
    });
    expect(plainCall).toEqual({ status: "committed", id: "acme/api" });

    const plainWf = await t.action(fns.workflowsNarrowed.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: wfArgs,
    });
    expect(plainWf).toEqual({ status: "committed", id: "11" });
    expect(executedCalls).toHaveLength(6);
  });

  test("verifies and consumes explicit twoFactorApprovalId when policy is disabled and refuses invalid approvals with zero execution", async () => {
    const { t, fns, executedCalls, fullConnA, fullConnB, ownerToken, aliceToken, ownerPasskey, alicePasskey, approveChallenge, readChallengeRow } =
      await makePolicyChangeServer({ mountTwoFactor: true });

    // 1. Valid approved challenges are still verified and consumed across all three entrypoints when maybeTwoFactor is Option.none().
    const onArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Disabled-policy valid on" };
    const challengeOn = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: onArgs,
        sessionToken: aliceToken,
      }),
    );
    await approveChallenge(challengeOn.challengeId, alicePasskey, aliceToken);

    const allowedOn = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: onArgs,
      twoFactorApprovalId: challengeOn.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedOn.status).toBe("answered");
    expect(Option.map(await readChallengeRow(challengeOn.challengeId), (row) => row.status)).toEqual(Option.some("consumed"));

    const callArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Disabled-policy valid call" };
    const challengeCall = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.call, {
        connection: fullConnA,
        module: "repositories",
        function: "commitSource",
        args: callArgs,
        sessionToken: aliceToken,
      }),
    );
    await approveChallenge(challengeCall.challengeId, alicePasskey, aliceToken);

    const allowedCall = await t.action(fns.connectorsDisabled.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: callArgs,
      twoFactorApprovalId: challengeCall.challengeId,
      sessionToken: aliceToken,
    });
    expect(allowedCall).toEqual({ status: "committed", id: "acme/api" });
    expect(Option.map(await readChallengeRow(challengeCall.challengeId), (row) => row.status)).toEqual(Option.some("consumed"));

    const wfArgs = { ...COMMIT_ARGS, title: "Disabled-policy valid workflow" };
    const challengeWf = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: wfArgs,
      }),
    );
    await approveChallenge(challengeWf.challengeId, ownerPasskey, ownerToken);

    const allowedWf = await t.action(fns.workflowsDisabled.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: wfArgs,
      twoFactorApprovalId: challengeWf.challengeId,
    });
    expect(allowedWf).toEqual({ status: "committed", id: "11" });
    expect(Option.map(await readChallengeRow(challengeWf.challengeId), (row) => row.status)).toEqual(Option.some("consumed"));
    expect(executedCalls).toHaveLength(3);

    // 2. Wrong-args and wrong-connection retries under disabled policy are refused with zero connector execution.
    const mismatchArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Disabled-policy mismatch base" };
    const approvedMismatch = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: mismatchArgs,
        sessionToken: aliceToken,
      }),
    );
    await approveChallenge(approvedMismatch.challengeId, alicePasskey, aliceToken);

    const wrongArgsOn = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: { ...mismatchArgs, title: "Tampered args" },
      twoFactorApprovalId: approvedMismatch.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(wrongArgsOn).reason).toContain("does not match this resource action");

    const wrongConnOn = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      connector: "github.secondary",
      args: mismatchArgs,
      twoFactorApprovalId: approvedMismatch.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(wrongConnOn).reason).toContain("does not match this resource action");

    const wrongConnCall = await t.action(fns.connectorsDisabled.call, {
      connection: fullConnB,
      module: "repositories",
      function: "commitSource",
      args: mismatchArgs,
      twoFactorApprovalId: approvedMismatch.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(wrongConnCall).reason).toContain("does not match this resource action");

    // 3. Pending (unapproved) and denied challenges supplied explicitly are refused with zero execution.
    const pendingArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Disabled-policy pending human" };
    const pendingHuman = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.connectors.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: pendingArgs,
        sessionToken: aliceToken,
      }),
    );
    const pendingOnRefused = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: pendingArgs,
      twoFactorApprovalId: pendingHuman.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(pendingOnRefused).reason).toContain("has not been approved");

    const pendingCallRefused = await t.action(fns.connectorsDisabled.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: pendingArgs,
      twoFactorApprovalId: pendingHuman.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(pendingCallRefused).reason).toContain("has not been approved");

    await t.mutation(fns.twoFactor.deny, { challengeId: pendingHuman.challengeId, sessionToken: aliceToken });
    const deniedOnRefused = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: pendingArgs,
      twoFactorApprovalId: pendingHuman.challengeId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(deniedOnRefused).reason).toContain("was denied");

    const pendingWfArgs = { ...COMMIT_ARGS, title: "Disabled-policy pending workflow" };
    const pendingWf = Schema.decodeUnknownSync(TwoFactorRequiredSchema)(
      await t.action(fns.workflows.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: pendingWfArgs,
      }),
    );
    const pendingWfRefused = await t.action(fns.workflowsDisabled.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: pendingWfArgs,
      twoFactorApprovalId: pendingWf.challengeId,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(pendingWfRefused).reason).toContain("has not been approved");

    await t.mutation(fns.twoFactor.deny, { challengeId: pendingWf.challengeId, sessionToken: ownerToken });
    const deniedWfRefused = await t.action(fns.workflowsDisabled.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: pendingWfArgs,
      twoFactorApprovalId: pendingWf.challengeId,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(deniedWfRefused).reason).toContain("was denied");

    // 4. Expired approved challenge is refused and transitioned to status: "expired".
    const maybeApprovedRow = await readChallengeRow(approvedMismatch.challengeId);
    if (Option.isNone(maybeApprovedRow)) throw new Error("Expected approved mismatch row");
    const expiredApprovalId = "tfa_disabled_policy_expired";
    const past = Date.now() - 60_000;
    await t.run(async ({ db }) => {
      await db.insert("twoFactorChallenges", {
        organization: ORGANIZATION,
        challengeId: expiredApprovalId,
        challengeNonce: "expired-disabled-nonce",
        fingerprint: maybeApprovedRow.value.fingerprint,
        argsHash: approvedMismatch.argsHash,
        ...Record.getSomes({
          submittedArgsHash: approvedMismatch.submittedArgsHash,
          connectionId: approvedMismatch.connectionId,
        }),
        actor: "human",
        requestedBy: "account:acct-alice",
        provider: "git-host",
        resourceType: "repository",
        module: "repositories",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        status: "approved",
        createdAt: past - 1000,
        expiresAt: past,
      });
    });
    const expiredRefused = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: mismatchArgs,
      twoFactorApprovalId: expiredApprovalId,
      sessionToken: aliceToken,
    });
    expect(Schema.decodeUnknownSync(RefusedSchema)(expiredRefused).reason).toContain("has expired");
    expect(Option.map(await readChallengeRow(expiredApprovalId), (row) => row.status)).toEqual(Option.some("expired"));

    // 5. Nonexistent, empty, and whitespace-only approval IDs are refused fail-closed across all three entrypoints.
    for (const [badApprovalId, expectedFragment] of [
      ["tfa_does_not_exist", "was not found"],
      ["", "must not be empty"],
      ["   ", "must not be empty"],
    ] as const) {
      const badOn = await t.action(fns.connectorsDisabled.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: mismatchArgs,
        twoFactorApprovalId: badApprovalId,
        sessionToken: aliceToken,
      });
      expect(Schema.decodeUnknownSync(RefusedSchema)(badOn).reason).toContain(expectedFragment);

      const badCall = await t.action(fns.connectorsDisabled.call, {
        connection: fullConnA,
        module: "repositories",
        function: "commitSource",
        args: mismatchArgs,
        twoFactorApprovalId: badApprovalId,
        sessionToken: aliceToken,
      });
      expect(Schema.decodeUnknownSync(RefusedSchema)(badCall).reason).toContain(expectedFragment);

      const badWf = await t.action(fns.workflowsDisabled.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: pendingWfArgs,
        twoFactorApprovalId: badApprovalId,
      });
      expect(Schema.decodeUnknownSync(RefusedSchema)(badWf).reason).toContain(expectedFragment);
    }

    // 6. Unresolved target descriptor without provider/resourceType fails closed when explicit approvalId is provided.
    const unresolvedOutcome = await t.action(fns.probe.checkUnresolved, { approvalId: approvedMismatch.challengeId });
    expect(unresolvedOutcome).toEqual({
      status: "refused",
      reason: "Two-factor approval cannot be verified because the target resource action could not be resolved.",
    });

    expect(executedCalls).toHaveLength(3);
  });

  test("fails closed when policy is disabled and twoFactor module is unmounted, while allowing normal calls without twoFactorApprovalId", async () => {
    const { t, fns, executedCalls, fullConnA, aliceToken } = await makePolicyChangeServer({ mountTwoFactor: false });

    const onArgs = { id: "acme/api", ...COMMIT_ARGS, title: "Unmounted twoFactor test" };
    for (const approvalId of ["tfa_unmounted_approval", ""]) {
      const refusedOn = await t.action(fns.connectorsDisabled.on, {
        provider: "git-host",
        resource: "repository",
        action: "commitSource",
        args: onArgs,
        twoFactorApprovalId: approvalId,
        sessionToken: aliceToken,
      });
      expect(Schema.decodeUnknownSync(RefusedSchema)(refusedOn).reason).toContain("unavailable");

      const refusedCall = await t.action(fns.connectorsDisabled.call, {
        connection: fullConnA,
        module: "repositories",
        function: "commitSource",
        args: onArgs,
        twoFactorApprovalId: approvalId,
        sessionToken: aliceToken,
      });
      expect(Schema.decodeUnknownSync(RefusedSchema)(refusedCall).reason).toContain("unavailable");

      const refusedWf = await t.action(fns.workflowsDisabled.callResource, {
        workflow: "review",
        step: "write",
        run: "r1",
        resource: "code",
        module: "repositories",
        function: "commitSource",
        args: COMMIT_ARGS,
        twoFactorApprovalId: approvalId,
      });
      expect(Schema.decodeUnknownSync(RefusedSchema)(refusedWf).reason).toContain("unavailable");
    }
    expect(executedCalls).toHaveLength(0);

    // Calls WITHOUT twoFactorApprovalId continue to execute normally.
    const allowedOn = await t.action(fns.connectorsDisabled.on, {
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      args: onArgs,
      sessionToken: aliceToken,
    });
    expect(allowedOn.status).toBe("answered");

    const allowedCall = await t.action(fns.connectorsDisabled.call, {
      connection: fullConnA,
      module: "repositories",
      function: "commitSource",
      args: onArgs,
      sessionToken: aliceToken,
    });
    expect(allowedCall).toEqual({ status: "committed", id: "acme/api" });

    const allowedWf = await t.action(fns.workflowsDisabled.callResource, {
      workflow: "review",
      step: "write",
      run: "r1",
      resource: "code",
      module: "repositories",
      function: "commitSource",
      args: COMMIT_ARGS,
    });
    expect(allowedWf).toEqual({ status: "committed", id: "11" });
    expect(executedCalls).toHaveLength(3);
  });

  test("refuses explicit twoFactorApprovalId supplied by non-person callers (CI job and cloud machine) on connectors:on and connectors:call", async () => {
    const { t, fns, executedCalls, fullConnA } = await makePolicyChangeServer({ mountTwoFactor: true });

    const maybeSecretBefore = Option.fromUndefinedOr(process.env[SESSION_SYNC_SECRET_VARIABLE]);
    const maybeOwnerBefore = Option.fromUndefinedOr(process.env[GITHUB_OWNER_ID_VARIABLE]);
    const now = Date.now();
    const deadline = now + 60_000;

    try {
      process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-explicit-2fa-ci-worker-secret";
      process.env[GITHUB_OWNER_ID_VARIABLE] = "1001";

      const mintedCi = await mintCiSessionToken({
        organization: ORGANIZATION,
        kind: "job",
        job: {
          repository: { id: "11", owner: "acme", name: "api" },
          repositoryOwnerId: "1001",
          workflowRef: "acme/api/.github/workflows/pipeline.yml@refs/heads/main",
          jobWorkflowRef: SHARED_PIPELINE_WORKFLOW_REF,
          ref: DEFAULT_BRANCH_REF,
          eventName: "push",
          environment: "Production",
        },
        oidcExpSeconds: Math.floor(now / 1000) + 600,
        oidcIatSeconds: Math.floor(now / 1000) - 10,
        now,
        maybeSecret: Option.none(),
      });
      if (mintedCi.status !== "authenticated") throw new Error("Expected CI session token to be minted");

      await t.run(async ({ db }) => {
        await db.insert("computeLaunches", {
          worker: "pool/w1",
          connection: "c1",
          holder: workflowHolder("review"),
          workflow: "review",
          resource: "machines",
          state: "running",
          deadline,
          startedAt: now,
          receipt: { organization: ORGANIZATION, pool: "pool", getBound: "handle:get", removeBound: "handle:remove" },
        });
      });
      const workerToken = await getWorkerSessionToken({
        organization: ORGANIZATION,
        worker: "pool/w1",
        workflow: "review",
        expiresAt: deadline,
      });

      const expectedNonPersonReason = "Two-factor approval IDs may only be supplied by a signed-in person.";
      for (const nonPersonToken of [mintedCi.sessionToken, workerToken]) {
        for (const approvalId of ["tfa_forged_non_person", ""]) {
          const refusedOn = await t.action(fns.connectors.on, {
            provider: "git-host",
            resource: "repository",
            action: "commitSource",
            args: { id: "acme/api", ...COMMIT_ARGS },
            twoFactorApprovalId: approvalId,
            sessionToken: nonPersonToken,
          });
          expect(Schema.decodeUnknownSync(RefusedSchema)(refusedOn).reason).toBe(expectedNonPersonReason);

          const refusedDisabledOn = await t.action(fns.connectorsDisabled.on, {
            provider: "git-host",
            resource: "repository",
            action: "commitSource",
            args: { id: "acme/api", ...COMMIT_ARGS },
            twoFactorApprovalId: approvalId,
            sessionToken: nonPersonToken,
          });
          expect(Schema.decodeUnknownSync(RefusedSchema)(refusedDisabledOn).reason).toBe(expectedNonPersonReason);

          const refusedCall = await t.action(fns.connectors.call, {
            connection: fullConnA,
            module: "repositories",
            function: "commitSource",
            args: { id: "acme/api", ...COMMIT_ARGS },
            twoFactorApprovalId: approvalId,
            sessionToken: nonPersonToken,
          });
          expect(Schema.decodeUnknownSync(RefusedSchema)(refusedCall).reason).toBe(expectedNonPersonReason);

          const refusedDisabledCall = await t.action(fns.connectorsDisabled.call, {
            connection: fullConnA,
            module: "repositories",
            function: "commitSource",
            args: { id: "acme/api", ...COMMIT_ARGS },
            twoFactorApprovalId: approvalId,
            sessionToken: nonPersonToken,
          });
          expect(Schema.decodeUnknownSync(RefusedSchema)(refusedDisabledCall).reason).toBe(expectedNonPersonReason);
        }
      }
    } finally {
      if (Option.isSome(maybeSecretBefore)) process.env[SESSION_SYNC_SECRET_VARIABLE] = maybeSecretBefore.value;
      else Reflect.deleteProperty(process.env, SESSION_SYNC_SECRET_VARIABLE);
      if (Option.isSome(maybeOwnerBefore)) process.env[GITHUB_OWNER_ID_VARIABLE] = maybeOwnerBefore.value;
      else Reflect.deleteProperty(process.env, GITHUB_OWNER_ID_VARIABLE);
    }

    expect(executedCalls).toHaveLength(0);
  });
});
