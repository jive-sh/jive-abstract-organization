import { afterEach, describe, expect, test } from "bun:test";
import { resourceTables, TaskSchema, Workflow, type OrganizationWorkflow } from "@jive-sh/workflow-platform";
import type { ConvexHttpClient } from "convex/browser";
import { actionGeneric, componentsGeneric, defineSchema, getFunctionName, internalMutationGeneric, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Predicate, Result, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import * as disconnectServer from "../app/connectors/disconnect";
import {
  accountSetMatches,
  disconnectDependenciesOf,
  formatDependencyRefusalReason,
  hasBlockingDependencies,
  resolveDisconnectTarget,
} from "../app/connectors/disconnect";
import * as disconnectClient from "../app/connectors/disconnect-client";
import type { InstalledConnector } from "../app/connectors/inventory";
import type { UninstallConnector, UninstallConnectorOutcome } from "../app/connectors/uninstall-connector";
import { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "../app/dependencies/source-repository";
import * as appIndex from "../app/index";
import {
  CONNECTORS_DISCONNECT_CLIENT_DEFAULTS,
  CONNECTORS_EXECUTE_DISCONNECT_ACTION,
  CONNECTORS_PREVIEW_DISCONNECT_QUERY,
  CONNECTOR_DEFAULTS,
  CONNECTOR_SPEC_DEFAULTS,
  DEFAULT_CONNECTORS_MODULE,
  DISCONNECT_EXECUTE_CALL_DEFAULTS,
  DisconnectExecuteArgsSchema,
  DisconnectExecuteResultSchema,
  DisconnectPreviewArgsSchema,
  DisconnectPreviewResultSchema,
  ORGANIZATION_REPOSITORY_LABEL,
  SESSION_SYNC_SECRET_VARIABLE,
  connector,
  connectorCliTables,
  connectorFunctions,
  connectorsExecuteDisconnect,
  connectorsExecuteDisconnectReference,
  connectorsPreviewDisconnect,
  connectorsPreviewDisconnectReference,
  createConnectorsDisconnectClient,
  createTeamPolicy,
  disconnectExecuteArgsFields,
  disconnectExecuteArgsValidator,
  disconnectExecuteResultValidator,
  disconnectPreviewArgsFields,
  disconnectPreviewArgsValidator,
  disconnectPreviewResultValidator,
  encodeDisconnectExecuteArgs,
  encodeDisconnectPreviewArgs,
  executeConnectorDisconnect,
  mintCiSessionToken,
  previewConnectorDisconnect,
  repositoryAccountFunctions,
  repositoryAccountTables,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  teamFunctions,
  teamTables,
  type ConnectorsDisconnectClient,
  type ConnectorsDisconnectRunner,
  type ConnectorsExecuteDisconnectReference,
  type ConnectorsPreviewDisconnectReference,
  type DisconnectExecuteArgs,
  type DisconnectPreviewArgs,
  type OrganizationResource,
} from "../app/index";
import * as rootIndex from "../src/index";
import { GITHUB_OWNER_ID, member, NULL, ORGANIZATION, owner } from "./callers";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const noopStep = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const workflowNamed = (
  name: string,
  resources: Readonly<Record<string, { readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>>,
): OrganizationWorkflow => {
  const base = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (steps) => ({ run: steps.code(noopStep) }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "run" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "run", endState: "done" }, to: { end: "done" } },
    ],
  });
  return {
    ...base,
    graph: {
      ...base.graph,
      resources: Object.fromEntries(
        Object.entries(resources).map(([key, value]) => [key, { provider: value.provider, type: value.type, permissions: [...value.permissions] }]),
      ),
    },
  };
};

const GITHUB = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity, requestedResources: true });
const GITHUB_LEGACY = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "githubLegacy", identity: githubIdentity, requestedResources: true });
const MAPLE = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "observabilityMaple",
  identity: {
    system: "maple",
    name: "Maple",
    reach: "account",
    passkeySites: [],
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "done" }] } },
  },
});
const DATADOG = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "observabilityDatadog",
  identity: {
    system: "datadog",
    name: "Datadog",
    reach: "account",
    passkeySites: [],
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "done" }] } },
  },
});

const git = resourceProvider(gitHost);

const resourceTypeSchema = (name: string, module: string) => ({
  name,
  module,
  label: `${name}s`,
  description: `Every ${name}`,
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  spec: {},
  resource: {},
  changes: {},
  parent: {},
  operations: [],
});

interface RecordedDisconnectCall {
  readonly mount: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

interface HarnessAccount {
  readonly connection: string;
  readonly account: { readonly id: string; readonly name: string };
}

interface HarnessConnectorConfig {
  readonly connector: InstalledConnector;
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
  readonly accounts: ReadonlyArray<HarnessAccount>;
  readonly disconnectAnswer: (connection: string, args: Readonly<Record<string, unknown>>) => unknown;
}

interface HarnessOptions {
  readonly connectors: ReadonlyArray<HarnessConnectorConfig>;
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly additionalAccountMounts: ReadonlyArray<string>;
  readonly maybeUninstallConnector: Option.Option<UninstallConnector>;
  readonly maybeDependencies: Option.Option<{
    readonly uninstallAvailability: (args: Readonly<Record<string, unknown>>) => unknown;
    readonly remove: (args: Readonly<Record<string, unknown>>) => unknown;
  }>;
  readonly failDeleteAlias: boolean;
  readonly module: string;
}

const HARNESS_DEFAULTS: Omit<HarnessOptions, "connectors"> = {
  workflows: [],
  declaredResources: [],
  additionalAccountMounts: [],
  maybeUninstallConnector: Option.none(),
  maybeDependencies: Option.none(),
  failDeleteAlias: false,
  module: "connectors",
};

const accountOf = (connection: string): HarnessAccount => ({
  connection,
  account: { id: `id-${connection}`, name: `name-${connection}` },
});

const defaultConnectors = (): ReadonlyArray<HarnessConnectorConfig> => [
  {
    connector: GITHUB,
    types: [{ provider: "git-host", type: "repository" }],
    accounts: [accountOf("gh-1")],
    disconnectAnswer: () => ({ status: "disconnected" }),
  },
  {
    connector: MAPLE,
    types: [
      { provider: "observability", type: "monitor" },
      { provider: "observability", type: "metric" },
    ],
    accounts: [accountOf("m-1"), accountOf("m-2")],
    disconnectAnswer: () => ({ status: "disconnected" }),
  },
  {
    connector: DATADOG,
    types: [
      { provider: "observability", type: "monitor" },
      { provider: "observability", type: "metric" },
    ],
    accounts: [accountOf("dd-1")],
    disconnectAnswer: () => ({ status: "disconnected" }),
  },
];

const startHarness = async (options: HarnessOptions) => {
  const calls: Array<RecordedDisconnectCall> = [];
  const installed = options.connectors.map(({ connector: one }) => one);
  const maybeRepoAccounts =
    options.additionalAccountMounts.length > 0
      ? Option.some(
          repositoryAccountFunctions({
            organization: ORGANIZATION,
            installed,
            components: componentsGeneric(),
            module: "repositoryAccounts",
            additionalAccountMounts: options.additionalAccountMounts,
          }),
        )
      : Option.none();
  const connectorsApi = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    organization: ORGANIZATION,
    installed,
    components: componentsGeneric(),
    module: options.module,
    workflows: options.workflows,
    declaredResources: options.declaredResources,
    maybeRepositoryAccounts: maybeRepoAccounts,
    maybeUninstallConnector: options.maybeUninstallConnector,
  });

  const schema = defineSchema({
    ...sessionSyncTables,
    ...teamTables,
    ...connectorCliTables,
    ...resourceTables,
    ...repositoryAccountTables,
  });

  const modules: Record<string, () => Promise<object>> = {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    [`./convex/${options.module}.ts`]: async () =>
      options.failDeleteAlias
        ? {
            ...connectorsApi,
            _deleteConnectionAlias: internalMutationGeneric({
              args: { connectionId: v.string() },
              handler: () => {
                throw new Error("Alias cleanup failed.");
              },
            }),
          }
        : connectorsApi,
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () =>
      teamFunctions({
        organization: ORGANIZATION,
        policy: createTeamPolicy(ORGANIZATION, []),
      }),
  };
  if (Option.isSome(maybeRepoAccounts)) {
    const repoAccounts = maybeRepoAccounts.value;
    modules["./convex/repositoryAccounts.ts"] = async () => repoAccounts;
  }
  if (Option.isSome(options.maybeDependencies)) {
    const deps = options.maybeDependencies.value;
    modules["./convex/dependencies.ts"] = async () => ({
      uninstallAvailability: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        calls.push({ mount: "dependencies", name: "uninstallAvailability", args });
        return deps.uninstallAvailability(args);
      }),
      remove: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        calls.push({ mount: "dependencies", name: "remove", args });
        return deps.remove(args);
      }),
    });
  }

  const app = convexTest(schema, modules);
  const liveAccountsByMount = new Map<string, Array<HarnessAccount>>();

  for (const config of options.connectors) {
    const { mount } = config.connector;
    const liveAccounts = [...config.accounts];
    liveAccountsByMount.set(mount, liveAccounts);
    const providerSchemas = Array.from(new Set(config.types.map(({ provider }) => provider))).map((provider) => ({
      provider,
      resourceTypes: config.types.filter((one) => one.provider === provider).map(({ type }) => resourceTypeSchema(type, `${type}s`)),
    }));
    app.registerComponent(mount, defineSchema({}), {
      [`./${mount}/_generated/api.ts`]: async () => ({}),
      [`./${mount}/connection.ts`]: async () => ({
        types: queryGeneric({ args: {}, handler: () => config.types.map(({ provider, type }) => ({ provider, type })) }),
        schema: queryGeneric({ args: {}, handler: () => providerSchemas }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, { organization }) =>
            organization === ORGANIZATION ? liveAccounts.map(({ connection, account }) => ({ connection, account, expiresAt: NULL })) : [],
        }),
        disconnect: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
          calls.push({ mount, name: "disconnect", args });
          const connection = typeof args["connection"] === "string" ? args["connection"] : "";
          const answer = config.disconnectAnswer(connection, args);
          if (Predicate.hasProperty(answer, "status") && answer.status === "disconnected") {
            const index = liveAccounts.findIndex((one) => one.connection === connection);
            if (index >= 0) liveAccounts.splice(index, 1);
          }
          return answer;
        }),
      }),
    });
  }

  const ownerToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: owner.accountId,
    isAdmin: true,
  });
  const memberToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: member.accountId,
    isAdmin: false,
  });

  const client = createConnectorsDisconnectClient(app, { module: options.module });
  return { app, calls, connectorsApi, client, ownerToken, memberToken, liveAccountsByMount };
};

afterEach(() => {
  delete process.env[SOURCE_REPOSITORY_VARIABLE];
  delete process.env[SOURCE_REPOSITORY_ID_VARIABLE];
  delete process.env[SOURCE_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
});

describe("typed connectors disconnect client contract and codecs", () => {
  test("exports identical validators, schemas, references, and helpers from root, disconnect-client, disconnect server, and app/index", () => {
    expect(DEFAULT_CONNECTORS_MODULE).toBe("connectors");
    expect(CONNECTORS_PREVIEW_DISCONNECT_QUERY).toBe("connectors:previewDisconnect");
    expect(CONNECTORS_EXECUTE_DISCONNECT_ACTION).toBe("connectors:executeDisconnect");
    expect(getFunctionName(connectorsPreviewDisconnect)).toBe(CONNECTORS_PREVIEW_DISCONNECT_QUERY);
    expect(getFunctionName(connectorsPreviewDisconnectReference("custom"))).toBe("custom:previewDisconnect");
    expect(getFunctionName(connectorsExecuteDisconnect)).toBe(CONNECTORS_EXECUTE_DISCONNECT_ACTION);
    expect(getFunctionName(connectorsExecuteDisconnectReference("custom"))).toBe("custom:executeDisconnect");
    expect(CONNECTORS_DISCONNECT_CLIENT_DEFAULTS).toEqual({ module: "connectors" });
    expect(DISCONNECT_EXECUTE_CALL_DEFAULTS).toEqual({ maybeForgetUnreadable: Option.none() });

    expect(rootIndex.connectorsPreviewDisconnect).toBe(disconnectClient.connectorsPreviewDisconnect);
    expect(rootIndex.connectorsExecuteDisconnect).toBe(disconnectClient.connectorsExecuteDisconnect);
    expect(appIndex.connectorsPreviewDisconnect).toBe(disconnectClient.connectorsPreviewDisconnect);
    expect(appIndex.connectorsExecuteDisconnect).toBe(disconnectClient.connectorsExecuteDisconnect);
    expect(disconnectPreviewArgsValidator).toBe(disconnectServer.disconnectPreviewArgsValidator);
    expect(disconnectPreviewResultValidator).toBe(disconnectServer.disconnectPreviewResultValidator);
    expect(disconnectExecuteArgsValidator).toBe(disconnectServer.disconnectExecuteArgsValidator);
    expect(disconnectExecuteResultValidator).toBe(disconnectServer.disconnectExecuteResultValidator);
    expect(Object.keys(disconnectPreviewArgsFields).sort()).toEqual(Object.keys(DisconnectPreviewArgsSchema.fields).sort());
    expect(Object.keys(disconnectExecuteArgsFields).sort()).toEqual(Object.keys(DisconnectExecuteArgsSchema.fields).sort());
  });

  test("encodes preview and execute args omitting absent optional keys and decodes all result variants", async () => {
    const acceptConvexHttpClient = (httpClient: ConvexHttpClient): ConnectorsDisconnectClient => createConnectorsDisconnectClient(httpClient);
    expect(typeof acceptConvexHttpClient).toBe("function");

    const previewWire = encodeDisconnectPreviewArgs({
      target: { kind: "connector", connector: "maple" },
      sessionToken: "jive_org_tok",
    });
    expect(previewWire).toEqual({
      target: { kind: "connector", connector: "maple" },
      sessionToken: "jive_org_tok",
    });
    expect(Schema.decodeUnknownSync(DisconnectPreviewArgsSchema)(previewWire)).toEqual(previewWire);

    const minimalExecuteWire = encodeDisconnectExecuteArgs({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      sessionToken: "jive_org_tok",
    });
    expect(Object.keys(minimalExecuteWire).sort()).toEqual(["expectedConnectionIds", "expectedMount", "expectedPackageName", "sessionToken", "target"]);
    expect(Schema.decodeUnknownSync(DisconnectExecuteArgsSchema)(minimalExecuteWire)).toEqual({
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      forgetUnreadable: Option.none(),
      sessionToken: "jive_org_tok",
    });

    const fullExecuteWire = encodeDisconnectExecuteArgs({
      target: { kind: "connection", connection: "observabilityMaple:m-1" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      maybeForgetUnreadable: Option.some(true),
      sessionToken: "jive_org_tok",
    });
    expect(Option.fromUndefinedOr(fullExecuteWire.forgetUnreadable)).toEqual(Option.some(true));

    const sampleAccount = {
      connectionId: "observabilityMaple:m-1",
      ref: "maple.prod",
      connector: "maple",
      id: "prod",
      mount: "observabilityMaple",
      account: { id: "id-m-1", name: "name-m-1" },
      usedBy: [],
    };
    const sampleTarget = { kind: "connector" as const, connector: "maple" };

    expect(
      Schema.decodeUnknownSync(DisconnectExecuteResultSchema)({
        status: "installation_changed",
        organization: ORGANIZATION,
        target: sampleTarget,
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        currentMount: "observabilityMapleV2",
        currentPackageName: "jive-connector-maple",
        reason: "Changed",
      }),
    ).toMatchObject({ status: "installation_changed", currentMount: "observabilityMapleV2" });

    expect(
      Schema.decodeUnknownSync(DisconnectExecuteResultSchema)({
        status: "partial_failure",
        organization: ORGANIZATION,
        target: sampleTarget,
        connector: "maple",
        mount: "observabilityMaple",
        disconnected: [sampleAccount],
        remainingConnectionIds: ["observabilityMaple:m-2"],
        failedStep: "disconnect_account",
        failedConnectionId: "observabilityMaple:m-2",
        reason: "Revoked",
      }),
    ).toMatchObject({
      status: "partial_failure",
      failedStep: "disconnect_account",
      failedConnectionId: Option.some("observabilityMaple:m-2"),
    });

    expect(
      Schema.decodeUnknownSync(DisconnectExecuteResultSchema)({
        status: "partial_failure",
        organization: ORGANIZATION,
        target: sampleTarget,
        connector: "maple",
        mount: "observabilityMaple",
        disconnected: [sampleAccount],
        remainingConnectionIds: [],
        failedStep: "uninstall",
        reason: "Git host unavailable",
      }),
    ).toMatchObject({
      status: "partial_failure",
      failedStep: "uninstall",
      failedConnectionId: Option.none(),
    });

    expect(() => Schema.decodeUnknownSync(DisconnectPreviewResultSchema)({ status: "unknown" })).toThrow();
    expect(() => Schema.decodeUnknownSync(DisconnectExecuteResultSchema)({ status: "unknown" })).toThrow();

    const received: Array<{ readonly kind: string; readonly name: string; readonly args: DisconnectPreviewArgs | DisconnectExecuteArgs }> = [];
    const proxy: ConnectorsDisconnectRunner = {
      query: async (reference: ConnectorsPreviewDisconnectReference, args: DisconnectPreviewArgs) => {
        received.push({ kind: "query", name: getFunctionName(reference), args });
        return { status: "refused", reason: "nope" };
      },
      action: async (reference: ConnectorsExecuteDisconnectReference, args: DisconnectExecuteArgs) => {
        received.push({ kind: "action", name: getFunctionName(reference), args });
        return { status: "refused", reason: "nope" };
      },
    };
    expect(await previewConnectorDisconnect(proxy, { target: sampleTarget, sessionToken: "tok" })).toEqual({ status: "refused", reason: "nope" });
    expect(
      await executeConnectorDisconnect(proxy, {
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: sampleTarget,
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: [],
        sessionToken: "tok",
      }),
    ).toEqual({ status: "refused", reason: "nope" });
    expect(received.map(({ kind, name }) => `${kind}:${name}`)).toEqual(["query:connectors:previewDisconnect", "action:connectors:executeDisconnect"]);
  });
});

describe("pure disconnect helpers", () => {
  test("accountSetMatches checks unordered exact set equality and rejects duplicates", () => {
    expect(accountSetMatches([], [])).toBe(true);
    expect(accountSetMatches(["a", "b"], ["b", "a"])).toBe(true);
    expect(accountSetMatches(["a", "a"], ["a"])).toBe(false);
    expect(accountSetMatches(["a", "a"], ["a", "b"])).toBe(false);
    expect(accountSetMatches(["a"], ["a", "b"])).toBe(false);
    expect(accountSetMatches(["a", "b"], ["a"])).toBe(false);
  });

  test("resolveDisconnectTarget refuses ambiguous connector mounts and supports system, package, and mount names", () => {
    const emptyCatalog = { connectors: [], active: [], defaults: {} };
    const ambiguous = resolveDisconnectTarget({
      target: { kind: "connector", connector: "github" },
      installed: [GITHUB, GITHUB_LEGACY],
      catalog: emptyCatalog,
    });
    expect(Result.isFailure(ambiguous)).toBe(true);
    if (Result.isFailure(ambiguous)) expect(ambiguous.failure).toContain("matches multiple installed mounts");

    const byMount = resolveDisconnectTarget({
      target: { kind: "connector", connector: "githubLegacy" },
      installed: [GITHUB, GITHUB_LEGACY],
      catalog: emptyCatalog,
    });
    expect(Result.isSuccess(byMount)).toBe(true);
    if (Result.isSuccess(byMount)) {
      expect(byMount.success.connector.mount).toBe("githubLegacy");
      expect(byMount.success.packageName).toBe("jive-connector-github");
    }

    const byPackage = resolveDisconnectTarget({
      target: { kind: "connector", connector: "jive-connector-maple" },
      installed: [MAPLE],
      catalog: emptyCatalog,
    });
    expect(Result.isSuccess(byPackage)).toBe(true);
    if (Result.isSuccess(byPackage)) expect(byPackage.success.connector.mount).toBe("observabilityMaple");
  });

  test("hasBlockingDependencies and formatDependencyRefusalReason summarize workflows, repositories, and declared resources", () => {
    const empty = { workflows: [], repositories: [], declaredResources: [] };
    expect(hasBlockingDependencies(empty)).toBe(false);
    const deps = {
      workflows: [{ workflow: "skillRefinement", reasons: ["workflow_resource_binding" as const], connectionIds: ["observabilityMaple:m-1"] }],
      repositories: [
        {
          repository: "jive-sh/org",
          label: ORGANIZATION_REPOSITORY_LABEL,
          url: "https://github.com/jive-sh/org",
          reasons: ["organization_repository" as const],
          connectionIds: ["github:gh-1"],
        },
      ],
      declaredResources: [{ provider: "git-host", resourceType: "organization", id: "jive-sh" }],
    };
    expect(hasBlockingDependencies(deps)).toBe(true);
    const reason = formatDependencyRefusalReason(deps, "connector maple");
    expect(reason).toContain("skillRefinement");
    expect(reason).toContain(ORGANIZATION_REPOSITORY_LABEL);
    expect(reason).toContain('git-host.organization "jive-sh"');
  });

  test("disconnectDependenciesOf reports empty when nothing depends on the target", () => {
    const deps = disconnectDependenciesOf({
      targetMount: "observabilityMaple",
      affectedConnectionIds: new Set(["observabilityMaple:m-1"]),
      willUninstall: false,
      installed: [MAPLE],
      catalog: { connectors: [], active: [], defaults: {} },
      state: { aliases: [], defaults: [], bindings: [], workflowResourceBindings: [] },
      workflows: [],
      declaredResources: [],
      knownRepositories: [],
      repositoryAccountPins: [],
      hasRepositoryAccounts: false,
      maybeSourceRepository: Option.none(),
    });
    expect(hasBlockingDependencies(deps)).toBe(false);
  });
});

describe("authorization and internal state boundaries", () => {
  test("_disconnectState is internal-only and non-owners are refused on preview, execute, and legacy disconnect", async () => {
    process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
    process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-ci-secret";
    const { app, calls, connectorsApi, client, memberToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
    });
    expect(connectorsApi._disconnectState).toHaveProperty("isInternal", true);
    expect(connectorsApi._disconnectState).not.toHaveProperty("isPublic", true);

    const now = Date.now();
    const minted = await mintCiSessionToken({
      organization: ORGANIZATION,
      kind: "job",
      job: {
        repository: { id: "42", owner: "jive-sh", name: "jive" },
        repositoryOwnerId: GITHUB_OWNER_ID,
        environment: "Production",
        workflowRef: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
        jobWorkflowRef: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
        ref: "refs/heads/main",
        eventName: "push",
      },
      oidcIatSeconds: Math.floor(now / 1000) - 10,
      oidcExpSeconds: Math.floor(now / 1000) + 300,
      now,
      maybeSecret: Option.some("test-ci-secret"),
    });
    expect(minted.status).toBe("authenticated");
    if (minted.status !== "authenticated") throw new Error("Expected authenticated CI session token");

    for (const token of [memberToken, "jive_org_invalid", minted.sessionToken]) {
      const preview = await client.preview({ target: { kind: "account", connector: "maple", id: "m-1" }, sessionToken: token });
      expect(preview.status).toBe("refused");

      const exec = await client.execute({
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: { kind: "account", connector: "maple", id: "m-1" },
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: ["observabilityMaple:m-1"],
        sessionToken: token,
      });
      expect(exec.status).toBe("refused");

      const legacy = await app.action(makeFunctionReference<"action">("connectors:disconnect"), {
        connection: "observabilityMaple:m-1",
        sessionToken: token,
      });
      expect(legacy).toMatchObject({ status: "refused", reason: expect.any(String) });
    }
    expect(calls).toEqual([]);
  });
});

describe("single-account disconnect and bare-connector teardown", () => {
  test("previews and executes single-account disconnect, clearing aliases and defaults without uninstalling", async () => {
    const uninstalled: Array<unknown> = [];
    const { app, calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      maybeUninstallConnector: Option.some((_ctx, args) => {
        uninstalled.push(args);
        return Promise.resolve({ status: "committed", package: args.package, commit: "abc", repository: "jive-sh/org" });
      }),
    });

    await app.run(async ({ db }) => {
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "maple",
        mount: "observabilityMaple",
        alias: "prod",
        connectionId: "observabilityMaple:m-1",
        createdAt: 0,
      });
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "maple",
        mount: "observabilityMaple",
        alias: "staging",
        connectionId: "observabilityMaple:m-2",
        createdAt: 0,
      });
      await db.insert("connectorProviderDefaults", {
        organization: ORGANIZATION,
        provider: "observability",
        connectionId: "observabilityMaple:m-1",
        updatedAt: 0,
      });
    });

    const preview = await client.preview({
      target: { kind: "account", connector: "maple", id: "prod" },
      sessionToken: ownerToken,
    });
    expect(preview).toEqual({
      status: "preview",
      organization: ORGANIZATION,
      target: { kind: "account", connector: "maple", id: "prod" },
      connector: "maple",
      mount: "observabilityMaple",
      packageName: "jive-connector-maple",
      willUninstall: false,
      accounts: [
        {
          connectionId: "observabilityMaple:m-1",
          ref: "maple.prod",
          connector: "maple",
          id: "prod",
          mount: "observabilityMaple",
          account: { id: "id-m-1", name: "name-m-1" },
          usedBy: [],
        },
      ],
      confirmedConnectionIds: ["observabilityMaple:m-1"],
      dependencies: { workflows: [], repositories: [], declaredResources: [] },
      blocked: false,
    });

    const result = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "account", connector: "maple", id: "prod" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      sessionToken: ownerToken,
    });
    expect(result).toEqual({
      status: "disconnected",
      organization: ORGANIZATION,
      target: { kind: "account", connector: "maple", id: "prod" },
      connector: "maple",
      mount: "observabilityMaple",
      disconnected: [
        {
          connectionId: "observabilityMaple:m-1",
          ref: "maple.prod",
          connector: "maple",
          id: "prod",
          mount: "observabilityMaple",
          account: { id: "id-m-1", name: "name-m-1" },
          usedBy: [],
        },
      ],
      connectionIds: ["observabilityMaple:m-1"],
      uninstall: { status: "not_requested" },
    });
    expect(calls).toEqual([{ mount: "observabilityMaple", name: "disconnect", args: { organization: ORGANIZATION, connection: "m-1" } }]);
    expect(uninstalled).toEqual([]);

    const remainingAliases = await app.run(({ db }) => db.query("connectorConnectionAliases").withIndex("by_creation_time").take(50));
    expect(remainingAliases.map(({ alias }) => alias)).toEqual(["staging"]);
    const remainingDefaults = await app.run(({ db }) => db.query("connectorProviderDefaults").withIndex("by_creation_time").take(50));
    expect(remainingDefaults).toEqual([]);
  });

  test("honors forgetUnreadable only for connection targets and refuses it for account and connector targets", async () => {
    const { calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
    });

    const refusedAccount = await client.execute({
      target: { kind: "account", connector: "maple", id: "m-1" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      maybeForgetUnreadable: Option.some(true),
      sessionToken: ownerToken,
    });
    expect(refusedAccount.status).toBe("refused");

    const refusedConnector = await client.execute({
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      maybeForgetUnreadable: Option.some(true),
      sessionToken: ownerToken,
    });
    expect(refusedConnector.status).toBe("refused");
    expect(calls).toEqual([]);

    const disconnected = await client.execute({
      target: { kind: "connection", connection: "observabilityMaple:m-1" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      maybeForgetUnreadable: Option.some(true),
      sessionToken: ownerToken,
    });
    expect(disconnected.status).toBe("disconnected");
    expect(calls).toEqual([
      { mount: "observabilityMaple", name: "disconnect", args: { organization: ORGANIZATION, connection: "m-1", forgetUnreadable: true } },
    ]);
  });

  test("bare-connector disconnect accepts unordered confirmed connectionIds, disconnects all accounts, and invokes uninstall", async () => {
    const uninstalled: Array<unknown> = [];
    const { calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      maybeUninstallConnector: Option.some((_ctx, args) => {
        uninstalled.push(args);
        return Promise.resolve({
          status: "uninstalling",
          package: args.package,
          commit: "deadbeef",
          repository: "jive-sh/org",
          alreadyPending: false,
        });
      }),
    });

    const preview = await client.preview({
      target: { kind: "connector", connector: "jive-connector-maple" },
      sessionToken: ownerToken,
    });
    expect(preview.status).toBe("preview");
    if (preview.status !== "preview") throw new Error("Expected preview");
    expect(preview.willUninstall).toBe(true);
    expect(preview.confirmedConnectionIds).toEqual(["observabilityMaple:m-1", "observabilityMaple:m-2"]);

    // Reverse order of confirmedConnectionIds must be accepted (exact unordered set equality).
    const executed = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: preview.mount,
      expectedPackageName: preview.packageName,
      expectedConnectionIds: ["observabilityMaple:m-2", "observabilityMaple:m-1"],
      sessionToken: ownerToken,
    });
    expect(executed).toEqual({
      status: "disconnected",
      organization: ORGANIZATION,
      target: { kind: "connector", connector: "maple" },
      connector: "maple",
      mount: "observabilityMaple",
      disconnected: [
        {
          connectionId: "observabilityMaple:m-1",
          ref: "maple.m-1",
          connector: "maple",
          id: "m-1",
          mount: "observabilityMaple",
          account: { id: "id-m-1", name: "name-m-1" },
          usedBy: [],
        },
        {
          connectionId: "observabilityMaple:m-2",
          ref: "maple.m-2",
          connector: "maple",
          id: "m-2",
          mount: "observabilityMaple",
          account: { id: "id-m-2", name: "name-m-2" },
          usedBy: [],
        },
      ],
      connectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      uninstall: {
        status: "uninstalling",
        package: "jive-connector-maple",
        commit: "deadbeef",
        repository: "jive-sh/org",
        alreadyPending: false,
      },
    });
    expect(calls).toEqual([
      { mount: "observabilityMaple", name: "disconnect", args: { organization: ORGANIZATION, connection: "m-1" } },
      { mount: "observabilityMaple", name: "disconnect", args: { organization: ORGANIZATION, connection: "m-2" } },
    ]);
    expect(uninstalled).toEqual([{ package: "jive-connector-maple", mount: "observabilityMaple", connector: "maple" }]);
  });

  test("bare-connector disconnect with 0 accounts calls dependencies:uninstallAvailability and dependencies:remove directly", async () => {
    const zeroMaple = defaultConnectors().map((one) => (one.connector.mount === "observabilityMaple" ? { ...one, accounts: [] } : one));
    const { calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: zeroMaple,
      maybeDependencies: Option.some({
        uninstallAvailability: () => ({ available: true }),
        remove: ({ package: pkg }) => ({
          status: "committed",
          package: pkg,
          commit: "1234567",
          repository: "jive-sh/org",
        }),
      }),
    });

    const preview = await client.preview({ target: { kind: "connector", connector: "maple" }, sessionToken: ownerToken });
    expect(preview).toMatchObject({
      status: "preview",
      willUninstall: true,
      accounts: [],
      confirmedConnectionIds: [],
      blocked: false,
    });

    const executed = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: [],
      sessionToken: ownerToken,
    });
    expect(executed).toEqual({
      status: "disconnected",
      organization: ORGANIZATION,
      target: { kind: "connector", connector: "maple" },
      connector: "maple",
      mount: "observabilityMaple",
      disconnected: [],
      connectionIds: [],
      uninstall: {
        status: "committed",
        package: "jive-connector-maple",
        commit: "1234567",
        repository: "jive-sh/org",
      },
    });
    expect(calls).toEqual([
      { mount: "dependencies", name: "uninstallAvailability", args: { package: "jive-connector-maple", sessionToken: ownerToken } },
      { mount: "dependencies", name: "remove", args: { package: "jive-connector-maple", sessionToken: ownerToken } },
    ]);
  });

  test("pre-flights uninstallAvailability before disconnecting any account on bare-connector teardown", async () => {
    const { calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      maybeDependencies: Option.some({
        uninstallAvailability: () => ({ available: false, reason: "Needs a git-host writer." }),
        remove: () => ({ status: "committed", package: "jive-connector-maple", commit: "abc", repository: "jive-sh/org" }),
      }),
    });

    const executed = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      sessionToken: ownerToken,
    });
    expect(executed).toEqual({ status: "refused", reason: "Needs a git-host writer." });
    expect(calls).toEqual([{ mount: "dependencies", name: "uninstallAvailability", args: { package: "jive-connector-maple", sessionToken: ownerToken } }]);
  });
});

describe("account_set_changed and installation_changed guards", () => {
  test("returns account_set_changed with zero mutations when accounts change between preview and execute, and refuses duplicates", async () => {
    const { calls, client, ownerToken, liveAccountsByMount } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
    });

    const duplicate = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-1"],
      sessionToken: ownerToken,
    });
    expect(duplicate.status).toBe("refused");

    const mapleAccounts = Option.getOrThrow(Option.fromUndefinedOr(liveAccountsByMount.get("observabilityMaple")));
    mapleAccounts.push(accountOf("m-3"));

    const changed = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      sessionToken: ownerToken,
    });
    expect(changed).toMatchObject({
      status: "account_set_changed",
      organization: ORGANIZATION,
      connector: "maple",
      mount: "observabilityMaple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      currentConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2", "observabilityMaple:m-3"],
    });
    expect(calls).toEqual([]);
  });

  test("returns installation_changed with zero mutations when mount or package mismatches (including 0-account bare teardown)", async () => {
    const zeroMaple = defaultConnectors().map((one) => (one.connector.mount === "observabilityMaple" ? { ...one, accounts: [] } : one));
    const uninstalled: Array<unknown> = [];
    const { calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: zeroMaple,
      maybeUninstallConnector: Option.some((_ctx, args) => {
        uninstalled.push(args);
        return Promise.resolve({ status: "committed", package: args.package, commit: "abc", repository: "jive-sh/org" });
      }),
    });

    const wrongMount = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "legacyMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: [],
      sessionToken: ownerToken,
    });
    expect(wrongMount).toEqual({
      status: "installation_changed",
      organization: ORGANIZATION,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "legacyMaple",
      expectedPackageName: "jive-connector-maple",
      currentMount: "observabilityMaple",
      currentPackageName: "jive-connector-maple",
      reason:
        "Connector installation changed from legacyMaple (jive-connector-maple) to observabilityMaple (jive-connector-maple); run preview again to confirm.",
    });

    const wrongPackage = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-other",
      expectedConnectionIds: [],
      sessionToken: ownerToken,
    });
    expect(wrongPackage).toMatchObject({
      status: "installation_changed",
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-other",
      currentMount: "observabilityMaple",
      currentPackageName: "jive-connector-maple",
    });
    expect(calls).toEqual([]);
    expect(uninstalled).toEqual([]);
  });
});

describe("pre-mutation dependency checks and legacy disconnect hardening", () => {
  test("blocks on resourceBindings, CLI workflow/repository bindings including unresolved immutable scopeId, and repository account pins", async () => {
    const { app, calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      additionalAccountMounts: ["observabilityMaple"],
    });

    await app.run(async ({ db }) => {
      await db.insert("resourceBindings", {
        workflow: "skillRefinement",
        resource: "metrics",
        provider: "observability",
        type: "metric",
        connection: "observabilityMaple:m-1",
        instance: "prod-metrics",
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "workflow",
        scopeId: "triage",
        provider: "observability",
        connectionId: "observabilityMaple:m-1",
        updatedAt: 0,
      });
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "987654321",
        provider: "observability",
        connectionId: "observabilityMaple:m-1",
        updatedAt: 0,
      });
      await db.insert("automationRepositories", { id: "555", name: "jive-sh/app" });
      await db.insert("repositoryConnectorAccounts", {
        mount: "observabilityMaple",
        repositoryId: "555",
        connection: "m-1",
      });
    });

    const preview = await client.preview({
      target: { kind: "account", connector: "maple", id: "m-1" },
      sessionToken: ownerToken,
    });
    expect(preview).toMatchObject({
      status: "preview",
      blocked: true,
      dependencies: {
        workflows: [
          { workflow: "skillRefinement", reasons: ["workflow_resource_binding"], connectionIds: ["observabilityMaple:m-1"] },
          { workflow: "triage", reasons: ["cli_binding"], connectionIds: ["observabilityMaple:m-1"] },
        ],
        repositories: [
          { repository: "987654321", label: "987654321", url: Option.none(), reasons: ["cli_binding"], connectionIds: ["observabilityMaple:m-1"] },
          {
            repository: "jive-sh/app",
            label: "jive-sh/app",
            url: Option.some("https://github.com/jive-sh/app"),
            reasons: ["repository_account_pin"],
            connectionIds: ["observabilityMaple:m-1"],
          },
        ],
        declaredResources: [],
      },
    });

    const executed = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "account", connector: "maple", id: "m-1" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1"],
      sessionToken: ownerToken,
    });
    expect(executed.status).toBe("blocked_by_dependencies");

    // Legacy connectors:disconnect enforces the exact same single-account dependency guard.
    const legacy = await app.action(makeFunctionReference<"action">("connectors:disconnect"), {
      connection: "observabilityMaple:m-1",
      sessionToken: ownerToken,
    });
    expect(legacy).toMatchObject({ status: "refused", reason: expect.stringContaining("skillRefinement") });
    expect(calls).toEqual([]);

    // Account m-2 has no dependencies and can still be disconnected via legacy disconnect.
    const legacyFree = await app.action(makeFunctionReference<"action">("connectors:disconnect"), {
      connection: "observabilityMaple:m-2",
      sessionToken: ownerToken,
    });
    expect(legacyFree).toEqual({ status: "disconnected", connectionId: "observabilityMaple:m-2", ref: "maple.m-2" });
  });

  test("blocks disconnecting the Organization repository serving connection and sole git-host connector", async () => {
    process.env[SOURCE_REPOSITORY_VARIABLE] = "jive-sh/org";
    process.env[SOURCE_REPOSITORY_ID_VARIABLE] = "777";
    process.env[SOURCE_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;

    const { calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
    });

    const preview = await client.preview({
      target: { kind: "account", connector: "github", id: "gh-1" },
      sessionToken: ownerToken,
    });
    expect(preview).toMatchObject({
      status: "preview",
      blocked: true,
      dependencies: {
        repositories: [
          {
            repository: "jive-sh/org",
            label: ORGANIZATION_REPOSITORY_LABEL,
            url: Option.some("https://github.com/jive-sh/org"),
            reasons: ["organization_repository"],
            connectionIds: ["github:gh-1"],
          },
        ],
      },
    });

    const executed = await client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "account", connector: "github", id: "gh-1" },
      expectedMount: "github",
      expectedPackageName: "jive-connector-github",
      expectedConnectionIds: ["github:gh-1"],
      sessionToken: ownerToken,
    });
    expect(executed.status).toBe("blocked_by_dependencies");
    expect(calls).toEqual([]);
  });

  test("bare-connector teardown blocks on dangling mount bindings/pins, sole-provider workflow requirements, and declaredResources", async () => {
    const soloWorkflow = workflowNamed("soloMetrics", {
      metrics: { provider: "observability", type: "metric", permissions: ["write"] },
    });
    const declaredRepo = git.resource("repository", { connector: GITHUB, id: "jive-sh/api" });
    const connectorsOnlyMapleAndGithub = defaultConnectors()
      .filter(({ connector: one }) => one.mount !== "observabilityDatadog")
      .map((one) => (one.connector.mount === "observabilityMaple" ? { ...one, accounts: [] } : one));

    const { app, calls, client, ownerToken } = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: connectorsOnlyMapleAndGithub,
      workflows: [soloWorkflow],
      declaredResources: [declaredRepo],
    });

    await app.run(async ({ db }) => {
      await db.insert("connectorRepositoryBindings", {
        organization: ORGANIZATION,
        scopeKind: "repository",
        scopeId: "jive-sh/dangling",
        provider: "observability",
        connectionId: "observabilityMaple:m-deleted",
        updatedAt: 0,
      });
      await db.insert("repositoryConnectorAccounts", {
        mount: "observabilityMaple",
        repositoryId: "888",
        connection: "m-deleted",
      });
    });

    const maplePreview = await client.preview({
      target: { kind: "connector", connector: "maple" },
      sessionToken: ownerToken,
    });
    expect(maplePreview).toMatchObject({
      status: "preview",
      blocked: true,
      confirmedConnectionIds: [],
      dependencies: {
        workflows: [{ workflow: "soloMetrics", reasons: ["required_by_workflow"], connectionIds: [] }],
        repositories: [
          { repository: "888", label: "888", reasons: ["repository_account_pin"], connectionIds: ["observabilityMaple:m-deleted"] },
          {
            repository: "jive-sh/dangling",
            label: "jive-sh/dangling",
            url: Option.some("https://github.com/jive-sh/dangling"),
            reasons: ["cli_binding"],
            connectionIds: ["observabilityMaple:m-deleted"],
          },
        ],
        declaredResources: [],
      },
    });

    const githubPreview = await client.preview({
      target: { kind: "connector", connector: "github" },
      sessionToken: ownerToken,
    });
    expect(githubPreview).toMatchObject({
      status: "preview",
      blocked: true,
      dependencies: {
        declaredResources: [{ provider: "git-host", resourceType: "repository", id: "jive-sh/api" }],
      },
    });
    if (githubPreview.status === "preview") {
      expect(githubPreview.dependencies.repositories.some((r) => r.repository === "jive-sh/api" && r.reasons.includes("declared_resource"))).toBe(true);
    }

    // When a second observability connector (datadog) IS installed, sole-provider requirement does NOT block maple.
    const dualProvider = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors().map((one) => (one.connector.mount === "observabilityMaple" ? { ...one, accounts: [] } : one)),
      workflows: [soloWorkflow],
    });
    const dualPreview = await dualProvider.client.preview({
      target: { kind: "connector", connector: "maple" },
      sessionToken: dualProvider.ownerToken,
    });
    expect(dualPreview).toMatchObject({
      status: "preview",
      blocked: false,
      dependencies: { workflows: [], repositories: [], declaredResources: [] },
    });
    expect(calls).toEqual([]);
  });
});

describe("partial_failure recovery semantics", () => {
  test("returns refused on 1st account failure and partial_failure on 2nd account failure without calling uninstall", async () => {
    const uninstalled: Array<unknown> = [];
    const firstFails = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors().map((one) =>
        one.connector.mount === "observabilityMaple"
          ? {
              ...one,
              disconnectAnswer: () => ({ status: "refused", reason: "Upstream API down." }),
            }
          : one,
      ),
      maybeUninstallConnector: Option.some((_ctx, args) => {
        uninstalled.push(args);
        return Promise.resolve({ status: "committed", package: args.package, commit: "abc", repository: "jive-sh/org" });
      }),
    });

    const firstFailureOutcome = await firstFails.client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      sessionToken: firstFails.ownerToken,
    });
    expect(firstFailureOutcome).toEqual({ status: "refused", reason: "Upstream API down." });
    expect(uninstalled).toEqual([]);

    const secondFails = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors().map((one) =>
        one.connector.mount === "observabilityMaple"
          ? {
              ...one,
              disconnectAnswer: (connection) =>
                connection === "m-2" ? { status: "refused", reason: "Token revocation failed for m-2." } : { status: "disconnected" },
            }
          : one,
      ),
      maybeUninstallConnector: Option.some((_ctx, args) => {
        uninstalled.push(args);
        return Promise.resolve({ status: "committed", package: args.package, commit: "abc", repository: "jive-sh/org" });
      }),
    });

    await secondFails.app.run(async ({ db }) => {
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "maple",
        mount: "observabilityMaple",
        alias: "first",
        connectionId: "observabilityMaple:m-1",
        createdAt: 0,
      });
      await db.insert("connectorConnectionAliases", {
        organization: ORGANIZATION,
        connector: "maple",
        mount: "observabilityMaple",
        alias: "second",
        connectionId: "observabilityMaple:m-2",
        createdAt: 0,
      });
    });

    const secondFailureOutcome = await secondFails.client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      sessionToken: secondFails.ownerToken,
    });
    expect(secondFailureOutcome).toEqual({
      status: "partial_failure",
      organization: ORGANIZATION,
      target: { kind: "connector", connector: "maple" },
      connector: "maple",
      mount: "observabilityMaple",
      disconnected: [
        {
          connectionId: "observabilityMaple:m-1",
          ref: "maple.first",
          connector: "maple",
          id: "first",
          mount: "observabilityMaple",
          account: { id: "id-m-1", name: "name-m-1" },
          usedBy: [],
        },
      ],
      remainingConnectionIds: ["observabilityMaple:m-2"],
      failedStep: "disconnect_account",
      failedConnectionId: Option.some("observabilityMaple:m-2"),
      reason: "Token revocation failed for m-2.",
    });
    expect(uninstalled).toEqual([]);
    const aliasesLeft = await secondFails.app.run(({ db }) => db.query("connectorConnectionAliases").withIndex("by_creation_time").take(50));
    expect(aliasesLeft.map(({ alias }) => alias)).toEqual(["second"]);
  });

  test("returns partial_failure when uninstall fails after accounts disconnect, and refused on 0-account teardown", async () => {
    const failingUninstall: UninstallConnectorOutcome = { status: "needsGitHost", reason: "No git-host write token." };
    const withAccounts = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      maybeUninstallConnector: Option.some(() => Promise.resolve(failingUninstall)),
    });

    const partialOutcome = await withAccounts.client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
      sessionToken: withAccounts.ownerToken,
    });
    expect(partialOutcome).toEqual({
      status: "partial_failure",
      organization: ORGANIZATION,
      target: { kind: "connector", connector: "maple" },
      connector: "maple",
      mount: "observabilityMaple",
      disconnected: [
        {
          connectionId: "observabilityMaple:m-1",
          ref: "maple.m-1",
          connector: "maple",
          id: "m-1",
          mount: "observabilityMaple",
          account: { id: "id-m-1", name: "name-m-1" },
          usedBy: [],
        },
        {
          connectionId: "observabilityMaple:m-2",
          ref: "maple.m-2",
          connector: "maple",
          id: "m-2",
          mount: "observabilityMaple",
          account: { id: "id-m-2", name: "name-m-2" },
          usedBy: [],
        },
      ],
      remainingConnectionIds: [],
      failedStep: "uninstall",
      failedConnectionId: Option.none(),
      reason: "No git-host write token.",
    });

    // Zero-account bare teardown where uninstall fails has 0 side effects -> returns refused (not partial_failure).
    const zeroAccounts = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors().map((one) => (one.connector.mount === "observabilityMaple" ? { ...one, accounts: [] } : one)),
      maybeUninstallConnector: Option.some(() => Promise.resolve(failingUninstall)),
    });
    const zeroOutcome = await zeroAccounts.client.execute({
      ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
      target: { kind: "connector", connector: "maple" },
      expectedMount: "observabilityMaple",
      expectedPackageName: "jive-connector-maple",
      expectedConnectionIds: [],
      sessionToken: zeroAccounts.ownerToken,
    });
    expect(zeroOutcome).toEqual({ status: "refused", reason: "No git-host write token." });
  });

  test("propagates thrown/malformed disconnect, post-disconnect forgetConnection failure, and thrown/malformed uninstall as indeterminate errors", async () => {
    const uninstalled: Array<unknown> = [];
    const recordUninstall: UninstallConnector = (_ctx, args) => {
      uninstalled.push(args);
      return Promise.resolve({ status: "committed", package: args.package, commit: "abc", repository: "jive-sh/org" });
    };

    // 1. Thrown error on 1st account -> indeterminate rejection (never zero-change refused), uninstall not called.
    const firstThrows = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors().map((one) =>
        one.connector.mount === "observabilityMaple"
          ? {
              ...one,
              disconnectAnswer: () => {
                throw new Error("Component timeout after network call.");
              },
            }
          : one,
      ),
      maybeUninstallConnector: Option.some(recordUninstall),
    });
    await expect(
      firstThrows.client.execute({
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: { kind: "connector", connector: "maple" },
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
        sessionToken: firstThrows.ownerToken,
      }),
    ).rejects.toThrow("Component timeout after network call.");
    expect(uninstalled).toEqual([]);

    // 2. Malformed/undecodable reply on 2nd account -> indeterminate rejection (never remainingConnectionIds), uninstall not called.
    const secondMalformed = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors().map((one) =>
        one.connector.mount === "observabilityMaple"
          ? {
              ...one,
              disconnectAnswer: (connection) => (connection === "m-2" ? { unexpected: true } : { status: "disconnected" }),
            }
          : one,
      ),
      maybeUninstallConnector: Option.some(recordUninstall),
    });
    await expect(
      secondMalformed.client.execute({
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: { kind: "connector", connector: "maple" },
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
        sessionToken: secondMalformed.ownerToken,
      }),
    ).rejects.toThrow(/indeterminate/i);
    expect(uninstalled).toEqual([]);

    // 3. Failure in forgetConnection (_deleteConnectionAlias) after component disconnect already succeeded -> indeterminate rejection.
    const forgetFails = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      failDeleteAlias: true,
      maybeUninstallConnector: Option.some(recordUninstall),
    });
    await expect(
      forgetFails.client.execute({
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: { kind: "connector", connector: "maple" },
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
        sessionToken: forgetFails.ownerToken,
      }),
    ).rejects.toThrow("Alias cleanup failed.");
    expect(uninstalled).toEqual([]);

    // 4. Thrown error and malformed reply from uninstall -> indeterminate rejections (never refused or partial_failure).
    const uninstallThrows = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      maybeUninstallConnector: Option.some(() => Promise.reject(new Error("GitHub commit timeout."))),
    });
    await expect(
      uninstallThrows.client.execute({
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: { kind: "connector", connector: "maple" },
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
        sessionToken: uninstallThrows.ownerToken,
      }),
    ).rejects.toThrow("GitHub commit timeout.");

    const uninstallMalformed = await startHarness({
      ...HARNESS_DEFAULTS,
      connectors: defaultConnectors(),
      maybeDependencies: Option.some({
        uninstallAvailability: () => ({ available: true }),
        remove: () => ({ unexpected: "reply" }),
      }),
    });
    await expect(
      uninstallMalformed.client.execute({
        ...DISCONNECT_EXECUTE_CALL_DEFAULTS,
        target: { kind: "connector", connector: "maple" },
        expectedMount: "observabilityMaple",
        expectedPackageName: "jive-connector-maple",
        expectedConnectionIds: ["observabilityMaple:m-1", "observabilityMaple:m-2"],
        sessionToken: uninstallMalformed.ownerToken,
      }),
    ).rejects.toThrow(/indeterminate/i);
  });
});
