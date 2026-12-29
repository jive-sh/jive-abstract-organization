import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
  type MutationBuilder,
  type QueryBuilder,
  type RegisteredAction,
  type RegisteredMutation,
  type RegisteredQuery,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import { compute } from "jive-resource-provider-compute";
import { gitHost } from "jive-resource-provider-git-host";
import { digitalOceanIdentity } from "jive-connector-digitalocean";
import { githubIdentity } from "jive-connector-github";
import {
  ADMIN_TEAM,
  CONNECTOR_DEFAULTS,
  ORGANIZATION_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  TEAM_DEFAULTS,
  commentTables,
  computeFunctions,
  connector,
  connectorCliTables,
  connectorFunctions,
  createOrganization,
  defineTeam,
  keyFunctions,
  keyTables,
  orgPermissions,
  proposalFunctions,
  proposalTables,
  resourceGroup,
  resourceProvider,
  resourceTables,
  spendingLimitTables,
  sessionSyncFunctions,
  sessionSyncTables,
  teamAuth,
  teamFunctions,
  teamHolder,
  teamTables,
  validateOrganizationDefinition,
  workflowAdmissionTables,
  workflowCommentFunctions,
  workflowFunctions,
  workflowViewFunctions,
} from "../app/index";
import { componentFunction } from "../app/connectors/component-function";
import { workflowReferences } from "./workflow-references";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";

const makeConnectionKey = (version = 1): string => `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

const assertionFor = (rpId: string, text = "challenge"): ArrayBuffer => {
  const sha256 = (value: string) => [...new Bun.CryptoHasher("sha256").update(value).digest()];
  return new Uint8Array([...sha256(rpId), 0x05, 0, 0, 0, 0, ...sha256(text)]).buffer;
};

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
  maybeDescription: Option.some("Read workflows, read keys, and read core repositories"),
  permissions: [
    orgPermissions.connectors.read,
    orgPermissions.workflows.read,
    orgPermissions.workflows.comment,
    orgPermissions.keys.read,
    git.permissions.repository.read(coreRepos),
  ],
});

const releaseTeam = defineTeam({
  ...TEAM_DEFAULTS,
  name: "release",
  maybeDescription: Option.some("Sign npm passkey assertions and run compute workers"),
  permissions: [orgPermissions.keys.passkey("www.npmjs.com", "sign"), computeProvider.permissions.worker.run(workerPool)],
});

const securityTeam = defineTeam({
  ...TEAM_DEFAULTS,
  name: "security",
  maybeDescription: Option.some("Manage teams and sign SSH keys"),
  permissions: [orgPermissions.teams.read, orgPermissions.teams.manage, orgPermissions.keys.read, orgPermissions.keys.signSsh],
});

const orgDef = createOrganization({
  ...ORGANIZATION_DEFAULTS,
  name: ORGANIZATION,
  connectors: [github, doCompute],
  resources: [coreRepos, workerPool],
  teams: [engineering, releaseTeam, securityTeam],
});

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
const fakeAction: ActionBuilder<FakeConnectorModel, "public"> = actionGeneric;

const readGrantsRef = makeFunctionReference<
  "query",
  { connection: string; holder: string },
  ReadonlyArray<{ resourceType: string; instance: string; permission: string }>
>("connection:readGrants");

const encodeNullExpiresAt = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

const teamsApi = teamFunctions({
  organization: orgDef,
  components: componentsGeneric(),
});
const sessionSyncApi = sessionSyncFunctions({ organization: ORGANIZATION });
const keysApi = keyFunctions({ organization: ORGANIZATION }, teamAuth(orgDef.policy));
const connectorsApi = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  ...teamAuth(orgDef.policy),
  organization: ORGANIZATION,
  installed: [github],
  components: componentsGeneric(),
});
const workflowsApi = workflowFunctions(
  {
    workflowNames: [],
    workflows: [],
    components: componentsGeneric(),
    connectors: { organization: ORGANIZATION, installed: [github] },
    workerModelResources: {},
    otherUses: [],
  },
  teamAuth(orgDef.policy),
);
const workflowViewApi = workflowViewFunctions({ organization: ORGANIZATION, workflows: [], components: componentsGeneric() }, teamAuth(orgDef.policy));
const proposalsApi = proposalFunctions({ organization: ORGANIZATION }, teamAuth(orgDef.policy));
const commentsApi = workflowCommentFunctions(
  {
    organization: ORGANIZATION,
    workflows: workflowReferences,
    maybeAnsweredBy: Option.none(),
    linkOf: ({ workflow }) => `https://jive.sh/${workflow}`,
  },
  teamAuth(orgDef.policy),
);
const computeApi = computeFunctions(
  {
    organization: ORGANIZATION,
    installed: [github, doCompute],
    mount: "computeDigitalOcean",
    system: "digitalocean",
    components: componentsGeneric(),
  },
  teamAuth(orgDef.policy),
);

const fns = {
  teams: {
    bootstrapAdmin: mutationOf("teams:bootstrapAdmin", teamsApi.bootstrapAdmin),
    listTeams: queryOf("teams:listTeams", teamsApi.listTeams),
    myTeams: queryOf("teams:myTeams", teamsApi.myTeams),
    setMemberTeams: mutationOf("teams:setMemberTeams", teamsApi.setMemberTeams),
    removeMember: mutationOf("teams:removeMember", teamsApi.removeMember),
    syncResourceGrants: actionOf("teams:syncResourceGrants", teamsApi.syncResourceGrants),
  },
  keys: {
    initialize: actionOf("keys:initialize", keysApi.initialize),
    createPasskey: actionOf("keys:createPasskey", keysApi.createPasskey),
    listPasskeys: queryOf("keys:listPasskeys", keysApi.listPasskeys),
    signPasskeyAssertion: actionOf("keys:signPasskeyAssertion", keysApi.signPasskeyAssertion),
    signWithSshKey: actionOf("keys:signWithSshKey", keysApi.signWithSshKey),
  },
  connectors: {
    groups: queryOf("connectors:groups", connectorsApi.groups),
    discover: queryOf("connectors:discover", connectorsApi.discover),
    call: actionOf("connectors:call", connectorsApi.call),
    on: actionOf("connectors:on", connectorsApi.on),
  },
  workflows: {
    list: queryOf("workflows:list", workflowsApi.list),
    unbind: mutationOf("workflows:unbind", workflowsApi.unbind),
  },
  workflowView: {
    list: queryOf("workflowView:list", workflowViewApi.list),
    setWorkflowPause: mutationOf("workflowView:setWorkflowPause", workflowViewApi.setWorkflowPause),
  },
  proposals: {
    list: queryOf("proposals:list", proposalsApi.list),
  },
  comments: {
    list: queryOf("workflowComments:list", commentsApi.list),
  },
  compute: {
    allow: actionOf("compute:allow", computeApi.allow),
  },
};

describe("declarative organization IaC (createOrganization, resourceProvider, defineTeam)", () => {
  test("by default an org has only the admin team with full capabilities", () => {
    const minimal = createOrganization({ ...ORGANIZATION_DEFAULTS, name: "minimal-org" });
    expect(minimal.teamNames).toEqual([ADMIN_TEAM]);
    expect(Option.map(minimal.findTeam(ADMIN_TEAM), (team) => team.capabilities)).toEqual(Option.some(["*"]));
    expect(validateOrganizationDefinition(minimal, Option.some("minimal-org"))).toEqual([]);
  });

  test("normalizes resource ids via provider IdFormat, flattens resource groups, and wires typed provider permissions", () => {
    expect(apiRepo.id).toBe("acme/api");
    expect(webRepo.id).toBe("acme/web");
    expect(orgDef.teamNames).toEqual([ADMIN_TEAM, "engineering", "release", "security"]);
    expect(Option.map(orgDef.findTeam("engineering"), (team) => team.resourceGrants)).toEqual(
      Option.some([
        {
          kind: "resource",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "acme/api",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("apiRepo"),
          permissions: ["read"],
        },
        {
          kind: "resource",
          provider: "git-host",
          resourceType: "repository",
          module: "repositories",
          connectorMount: "github",
          instance: "acme/web",
          maybeImmutableId: Option.none(),
          maybeResourceName: Option.some("webRepo"),
          permissions: ["read"],
        },
      ]),
    );
  });

  test("rejects invalid resource ids, uninstalled connector mounts, duplicate teams, and wrong-org validation", () => {
    expect(() => git.resource("repository", { connector: github, id: "not-a-valid-repo-id" })).toThrow(/invalid/i);
    expect(() => defineTeam({ ...TEAM_DEFAULTS, name: "Bad Name!", permissions: [] })).toThrow(/Invalid team name/);
    expect(() => createOrganization({ ...ORGANIZATION_DEFAULTS, name: "acme", teams: [engineering, engineering] })).toThrow(/more than once/);
    expect(() =>
      createOrganization({
        ...ORGANIZATION_DEFAULTS,
        name: "acme",
        connectors: [doCompute],
        teams: [engineering],
      }),
    ).toThrow(/not installed/);
    expect(validateOrganizationDefinition(orgDef, Option.some("other-org"))).toEqual([expect.stringContaining("other-org")]);
  });
});

describe("org Convex team memberships and end-to-end permission enforcement", () => {
  let maybeSavedConnectionKey: Option.Option<string> = Option.none();

  beforeEach(() => {
    maybeSavedConnectionKey = Option.fromUndefinedOr(process.env["CONNECTION_KEY"]);
    process.env["CONNECTION_KEY"] = makeConnectionKey();
  });

  afterEach(() => {
    if (Option.isNone(maybeSavedConnectionKey)) delete process.env["CONNECTION_KEY"];
    else process.env["CONNECTION_KEY"] = maybeSavedConnectionKey.value;
  });

  function fakeGitHubModules() {
    return {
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
                  operations: [],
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
        readGrants: fakeQuery({
          args: { connection: v.string(), holder: v.string() },
          handler: async (ctx, args) =>
            await ctx.db
              .query("grants")
              .withIndex("by_connection_holder", (q) => q.eq("connection", args.connection).eq("holder", args.holder))
              .take(256),
        }),
      }),
      "./component/repositories.ts": async () => ({
        get: fakeAction({
          args: {
            connection: v.string(),
            caller: v.object({ holder: v.string(), organization: v.string() }),
            id: v.string(),
          },
          handler: async (ctx, args) => {
            const grants = await ctx.runQuery(readGrantsRef, {
              connection: args.connection,
              holder: args.caller.holder,
            });
            const ok = grants.some(
              (g) => g.resourceType === "repository" && g.permission === "read" && (g.instance === "*" || g.instance === args.id.toLowerCase()),
            );
            if (!ok) {
              return {
                status: "refused",
                reason: `${args.caller.holder} has no grant of "read" on the repository "${args.id}"`,
              };
            }
            return {
              status: "found",
              resource: { id: args.id.toLowerCase(), holderUsed: args.caller.holder },
            };
          },
        }),
      }),
    };
  }

  function makeTestServer() {
    const schema = defineSchema({
      ...keyTables,
      ...teamTables,
      ...sessionSyncTables,
      ...connectorCliTables,
      ...resourceTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...proposalTables,
      ...commentTables,
    });
    const t = convexTest(schema, {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/schema.ts": async () => ({ default: schema }),
      "./convex/sessionSync.ts": async () => sessionSyncApi,
      "./convex/teams.ts": async () => teamsApi,
      "./convex/keys.ts": async () => keysApi,
      "./convex/connectors.ts": async () => connectorsApi,
      "./convex/workflows.ts": async () => workflowsApi,
      "./convex/workflowView.ts": async () => workflowViewApi,
      "./convex/proposals.ts": async () => proposalsApi,
      "./convex/workflowComments.ts": async () => commentsApi,
      "./convex/compute.ts": async () => computeApi,
    });
    t.registerComponent("github", githubSchema, fakeGitHubModules());
    t.registerComponent("computeDigitalOcean", githubSchema, fakeGitHubModules());
    return t;
  }

  test("bootstraps admin via bootstrapAdmin, assigns users to N teams, enforces last-admin invariant, and enforces team permissions across keys and connectors", async () => {
    const t = makeTestServer();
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

    // Seed initial admin during org bootstrap (no central `role` claim exists).
    expect(await t.mutation(fns.teams.bootstrapAdmin, { account: "acct-owner" })).toEqual({ bootstrapped: true });

    const initialOwnerTeams = await t.query(fns.teams.listTeams, {
      sessionToken: ownerToken,
    });
    expect(initialOwnerTeams.callerTeams).toEqual([ADMIN_TEAM]);
    expect(initialOwnerTeams.canManage).toBe(true);

    const initialAliceTeams = await t.query(fns.teams.myTeams, {
      sessionToken: aliceToken,
    });
    expect(initialAliceTeams.teams).toEqual([]);

    // Alice (no teams yet) cannot read keys or connectors or manage teams.
    await expect(t.query(fns.keys.listPasskeys, { sessionToken: aliceToken })).rejects.toThrow(/KeyAccessRefused/);
    await expect(t.query(fns.connectors.groups, { sessionToken: aliceToken })).rejects.toThrow(/Only a member/);
    expect((await t.query(fns.connectors.discover, { sessionToken: aliceToken })).status).toBe("refused");
    await expect(
      t.mutation(fns.teams.setMemberTeams, {
        account: "acct-alice",
        teams: ["admin"],
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/TeamAccessRefused/);

    // Admin assigns Alice to N teams: ["engineering", "release"].
    const assigned = await t.mutation(fns.teams.setMemberTeams, {
      account: "acct-alice",
      teams: ["release", "engineering"],
      sessionToken: ownerToken,
    });
    expect(assigned).toEqual({
      account: "acct-alice",
      teams: ["engineering", "release"],
    });

    // Admin cannot remove themselves while they are the last admin.
    await expect(
      t.mutation(fns.teams.setMemberTeams, {
        account: "acct-owner",
        teams: ["engineering"],
        sessionToken: ownerToken,
      }),
    ).rejects.toThrow(/LastAdminRefused/);

    // Unknown team name is refused.
    await expect(
      t.mutation(fns.teams.setMemberTeams, {
        account: "acct-bob",
        teams: ["nonexistent"],
        sessionToken: ownerToken,
      }),
    ).rejects.toThrow(/TeamNotFound/);

    // Initialize keys and create two passkeys (www.npmjs.com and github.com) as admin.
    await t.action(fns.keys.initialize, {});
    const npmPasskey = await t.action(fns.keys.createPasskey, {
      rpId: "www.npmjs.com",
      sessionToken: ownerToken,
    });
    const ghPasskey = await t.action(fns.keys.createPasskey, {
      rpId: "github.com",
      sessionToken: ownerToken,
    });

    // Alice (engineering + release):
    // - CAN read keys and connectors (from engineering)
    expect((await t.query(fns.keys.listPasskeys, { sessionToken: aliceToken })).length).toBe(2);
    const groups = await t.query(fns.connectors.groups, {
      sessionToken: aliceToken,
    });
    expect(groups.canConnect).toBe(false);
    const discovered = await t.query(fns.connectors.discover, {
      sessionToken: aliceToken,
    });
    expect(discovered.status).toBe("discovered");
    if (discovered.status === "discovered") expect(discovered.canManage).toBe(false);
    // - CAN sign www.npmjs.com passkey assertions (from release's scoped passkey permission)
    const signed = await t.action(fns.keys.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: npmPasskey.credentialId,
      signedBytes: assertionFor("www.npmjs.com"),
      sessionToken: aliceToken,
    });
    expect(new Uint8Array(signed.signature).length).toBe(64);
    // - CANNOT sign github.com passkey assertions, create passkeys, or sign SSH!
    await expect(
      t.action(fns.keys.signPasskeyAssertion, {
        rpId: "github.com",
        credentialId: ghPasskey.credentialId,
        signedBytes: assertionFor("github.com"),
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/KeyAccessRefused/);
    await expect(
      t.action(fns.keys.signWithSshKey, {
        data: new Uint8Array([9, 8, 7]).buffer,
        sessionToken: aliceToken,
      }),
    ).rejects.toThrow(/KeyAccessRefused/);

    // Seed a GitHub connection and sync IaC team resource grants into it!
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
    const synced = await t.action(fns.teams.syncResourceGrants, {});
    expect(synced.synced).toEqual([{ team: "engineering", mount: "github", connection: connectionId, grants: 2 }]);

    // Alice (in engineering) calls connectors:call on acme/api -> succeeds via holder `team:engineering`!
    const allowedRepo = await t.action(fns.connectors.call, {
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "get",
      args: { id: "acme/api" },
      sessionToken: aliceToken,
    });
    expect(allowedRepo).toEqual({
      status: "found",
      resource: { id: "acme/api", holderUsed: teamHolder("engineering") },
    });

    // Alice calls connectors:on on acme/api -> also succeeds via holder `team:engineering`!
    const onAllowed = await t.action(fns.connectors.on, {
      provider: "git-host",
      resource: "repository",
      action: "get",
      args: { id: "acme/api" },
      sessionToken: aliceToken,
    });
    expect(onAllowed.status).toBe("answered");
    if (onAllowed.status === "answered") {
      expect(onAllowed.result).toEqual({
        status: "found",
        resource: { id: "acme/api", holderUsed: teamHolder("engineering") },
      });
    }

    // Alice calls connectors:call on acme/secret (not in coreRepos) -> refused!
    const refusedRepo = await t.action(fns.connectors.call, {
      connection: `github:${connectionId}`,
      module: "repositories",
      function: "get",
      args: { id: "acme/secret" },
      sessionToken: aliceToken,
    });
    expect(Schema.is(Schema.Struct({ status: Schema.Literal("refused") }))(refusedRepo)).toBe(true);

    // Assign Bob to `security` (which has `teams:manage` and `keys:signSsh`, NOT `admin`):
    await t.mutation(fns.teams.setMemberTeams, {
      account: "acct-bob",
      teams: ["security"],
      sessionToken: ownerToken,
    });
    // Bob CAN sign SSH and manage teams via local org team membership!
    const sshSig = await t.action(fns.keys.signWithSshKey, {
      data: new Uint8Array([1, 2, 3]).buffer,
      sessionToken: bobToken,
    });
    expect(new Uint8Array(sshSig.signature).length).toBeGreaterThan(64);

    // Bob removes Alice from all teams -> Alice immediately loses access!
    await t.mutation(fns.teams.removeMember, {
      account: "acct-alice",
      sessionToken: bobToken,
    });
    await expect(t.query(fns.keys.listPasskeys, { sessionToken: aliceToken })).rejects.toThrow(/KeyAccessRefused/);
  });

  test("enforces team permissions across workflowFunctions, workflowViewFunctions, proposalFunctions, workflowCommentFunctions, and computeFunctions", async () => {
    const t = makeTestServer();
    const ownerToken = await seedSyncedSession(t.run, {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-owner",
      isAdmin: true,
    });
    const aliceToken = await seedSyncedSession(t.run, {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORGANIZATION,
      accountId: "acct-alice",
    });
    await t.run(
      async (ctx) =>
        await ctx.runMutation(componentFunction<"mutation">(componentsGeneric(), { mount: "computeDigitalOcean", module: "connection", name: "seed" }), {
          organization: ORGANIZATION,
          accountId: "do-1",
          accountName: "acme-do",
        }),
    );

    // Before assignment, Alice has no teams and is refused on workflows, views, proposals, comments, and compute grants.
    await expect(t.query(fns.workflows.list, { sessionToken: aliceToken })).rejects.toThrow(/WorkflowAccessRefused/);
    await expect(t.query(fns.workflowView.list, { sessionToken: aliceToken })).rejects.toThrow(/WorkflowAccessRefused/);
    await expect(
      t.query(fns.proposals.list, {
        sessionToken: aliceToken,
        workflow: "review",
      }),
    ).rejects.toThrow(/WorkflowAccessRefused/);
    await expect(
      t.query(fns.comments.list, {
        sessionToken: aliceToken,
        workflow: "review",
        version: { kind: "current" },
      }),
    ).rejects.toThrow(/CommentAccessRefused/);
    expect(
      await t.action(fns.compute.allow, {
        sessionToken: aliceToken,
        holder: { account: "self" },
        grants: [],
      }),
    ).toEqual({
      status: "refused",
      reason: "Only an owner of this organization may grant compute.",
    });

    // Assigning Alice to `engineering` grants workflows:read and workflows:comment, but NOT workflows:manage or compute:grant.
    await t.mutation(fns.teams.setMemberTeams, {
      sessionToken: ownerToken,
      account: "acct-alice",
      teams: ["engineering"],
    });
    expect(await t.query(fns.workflows.list, { sessionToken: aliceToken })).toEqual([]);
    expect(await t.query(fns.workflowView.list, { sessionToken: aliceToken })).toEqual([]);
    expect(
      await t.query(fns.proposals.list, {
        sessionToken: aliceToken,
        workflow: "review",
      }),
    ).toEqual([]);
    expect(
      await t.query(fns.comments.list, {
        sessionToken: aliceToken,
        workflow: "review",
        version: { kind: "current" },
      }),
    ).toEqual([]);
    await expect(
      t.mutation(fns.workflows.unbind, {
        sessionToken: aliceToken,
        workflow: "review",
        resource: "code",
      }),
    ).rejects.toThrow(/WorkflowAccessRefused/);
    await expect(
      t.mutation(fns.workflowView.setWorkflowPause, {
        sessionToken: aliceToken,
        paused: true,
      }),
    ).rejects.toThrow(/WorkflowAccessRefused/);
    expect(
      await t.action(fns.compute.allow, {
        sessionToken: aliceToken,
        holder: { account: "self" },
        grants: [],
      }),
    ).toEqual({
      status: "refused",
      reason: "Only an owner of this organization may grant compute.",
    });

    // Owner (in admin team) can pause workflows and grant compute.
    await t.mutation(fns.workflowView.setWorkflowPause, {
      sessionToken: ownerToken,
      paused: true,
    });
    expect(
      await t.action(fns.compute.allow, {
        sessionToken: ownerToken,
        holder: { account: "self" },
        grants: [],
      }),
    ).toEqual({
      status: "allowed",
      holder: "account:acct-owner",
    });
  });
});
