import { computeDevice, computeLauncherTables, resourceTables } from "@jive-sh/workflow-platform";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, httpRouter, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Predicate, Result, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE } from "../app/ci-gate/claims";
import { CI_HTTP_DEFAULTS, CI_SESSION_PATH, installCiHttp } from "../app/ci-gate/http";
import {
  applyCallerOwner,
  callerOwnerTargetOf,
  operationTakesOwner,
  organizationAuthz,
  specTakesOwner,
  verifiedCallerOwnerOf,
  type ConnectorActionSchema,
} from "../app/connectors/authorization";
import { connectorCliTables } from "../app/connectors/cli-tables";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { getWorkerSessionToken } from "../app/session-sync/crypto";
import { SESSION_SYNC_SECRET_VARIABLE, sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import {
  ADMIN_TEAM,
  ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  REPOSITORY_GRANTS_DEFAULTS,
  TEAM_DEFAULTS,
  connectorResourceGrant,
  createOrganizationAuthzPolicy,
  createTeamPolicy,
  defineRepositoryGrants,
  defineTeam,
  defineWorkflowGrants,
  orgPermissions,
  teamFunctions,
  teamTables,
} from "../app/teams/index";
import { deployJob, GITHUB_OWNER_ID, NULL, ORGANIZATION } from "./callers";
import { PIPELINE_KEYS, tokenOf } from "./connector-server";
import { PLAIN } from "./github-pipeline";
import { SYNCED_CALLER_DEFAULTS, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";

const requiredStringField = { fieldType: { type: "string" }, optional: false };
const optionalStringField = { fieldType: { type: "string" }, optional: true };
const requiredNumberField = { fieldType: { type: "number" }, optional: false };
const optionalNumberField = { fieldType: { type: "number" }, optional: true };
const anyObjectField = { fieldType: { type: "object", value: {} }, optional: false };
const optionalAnyField = { fieldType: { type: "any" }, optional: true };

const WORKPOOL_SCHEMA = [
  {
    provider: "workpool",
    resourceTypes: [
      {
        name: "machine",
        module: "machines",
        label: "Machines",
        description: "Registered worker devices in a pool",
        permissions: ["work", "read", "administer"],
        requires: { create: "work", get: "read", list: "read", update: "administer", remove: "administer" },
        spec: {
          type: "object",
          value: {
            pool: requiredStringField,
            deviceId: requiredStringField,
            owner: requiredStringField,
            accountId: optionalStringField,
            hostKind: requiredStringField,
            maxConcurrent: requiredNumberField,
            capabilities: anyObjectField,
          },
        },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: { pool: requiredStringField } },
        idParts: ["pool", "deviceId"],
        operations: [
          {
            name: "register",
            requires: "work",
            authorizeAt: "createdIn",
            execution: "mutation",
            idArguments: [],
            args: {
              deviceId: requiredStringField,
              owner: requiredStringField,
              accountId: optionalStringField,
              hostKind: requiredStringField,
              maxConcurrent: requiredNumberField,
              capabilities: anyObjectField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "heartbeat",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              owner: requiredStringField,
              accountId: optionalStringField,
              status: optionalStringField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "drain",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              owner: requiredStringField,
              accountId: optionalStringField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "unregister",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              owner: requiredStringField,
              accountId: optionalStringField,
            },
            returns: { type: "object", value: {} },
          },
        ],
      },
      {
        name: "task",
        module: "tasks",
        label: "Tasks",
        description: "Queued and assigned workflow tasks",
        permissions: ["enqueue", "work", "read", "administer"],
        requires: { create: "enqueue", get: "read", list: "read", update: "administer", remove: "administer" },
        spec: {
          type: "object",
          value: {
            pool: requiredStringField,
            taskId: requiredStringField,
            workflow: requiredStringField,
            step: requiredStringField,
            flowId: requiredStringField,
          },
        },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: { pool: requiredStringField } },
        idParts: ["pool", "taskId"],
        operations: [
          {
            name: "enqueue",
            requires: "enqueue",
            authorizeAt: "createdIn",
            execution: "mutation",
            idArguments: [],
            args: { spec: anyObjectField },
            returns: { type: "object", value: {} },
          },
          {
            name: "watch",
            requires: "work",
            authorizeAt: "createdIn",
            execution: "query",
            watchable: true,
            idArguments: [],
            args: {
              deviceId: requiredStringField,
              owner: requiredStringField,
              accountId: optionalStringField,
              limit: optionalNumberField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "claim",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              deviceId: requiredStringField,
              owner: requiredStringField,
              accountId: optionalStringField,
              leaseMs: optionalNumberField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "renewLease",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              deviceId: requiredStringField,
              owner: requiredStringField,
              accountId: optionalStringField,
              leaseMs: optionalNumberField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "complete",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              deviceId: requiredStringField,
              owner: requiredStringField,
              accountId: optionalStringField,
              outcome: anyObjectField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "fail",
            requires: "work",
            execution: "mutation",
            idArguments: [],
            args: {
              deviceId: requiredStringField,
              owner: requiredStringField,
              accountId: optionalStringField,
              error: requiredStringField,
              retryable: optionalAnyField,
            },
            returns: { type: "object", value: {} },
          },
        ],
      },
    ],
  },
];

const LOCKER_SCHEMA = [
  {
    provider: "locker",
    resourceTypes: [
      {
        name: "lease",
        module: "leases",
        label: "Leases",
        description: "Synthetic non-workpool provider with owner-bearing operations",
        permissions: ["use", "read"],
        requires: { create: "use", get: "read", list: "read", update: "use", remove: "use" },
        spec: {
          type: "object",
          value: {
            slot: requiredStringField,
            owner: requiredStringField,
          },
        },
        resource: { type: "object", value: {} },
        changes: { type: "object", value: {} },
        parent: { type: "object", value: {} },
        idParts: ["slot"],
        operations: [
          {
            name: "acquire",
            requires: "use",
            idArguments: [],
            args: {
              owner: requiredStringField,
              ttlMs: requiredNumberField,
            },
            returns: { type: "object", value: {} },
          },
          {
            name: "inspect",
            requires: "read",
            idArguments: [],
            args: {},
            returns: { type: "object", value: {} },
          },
        ],
      },
    ],
  },
];

const WORKPOOL_CONNECTOR: InstalledConnector = {
  ...PLAIN,
  mount: "workpoolConvex",
  identity: { system: "workpool-convex", name: "Workpool Convex", reach: "account", passkeySites: [], signIn: { _tag: "None" } },
};

const LOCKER_CONNECTOR: InstalledConnector = {
  ...PLAIN,
  mount: "customLocker",
  identity: { system: "locker", name: "Custom Locker", reach: "account", passkeySites: [], signIn: { _tag: "None" } },
};

const GITHUB_CONNECTOR: InstalledConnector = {
  ...PLAIN,
  mount: "gitHostGithub",
  identity: githubIdentity,
};

const workpoolAndLockerGrants = [
  connectorResourceGrant({
    connector: "workpoolConvex",
    provider: "workpool",
    resourceType: "machine",
    module: "machines",
    instance: "pool-1",
    maybeImmutableId: Option.none(),
    permissions: ["work", "read"],
  }),
  connectorResourceGrant({
    connector: "workpoolConvex",
    provider: "workpool",
    resourceType: "machine",
    module: "machines",
    instance: "*",
    maybeImmutableId: Option.none(),
    permissions: ["work", "read"],
  }),
  connectorResourceGrant({
    connector: "workpoolConvex",
    provider: "workpool",
    resourceType: "task",
    module: "tasks",
    instance: "pool-1",
    maybeImmutableId: Option.none(),
    permissions: ["work", "enqueue", "read"],
  }),
  connectorResourceGrant({
    connector: "workpoolConvex",
    provider: "workpool",
    resourceType: "task",
    module: "tasks",
    instance: "*",
    maybeImmutableId: Option.none(),
    permissions: ["work", "enqueue", "read"],
  }),
  connectorResourceGrant({
    connector: "customLocker",
    provider: "locker",
    resourceType: "lease",
    module: "leases",
    instance: "*",
    maybeImmutableId: Option.none(),
    permissions: ["use", "read"],
  }),
];

const authzPolicy = createOrganizationAuthzPolicy({
  ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  organization: ORGANIZATION,
  teamPolicy: createTeamPolicy(ORGANIZATION, [
    defineTeam({
      ...TEAM_DEFAULTS,
      name: ADMIN_TEAM,
      permissions: [orgPermissions.all, ...workpoolAndLockerGrants],
    }),
    defineTeam({
      ...TEAM_DEFAULTS,
      name: "workers",
      permissions: [orgPermissions.connectors.read, ...workpoolAndLockerGrants],
    }),
  ]),
  repositoryGrants: [
    defineRepositoryGrants({
      ...REPOSITORY_GRANTS_DEFAULTS,
      repositoryId: "42",
      scope: "deploy",
      permissions: workpoolAndLockerGrants,
    }),
  ],
  workflowGrants: [
    defineWorkflowGrants({
      workflow: "build",
      permissions: workpoolAndLockerGrants,
    }),
  ],
});

const alice = syncedCaller({
  ...SYNCED_CALLER_DEFAULTS,
  accountId: "alice",
  organization: ORGANIZATION,
  isAdmin: false,
  teams: ["workers"],
});

const CiSessionResponse = Schema.Struct({
  status: Schema.Literal("authenticated"),
  sessionToken: Schema.String,
  expiresAt: Schema.Number,
  kind: Schema.Literals(["job", "ci-job"]),
  holder: Schema.String,
});

interface RecordedCall {
  readonly mount: string;
  readonly module: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

interface WorkpoolOperationCase {
  readonly label: string;
  readonly resource: "machine" | "task";
  readonly module: "machines" | "tasks";
  readonly action: string;
  readonly args: Readonly<Record<string, unknown>>;
}

const ALL_NINE_WORKPOOL_OPERATIONS: ReadonlyArray<WorkpoolOperationCase> = [
  {
    label: "machine.register",
    resource: "machine",
    module: "machines",
    action: "register",
    args: {
      id: "pool-1",
      deviceId: "dev-1",
      hostKind: "local",
      maxConcurrent: 2,
      capabilities: { workflows: ["build@1.0.0"], models: [], tools: ["bun"], labels: {} },
    },
  },
  {
    label: "machine.heartbeat",
    resource: "machine",
    module: "machines",
    action: "heartbeat",
    args: { id: "pool-1/dev-1", status: "online" },
  },
  {
    label: "machine.drain",
    resource: "machine",
    module: "machines",
    action: "drain",
    args: { id: "pool-1/dev-1" },
  },
  {
    label: "machine.unregister",
    resource: "machine",
    module: "machines",
    action: "unregister",
    args: { id: "pool-1/dev-1" },
  },
  {
    label: "task.watch",
    resource: "task",
    module: "tasks",
    action: "watch",
    args: { id: "pool-1", deviceId: "dev-1" },
  },
  {
    label: "task.claim",
    resource: "task",
    module: "tasks",
    action: "claim",
    args: { id: "pool-1/task-1", deviceId: "dev-1" },
  },
  {
    label: "task.renewLease",
    resource: "task",
    module: "tasks",
    action: "renewLease",
    args: { id: "pool-1/task-1", deviceId: "dev-1", leaseMs: 120_000 },
  },
  {
    label: "task.complete",
    resource: "task",
    module: "tasks",
    action: "complete",
    args: { id: "pool-1/task-1", deviceId: "dev-1", outcome: { endState: "done" } },
  },
  {
    label: "task.fail",
    resource: "task",
    module: "tasks",
    action: "fail",
    args: { id: "pool-1/task-1", deviceId: "dev-1", error: "step failed", retryable: true },
  },
];

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (Predicate.isObject(value) && !Array.isArray(value) ? { ...value } : {});

const startFixture = async () => {
  const calls: Array<RecordedCall> = [];
  const installed: ReadonlyArray<InstalledConnector> = [WORKPOOL_CONNECTOR, LOCKER_CONNECTOR, GITHUB_CONNECTOR];
  const connectors = connectorFunctions({
    ...CONNECTOR_DEFAULTS,
    ...organizationAuthz(authzPolicy),
    organization: ORGANIZATION,
    installed,
    components: componentsGeneric(),
  });
  const routes = httpRouter();
  installCiHttp(routes, {
    ...CI_HTTP_DEFAULTS,
    organization: ORGANIZATION,
    installed,
    operations: connectors.ci,
    maybePipelineJwks: Option.some(PIPELINE_KEYS),
  });
  const app = convexTest(
    defineSchema({
      ...sessionSyncTables,
      ...teamTables,
      ...connectorCliTables,
      ...resourceTables,
      ...computeLauncherTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/connectors.ts": () => Promise.resolve(connectors),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () => Promise.resolve(teamFunctions({ organization: ORGANIZATION, policy: authzPolicy.teamPolicy })),
      "./convex/http.ts": () => Promise.resolve({ default: routes }),
    },
  );

  const recording = (mount: string, module: string, name: string) => {
    return (_ctx: unknown, rawArgs: unknown = {}): { readonly status: "ok" } => {
      calls.push({ mount, module, name, args: recordOf(rawArgs) });
      return { status: "ok" };
    };
  };

  app.registerComponent("workpoolConvex", defineSchema({}), {
    "./workpoolConvex/_generated/api.ts": () => Promise.resolve({}),
    "./workpoolConvex/connection.ts": () =>
      Promise.resolve({
        types: queryGeneric({
          args: {},
          handler: () => [
            { provider: "workpool", type: "machine", permissions: ["work", "read", "administer"] },
            { provider: "workpool", type: "task", permissions: ["enqueue", "work", "read", "administer"] },
          ],
        }),
        schema: queryGeneric({ args: {}, handler: () => WORKPOOL_SCHEMA }),
        forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
          organization === ORGANIZATION ? [{ connection: "default", account: { id: "default", name: "default" }, expiresAt: NULL }] : [],
        ),
      }),
    "./workpoolConvex/machines.ts": () =>
      Promise.resolve({
        create: actionGeneric(recording("workpoolConvex", "machines", "create")),
        register: mutationGeneric(recording("workpoolConvex", "machines", "register")),
        heartbeat: mutationGeneric(recording("workpoolConvex", "machines", "heartbeat")),
        drain: mutationGeneric(recording("workpoolConvex", "machines", "drain")),
        unregister: mutationGeneric(recording("workpoolConvex", "machines", "unregister")),
      }),
    "./workpoolConvex/tasks.ts": () =>
      Promise.resolve({
        enqueue: mutationGeneric(recording("workpoolConvex", "tasks", "enqueue")),
        watch: queryGeneric(recording("workpoolConvex", "tasks", "watch")),
        claim: mutationGeneric(recording("workpoolConvex", "tasks", "claim")),
        renewLease: mutationGeneric(recording("workpoolConvex", "tasks", "renewLease")),
        complete: mutationGeneric(recording("workpoolConvex", "tasks", "complete")),
        fail: mutationGeneric(recording("workpoolConvex", "tasks", "fail")),
      }),
  });

  app.registerComponent("customLocker", defineSchema({}), {
    "./customLocker/_generated/api.ts": () => Promise.resolve({}),
    "./customLocker/connection.ts": () =>
      Promise.resolve({
        types: queryGeneric({
          args: {},
          handler: () => [{ provider: "locker", type: "lease", permissions: ["use", "read"] }],
        }),
        schema: queryGeneric({ args: {}, handler: () => LOCKER_SCHEMA }),
        forOrganization: queryGeneric((_ctx, { organization }: { readonly organization: string }) =>
          organization === ORGANIZATION ? [{ connection: "main", account: { id: "main", name: "main" }, expiresAt: NULL }] : [],
        ),
      }),
    "./customLocker/leases.ts": () =>
      Promise.resolve({
        create: actionGeneric(recording("customLocker", "leases", "create")),
        acquire: actionGeneric(recording("customLocker", "leases", "acquire")),
        inspect: actionGeneric(recording("customLocker", "leases", "inspect")),
      }),
  });

  app.registerComponent("gitHostGithub", defineSchema({}), {
    "./gitHostGithub/_generated/api.ts": () => Promise.resolve({}),
    "./gitHostGithub/connection.ts": () =>
      Promise.resolve({
        types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read"] }] }),
        schema: queryGeneric({ args: {}, handler: () => [] }),
        forOrganization: queryGeneric(() => []),
      }),
  });

  const seedCloudMachine = async (input: {
    readonly worker: string;
    readonly workflow: string;
    readonly state: "running" | "ended";
    readonly deadline: number;
  }): Promise<string> => {
    await app.run(async (ctx) => {
      await ctx.db.insert("computeLaunches", {
        worker: input.worker,
        holder: `workflow:${input.workflow}`,
        workflow: input.workflow,
        resource: "machines",
        state: input.state,
        startedAt: Date.now(),
        deadline: input.deadline,
        connection: "owned",
        receipt: { organization: ORGANIZATION, pool: "pool-a", getBound: "get", removeBound: "remove" },
      });
    });
    return await getWorkerSessionToken({
      organization: ORGANIZATION,
      worker: input.worker,
      workflow: input.workflow,
      expiresAt: input.deadline,
    });
  };

  const deadline = Date.now() + 600_000;
  const aliceToken = await seedSyncedCallerToken(app.run.bind(app), alice, ORGANIZATION);
  const machineOneId = "pool-a/build-machine-1";
  const machineTwoId = "pool-a/build-machine-2";
  const machineOneToken = await seedCloudMachine({ worker: machineOneId, workflow: "build", state: "running", deadline });
  const machineTwoToken = await seedCloudMachine({ worker: machineTwoId, workflow: "build", state: "running", deadline });
  const endedMachineToken = await seedCloudMachine({ worker: "pool-a/build-ended", workflow: "build", state: "ended", deadline });

  const deployJwt = await tokenOf(deployJob);
  const ciResponse = await app.fetch(CI_SESSION_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${deployJwt}` },
    body: JSON.stringify({}),
  });
  const deployCiToken = Schema.decodeUnknownSync(CiSessionResponse)(await ciResponse.json()).sessionToken;

  const onRef = makeFunctionReference<"action">("connectors:on");
  const callRef = makeFunctionReference<"action">("connectors:call");
  const discoverRef = makeFunctionReference<"query">("connectors:discover");

  return {
    app,
    calls,
    aliceToken,
    machineOneId,
    machineTwoId,
    machineOneToken,
    machineTwoToken,
    endedMachineToken,
    deployCiToken,
    onRef,
    callRef,
    discoverRef,
  };
};

beforeEach(() => {
  process.env[GITHUB_OWNER_ID_VARIABLE] = GITHUB_OWNER_ID;
  process.env[GITHUB_OWNER_LOGIN_VARIABLE] = "jive-sh";
  process.env[SESSION_SYNC_SECRET_VARIABLE] = "test-owner-session-secret";
});

afterEach(() => {
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
  delete process.env[GITHUB_OWNER_LOGIN_VARIABLE];
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
});

describe("contract-driven owner detection helpers", () => {
  test("derives owner targets strictly from serialized schema fields and ignores idParts/idArguments named owner", () => {
    expect(specTakesOwner({ type: "object", value: { pool: requiredStringField, owner: requiredStringField } }, Option.some(["pool", "deviceId"]))).toBe(true);
    expect(specTakesOwner({ type: "object", value: { owner: requiredStringField, name: requiredStringField } }, Option.some(["owner", "name"]))).toBe(false);
    expect(operationTakesOwner({ deviceId: requiredStringField, owner: requiredStringField }, [])).toBe(true);
    expect(operationTakesOwner({ owner: requiredStringField }, [{ argument: "owner" }])).toBe(false);
    expect(operationTakesOwner({ deviceId: requiredStringField }, [])).toBe(false);

    const schema: ConnectorActionSchema = {
      provider: "locker",
      name: "lease",
      module: "leases",
      requires: { create: "use", get: "read", list: "read", update: "use", remove: "use" },
      createTakesOwner: true,
      maybeIdParts: Option.some(["slot"]),
      operations: [
        { name: "acquire", requires: "use", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), takesOwner: true, idArguments: [] },
        { name: "inspect", requires: "read", maybeAuthorizeAt: Option.none(), maybeExecution: Option.none(), takesOwner: false, idArguments: [] },
      ],
    };
    expect(callerOwnerTargetOf(schema, "create")).toBe("spec");
    expect(callerOwnerTargetOf(schema, "acquire")).toBe("arg");
    expect(callerOwnerTargetOf(schema, "inspect")).toBe("none");
    expect(callerOwnerTargetOf(schema, "get")).toBe("none");

    const workerCaller = { kind: "worker" as const, holder: computeDevice("pool-a/m1"), worker: "pool-a/m1", workflow: "build" };
    expect(verifiedCallerOwnerOf(workerCaller)).toEqual(Result.succeed("compute:pool-a/m1"));
    expect(applyCallerOwner({ schema, action: "acquire", caller: workerCaller, args: { id: "slot-1", ttlMs: 1000 } })).toEqual(
      Result.succeed({ id: "slot-1", ttlMs: 1000, owner: "compute:pool-a/m1" }),
    );
    const refused = applyCallerOwner({ schema, action: "acquire", caller: workerCaller, args: { id: "slot-1", owner: "compute:pool-a/m1" } });
    expect(Result.isFailure(refused)).toBe(true);
  });
});

describe("workpool 0.4.0 owner enforcement across all nine operations", () => {
  test.each(ALL_NINE_WORKPOOL_OPERATIONS)(
    "$label fills account:<id> for a signed-in person on both connectors:on and connectors:call",
    async ({ resource, module, action, args }) => {
      const { app, calls, aliceToken, onRef, callRef } = await startFixture();

      const onAnswer = await app.action(onRef, {
        provider: "workpool",
        resource,
        action,
        args,
        sessionToken: aliceToken,
      });
      expect(onAnswer).toMatchObject({ status: "answered", result: { status: "ok" } });
      expect(calls).toEqual([
        {
          mount: "workpoolConvex",
          module,
          name: action,
          args: { ...args, owner: "account:alice", connection: "default", organization: ORGANIZATION },
        },
      ]);

      calls.length = 0;

      const callAnswer = await app.action(callRef, {
        connection: "workpoolConvex:default",
        module,
        function: action,
        args,
        sessionToken: aliceToken,
      });
      expect(callAnswer).toEqual({ status: "ok" });
      expect(calls).toEqual([
        {
          mount: "workpoolConvex",
          module,
          name: action,
          args: { ...args, owner: "account:alice", connection: "default", organization: ORGANIZATION },
        },
      ]);
    },
  );

  test.each(ALL_NINE_WORKPOOL_OPERATIONS)(
    "$label gives each of two cloud machines of the same workflow its own distinct per-machine owner on both connectors:on and connectors:call",
    async ({ resource, module, action, args }) => {
      const { app, calls, machineOneId, machineTwoId, machineOneToken, machineTwoToken, onRef, callRef } = await startFixture();
      const expectedOne = computeDevice(machineOneId);
      const expectedTwo = computeDevice(machineTwoId);
      expect(expectedOne).not.toBe(expectedTwo);
      expect(expectedOne).not.toBe("workflow:build");
      expect(expectedTwo).not.toBe("workflow:build");

      const onOne = await app.action(onRef, { provider: "workpool", resource, action, args, sessionToken: machineOneToken });
      const onTwo = await app.action(onRef, { provider: "workpool", resource, action, args, sessionToken: machineTwoToken });
      expect(onOne).toMatchObject({ status: "answered", result: { status: "ok" } });
      expect(onTwo).toMatchObject({ status: "answered", result: { status: "ok" } });
      expect(calls).toEqual([
        { mount: "workpoolConvex", module, name: action, args: { ...args, owner: expectedOne, connection: "default", organization: ORGANIZATION } },
        { mount: "workpoolConvex", module, name: action, args: { ...args, owner: expectedTwo, connection: "default", organization: ORGANIZATION } },
      ]);

      calls.length = 0;

      const callOne = await app.action(callRef, {
        connection: "workpoolConvex:default",
        module,
        function: action,
        args,
        sessionToken: machineOneToken,
      });
      const callTwo = await app.action(callRef, {
        connection: "workpoolConvex:default",
        module,
        function: action,
        args,
        sessionToken: machineTwoToken,
      });
      expect(callOne).toEqual({ status: "ok" });
      expect(callTwo).toEqual({ status: "ok" });
      expect(calls).toEqual([
        { mount: "workpoolConvex", module, name: action, args: { ...args, owner: expectedOne, connection: "default", organization: ORGANIZATION } },
        { mount: "workpoolConvex", module, name: action, args: { ...args, owner: expectedTwo, connection: "default", organization: ORGANIZATION } },
      ]);
    },
  );

  test.each(ALL_NINE_WORKPOOL_OPERATIONS)(
    "$label refuses a caller who supplies owner (person or cloud machine) on both connectors:on and connectors:call with zero connector invocations",
    async ({ resource, module, action, args }) => {
      const { app, calls, aliceToken, machineOneToken, onRef, callRef } = await startFixture();

      for (const sessionToken of [aliceToken, machineOneToken]) {
        for (const suppliedOwner of ["account:bob", "account:alice", "compute:pool-a/build-machine-2", ""]) {
          const onAnswer = await app.action(onRef, {
            provider: "workpool",
            resource,
            action,
            args: { ...args, owner: suppliedOwner },
            sessionToken,
          });
          expect(onAnswer).toMatchObject({
            status: "refused",
            reason: "Callers may not supply owner; the organization fills it from the verified caller.",
          });

          const callAnswer = await app.action(callRef, {
            connection: "workpoolConvex:default",
            module,
            function: action,
            args: { ...args, owner: suppliedOwner },
            sessionToken,
          });
          expect(callAnswer).toEqual({
            status: "refused",
            reason: "Callers may not supply owner; the organization fills it from the verified caller.",
          });
        }
      }
      expect(calls).toEqual([]);
    },
  );

  test("fills spec.owner on machine.create and refuses caller-supplied spec.owner on both connectors:on and connectors:call", async () => {
    const { app, calls, aliceToken, machineOneId, machineOneToken, onRef, callRef } = await startFixture();
    const spec = {
      pool: "pool-1",
      deviceId: "dev-1",
      hostKind: "local",
      maxConcurrent: 2,
      capabilities: { workflows: ["build@1.0.0"], models: [], tools: ["bun"], labels: {} },
    };

    const refusedOn = await app.action(onRef, {
      provider: "workpool",
      resource: "machine",
      action: "create",
      args: { spec: { ...spec, owner: "account:victim" } },
      sessionToken: aliceToken,
    });
    expect(refusedOn).toMatchObject({
      status: "refused",
      reason: "Callers may not supply spec.owner; the organization fills it from the verified caller.",
    });

    const refusedCall = await app.action(callRef, {
      connection: "workpoolConvex:default",
      module: "machines",
      function: "create",
      args: { spec: { ...spec, owner: "account:victim" } },
      sessionToken: machineOneToken,
    });
    expect(refusedCall).toEqual({
      status: "refused",
      reason: "Callers may not supply spec.owner; the organization fills it from the verified caller.",
    });
    expect(calls).toEqual([]);

    const onPerson = await app.action(onRef, {
      provider: "workpool",
      resource: "machine",
      action: "create",
      args: { spec },
      sessionToken: aliceToken,
    });
    expect(onPerson).toMatchObject({ status: "answered", result: { status: "ok" } });

    const callMachine = await app.action(callRef, {
      connection: "workpoolConvex:default",
      module: "machines",
      function: "create",
      args: { spec },
      sessionToken: machineOneToken,
    });
    expect(callMachine).toEqual({ status: "ok" });

    expect(calls).toEqual([
      {
        mount: "workpoolConvex",
        module: "machines",
        name: "create",
        args: { spec: { ...spec, owner: "account:alice" }, connection: "default", organization: ORGANIZATION },
      },
      {
        mount: "workpoolConvex",
        module: "machines",
        name: "create",
        args: { spec: { ...spec, owner: computeDevice(machineOneId) }, connection: "default", organization: ORGANIZATION },
      },
    ]);
  });

  test("does not inject owner on operations whose contract does not declare owner", async () => {
    const { app, calls, aliceToken, onRef } = await startFixture();
    const spec = { pool: "pool-1", taskId: "task-1", workflow: "build", step: "run", flowId: "flow-1" };
    const answer = await app.action(onRef, {
      provider: "workpool",
      resource: "task",
      action: "enqueue",
      args: { id: "pool-1", spec },
      sessionToken: aliceToken,
    });
    expect(answer).toMatchObject({ status: "answered", result: { status: "ok" } });
    expect(calls).toEqual([
      {
        mount: "workpoolConvex",
        module: "tasks",
        name: "enqueue",
        args: { id: "pool-1", spec, connection: "default", organization: ORGANIZATION },
      },
    ]);
  });
});

describe("contract-driven coverage for any future provider and caller fail-closed checks", () => {
  test("covers a synthetic non-workpool provider operation and create spec declaring owner without any hardcoded provider list", async () => {
    const { app, calls, aliceToken, machineOneId, machineTwoId, machineOneToken, machineTwoToken, onRef, callRef } = await startFixture();

    const refusedOn = await app.action(onRef, {
      provider: "locker",
      resource: "lease",
      action: "acquire",
      args: { id: "slot-1", ttlMs: 5000, owner: "account:spoofed" },
      sessionToken: aliceToken,
    });
    expect(refusedOn).toMatchObject({
      status: "refused",
      reason: "Callers may not supply owner; the organization fills it from the verified caller.",
    });

    const refusedCall = await app.action(callRef, {
      connection: "customLocker:main",
      module: "leases",
      function: "acquire",
      args: { id: "slot-1", ttlMs: 5000, owner: "compute:spoofed" },
      sessionToken: machineOneToken,
    });
    expect(refusedCall).toEqual({
      status: "refused",
      reason: "Callers may not supply owner; the organization fills it from the verified caller.",
    });
    expect(calls).toEqual([]);

    const onAlice = await app.action(onRef, {
      provider: "locker",
      resource: "lease",
      action: "acquire",
      args: { id: "slot-1", ttlMs: 5000 },
      sessionToken: aliceToken,
    });
    expect(onAlice).toMatchObject({ status: "answered", result: { status: "ok" } });

    const callMachineOne = await app.action(callRef, {
      connection: "customLocker:main",
      module: "leases",
      function: "acquire",
      args: { id: "slot-1", ttlMs: 5000 },
      sessionToken: machineOneToken,
    });
    expect(callMachineOne).toEqual({ status: "ok" });

    const onCreate = await app.action(onRef, {
      provider: "locker",
      resource: "lease",
      action: "create",
      args: { spec: { slot: "slot-2" } },
      sessionToken: machineTwoToken,
    });
    expect(onCreate).toMatchObject({ status: "answered", result: { status: "ok" } });

    const onInspect = await app.action(onRef, {
      provider: "locker",
      resource: "lease",
      action: "inspect",
      args: { id: "slot-1" },
      sessionToken: aliceToken,
    });
    expect(onInspect).toMatchObject({ status: "answered", result: { status: "ok" } });

    expect(calls).toEqual([
      {
        mount: "customLocker",
        module: "leases",
        name: "acquire",
        args: { id: "slot-1", ttlMs: 5000, owner: "account:alice", connection: "main", organization: ORGANIZATION },
      },
      {
        mount: "customLocker",
        module: "leases",
        name: "acquire",
        args: { id: "slot-1", ttlMs: 5000, owner: computeDevice(machineOneId), connection: "main", organization: ORGANIZATION },
      },
      {
        mount: "customLocker",
        module: "leases",
        name: "create",
        args: { spec: { slot: "slot-2", owner: computeDevice(machineTwoId) }, connection: "main", organization: ORGANIZATION },
      },
      {
        mount: "customLocker",
        module: "leases",
        name: "inspect",
        args: { id: "slot-1", connection: "main", organization: ORGANIZATION },
      },
    ]);
  });

  test("fails closed for CI deploy jobs, ended cloud machines, workflow-scoped worker calls, and worker discovery", async () => {
    const { app, calls, deployCiToken, endedMachineToken, machineOneToken, onRef, callRef, discoverRef } = await startFixture();

    const ciOn = await app.action(onRef, {
      provider: "workpool",
      resource: "task",
      action: "watch",
      args: { id: "pool-1", deviceId: "dev-1" },
      sessionToken: deployCiToken,
    });
    expect(ciOn).toMatchObject({
      status: "refused",
      reason: "Only a signed-in person or cloud machine may call an operation that takes an owner.",
    });

    const ciCall = await app.action(callRef, {
      connection: "workpoolConvex:default",
      module: "tasks",
      function: "watch",
      args: { id: "pool-1", deviceId: "dev-1" },
      sessionToken: deployCiToken,
    });
    expect(ciCall).toEqual({
      status: "refused",
      reason: "Only a signed-in person or cloud machine may call an operation that takes an owner.",
    });

    const endedOn = await app.action(onRef, {
      provider: "workpool",
      resource: "machine",
      action: "heartbeat",
      args: { id: "pool-1/dev-1" },
      sessionToken: endedMachineToken,
    });
    expect(endedOn).toEqual({ status: "refused", reason: "Invalid compute session." });

    const endedCall = await app.action(callRef, {
      connection: "workpoolConvex:default",
      module: "machines",
      function: "heartbeat",
      args: { id: "pool-1/dev-1" },
      sessionToken: endedMachineToken,
    });
    expect(endedCall).toEqual({ status: "refused", reason: "Invalid compute session." });

    const scopedWorker = await app.action(onRef, {
      provider: "workpool",
      resource: "machine",
      action: "heartbeat",
      workflow: "other-workflow",
      args: { id: "pool-1/dev-1" },
      sessionToken: machineOneToken,
    });
    expect(scopedWorker).toEqual({ status: "refused", reason: "Cloud machines may not specify a workflow scope." });

    const workerDiscover = await app.query(discoverRef, { sessionToken: machineOneToken });
    expect(workerDiscover).toEqual({ status: "refused", reason: "Cloud machines may not discover organization connectors." });

    expect(calls).toEqual([]);
  });
});
