import { describe, expect, test } from "bun:test";
import {
  TaskSchema,
  Workflow,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workerReportPath,
  workerTables,
  workflowAdmissionTables,
  type ConnectorContract,
} from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { actionGeneric, componentsGeneric, createFunctionHandle, defineSchema, httpRouter, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Record, Schema } from "effect";
import { findComputeConnectionsOfAccount, type AskedAccountPool } from "../app/compute/connections";
import { COMPUTE_PROVIDER_PACKAGE, computeConnectorContract, isMachineContractProviderVersion } from "../app/compute/contract";
import { computeFunctions } from "../app/compute/functions";
import { computeLauncherFunctions } from "../app/compute/integration";
import { componentFunction } from "../app/connectors/component-function";
import type { InstalledConnector } from "../app/connectors/inventory";
import { workflowFunctions } from "../app/workflows/functions";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";
import { platformModules, platformSchema } from "./platform-component";

const ORGANIZATION = "acme-org";
const MOUNT = "computeCloud";
const SYSTEM = "cloud";
const POOL = "builders";
const ACCOUNT = "acct-team-1";

const setEnvironment = (values: Readonly<Record<string, string>>) => {
  const before = Record.map(values, (_value, name) => Option.fromUndefinedOr(process.env[name]));
  Object.assign(process.env, values);
  return () => {
    for (const [name, maybeValue] of Object.entries(before)) {
      if (Option.isSome(maybeValue)) process.env[name] = maybeValue.value;
      else Reflect.deleteProperty(process.env, name);
    }
  };
};

interface AccountResourceEntry {
  readonly provider: string;
  readonly resourceType: string;
}

interface MockConnectionUse {
  readonly organization: string;
  readonly reach: ReadonlyArray<string>;
}

interface MockConnectionRecord {
  readonly connection: string;
  readonly organization: string;
  readonly system: string;
  readonly accountId: string;
  readonly accountName: string;
  readonly resources: ReadonlyArray<AccountResourceEntry>;
  readonly statusTag: string;
  readonly reach: ReadonlyArray<string>;
  readonly maybeUses: Option.Option<ReadonlyArray<MockConnectionUse>>;
  readonly visibleInForOrganization: boolean;
  readonly exportNull: boolean;
}

interface FindRunnerInput {
  readonly records: ReadonlyArray<MockConnectionRecord>;
  readonly maybeWorkerScopedPool: Option.Option<string>;
  readonly asked: AskedAccountPool;
  readonly workerPermissions: ReadonlyArray<string>;
}

const BASE_CONNECTION: MockConnectionRecord = {
  connection: "conn-1",
  organization: ORGANIZATION,
  system: SYSTEM,
  accountId: ACCOUNT,
  accountName: "Team One",
  resources: [{ provider: "compute", resourceType: "worker" }],
  statusTag: "Connected",
  reach: ["*"],
  maybeUses: Option.none(),
  visibleInForOrganization: true,
  exportNull: false,
};

interface MachineCreateRecord {
  readonly connection: string;
  readonly organization: string;
  readonly id: string;
  readonly worker: string;
  readonly deployment: string;
  readonly reportUrl: string;
  readonly reportSecret: string;
}

interface MachineDestroyCall {
  readonly connection: string;
  readonly organization: string;
  readonly id: string;
  readonly worker: string;
  readonly deployment: string;
}

interface LegacyReportCall {
  readonly worker: string;
  readonly secret: string;
}

const workflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "build",
  budgets: { agents: 0, cpu: 1 },
  task: TaskSchema.make({ fields: Schema.Struct({ item: Schema.String }) }),
  endStates: ["done"],
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
  steps: (step) => ({
    compile: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      maybeMachine: Option.some({
        module: "build/workflows",
        most: 1,
        image: "fixture/worker:1",
        command: ["bun", "run-worker.ts"],
        cpus: 1,
        memoryGib: 1,
        network: { kind: "none" },
        timeoutSeconds: 600,
        filesystems: [],
      }),
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "compile" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "done" }, to: { end: "done" } },
  ],
});

const MACHINE_CONTRACT_VERSIONS: ReadonlyArray<string> = [
  "0.8.0",
  "0.8.1",
  "0.9.0",
  "1.0.0",
  "^0.8.0",
  "~0.8.0",
  ">=0.8.0",
  ">0.8.0",
  ">=0.8.0 <2.0.0",
  "^0.8.0 || ^1.0.0",
  "0.8.1-rc.1",
  "1.0.0-alpha.1",
];

const BOUND_CONTRACT_VERSIONS: ReadonlyArray<string> = [
  "0.4.0",
  "0.5.0",
  "0.6.0",
  "0.7.0",
  "0.7.99",
  "^0.6.0",
  "^0.7.0",
  "~0.7.5",
  ">0.7.9",
  "0.8.0-rc.1",
  ">0.8.0-rc.1",
  "0.7.0 || 0.8.0",
  "<1.0.0",
  "<=0.9.0",
  "*",
  "workspace:*",
  "latest",
  "",
  "   ",
];

describe("computeConnectorContract", () => {
  test.each(MACHINE_CONTRACT_VERSIONS)("recognizes %s as the stateless machine contract", (version) => {
    expect(isMachineContractProviderVersion(version)).toBe(true);
    for (const system of ["digitalocean", "hetzner", "fly", "custom-cloud"]) {
      const actual = computeConnectorContract({ manifest: { dependencies: { [COMPUTE_PROVIDER_PACKAGE]: version } }, system });
      expect(actual).toEqual({ contract: "machine", system });
    }
  });

  test.each(BOUND_CONTRACT_VERSIONS)("fails closed to the bound contract for %s", (version) => {
    expect(isMachineContractProviderVersion(version)).toBe(false);
    const actual = computeConnectorContract({ manifest: { dependencies: { [COMPUTE_PROVIDER_PACKAGE]: version } }, system: "digitalocean" });
    expect(actual).toEqual({ contract: "bound" });
  });

  test("falls back to peerDependencies and fails closed on missing/malformed manifest or blank system without checking connector names", () => {
    const fromPeer = computeConnectorContract({
      manifest: { name: "jive-connector-digitalocean", peerDependencies: { [COMPUTE_PROVIDER_PACKAGE]: "0.8.0" } },
      system: "digitalocean",
    });
    expect(fromPeer).toEqual({ contract: "machine", system: "digitalocean" });
    // Even if dependencies says <0.8.0 and peerDependencies says 0.8.0, dependencies takes precedence and stays bound.
    const depsWins = computeConnectorContract({
      manifest: {
        name: "jive-connector-digitalocean",
        dependencies: { [COMPUTE_PROVIDER_PACKAGE]: "0.6.0" },
        peerDependencies: { [COMPUTE_PROVIDER_PACKAGE]: "0.8.0" },
      },
      system: "digitalocean",
    });
    expect(depsWins).toEqual({ contract: "bound" });
    expect(computeConnectorContract({ manifest: { name: "jive-connector-digitalocean" }, system: "digitalocean" })).toEqual({ contract: "bound" });
    expect(computeConnectorContract({ manifest: "not-an-object", system: "digitalocean" })).toEqual({ contract: "bound" });
    expect(computeConnectorContract({ manifest: { dependencies: { [COMPUTE_PROVIDER_PACKAGE]: "0.8.0" } }, system: "   " })).toEqual({ contract: "bound" });
  });

  test("computeLauncherFunctions rejects a machine contract whose system does not match the mounted connector", () => {
    const installed: InstalledConnector = {
      ...PLAIN,
      mount: MOUNT,
      identity: { system: SYSTEM, name: "Cloud", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
    };
    expect(() => {
      computeLauncherFunctions({
        organization: ORGANIZATION,
        mount: MOUNT,
        module: "computeLauncher",
        workerModule: "workers",
        maybeWorkerScopedPool: Option.none(),
        connector: { contract: "machine", system: "different-system" },
        workflows: [],
        connectors: { organization: ORGANIZATION, installed: [installed] },
        components: componentsGeneric(),
      });
    }).toThrow('Compute connector contract system "different-system" does not match installed mount "computeCloud"');
  });
});

describe("findComputeConnectionsOfAccount", () => {
  const runFinder = async (input: FindRunnerInput) => {
    const components: Record<string, object> = componentsGeneric();
    const app = convexTest(defineSchema({}), { "./convex/_generated/api.ts": () => Promise.resolve({}) });
    app.registerComponent(MOUNT, defineSchema({}), {
      "./connector/_generated/api.ts": () => Promise.resolve({}),
      "./connector/connection.ts": async () => ({
        types: queryGeneric({
          args: {},
          handler: () => [{ provider: "compute", type: "worker", permissions: [...input.workerPermissions] }],
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, args) => {
            const matching = input.records.filter((record) => {
              if (!record.visibleInForOrganization) return false;
              if (record.organization === args.organization) return true;
              return Option.exists(record.maybeUses, (uses) => uses.some((use) => use.organization === args.organization));
            });
            return matching.map((record) => ({
              connection: record.connection,
              account: { id: record.accountId, name: record.accountName },
              expiresAt: NULL,
              resources: [...record.resources],
              status: { _tag: record.statusTag },
            }));
          },
        }),
        exportSealed: queryGeneric({
          args: { connection: v.string(), organization: v.string() },
          handler: (_ctx, args) => {
            const maybeFound = Option.fromUndefinedOr(input.records.find((record) => record.connection === args.connection));
            if (Option.isNone(maybeFound) || maybeFound.value.exportNull) return NULL;
            const record = maybeFound.value;
            const uses = Option.match(record.maybeUses, {
              onNone: () => ({}),
              onSome: (entries) => ({ uses: entries.map((entry) => ({ organization: entry.organization, reach: [...entry.reach] })) }),
            });
            return {
              organization: record.organization,
              system: record.system,
              account: { id: record.accountId, name: record.accountName },
              reach: [...record.reach],
              resources: [...record.resources],
              sealed: "never-read",
              ...uses,
            };
          },
        }),
      }),
    });
    const finderConfig = {
      organization: ORGANIZATION,
      mount: MOUNT,
      system: SYSTEM,
      maybeWorkerScopedPool: input.maybeWorkerScopedPool,
      components,
    };
    return await app.run((ctx) => findComputeConnectionsOfAccount(ctx, finderConfig, input.asked));
  };

  test("returns only active connections of this organization to the exact cloud account reaching the requested pool", async () => {
    const records: ReadonlyArray<MockConnectionRecord> = [
      // Active direct connection reaching all pools
      { ...BASE_CONNECTION, connection: "active-wildcard", reach: ["*"] },
      // Active direct connection reaching exact pool (case-insensitive)
      { ...BASE_CONNECTION, connection: "active-exact-pool", reach: ["other", "BUILDERS"] },
      // Active shared connection owned by a person's account whose use for THIS org reaches the pool
      {
        ...BASE_CONNECTION,
        connection: "shared-ok",
        organization: "account:person-1",
        reach: [],
        maybeUses: Option.some([
          { organization: "foreign-org", reach: ["other"] },
          { organization: ORGANIZATION, reach: [POOL] },
        ]),
      },
      // Excluded: disconnected (not in forOrganization)
      { ...BASE_CONNECTION, connection: "disconnected-list", visibleInForOrganization: false },
      // Excluded: disconnected between listing and exportSealed
      { ...BASE_CONNECTION, connection: "disconnected-export", exportNull: true },
      // Excluded: expired sign-in
      { ...BASE_CONNECTION, connection: "expired", statusTag: "SignInExpired" },
      // Excluded: incomplete setup
      { ...BASE_CONNECTION, connection: "setup-incomplete", statusTag: "SetupIncomplete" },
      // Excluded: different cloud account
      { ...BASE_CONNECTION, connection: "wrong-account", accountId: "acct-team-2" },
      // Excluded: different organization
      { ...BASE_CONNECTION, connection: "wrong-org", organization: "foreign-org" },
      // Excluded: shared connection owned by another organization (not account:*)
      {
        ...BASE_CONNECTION,
        connection: "shared-wrong-owner",
        organization: "foreign-org",
        reach: [],
        maybeUses: Option.some([{ organization: ORGANIZATION, reach: ["*"] }]),
      },
      // Excluded: shared connection whose reach for THIS org does not include the pool (even though another org has "*")
      {
        ...BASE_CONNECTION,
        connection: "shared-wrong-pool",
        organization: "account:person-2",
        reach: [],
        maybeUses: Option.some([
          { organization: "foreign-org", reach: ["*"] },
          { organization: ORGANIZATION, reach: ["other-pool"] },
        ]),
      },
      // Excluded: direct connection reaching a different pool
      { ...BASE_CONNECTION, connection: "wrong-pool", reach: ["other-pool"] },
      // Excluded: empty reach
      { ...BASE_CONNECTION, connection: "empty-reach", reach: [] },
      // Excluded: only filesystem enabled, not worker
      {
        ...BASE_CONNECTION,
        connection: "filesystem-only",
        resources: [{ provider: "compute", resourceType: "filesystem" }],
      },
      // Excluded: mismatched system
      { ...BASE_CONNECTION, connection: "wrong-system", system: "other-cloud" },
    ];

    const found = await runFinder({
      records,
      maybeWorkerScopedPool: Option.none(),
      asked: { account: ACCOUNT, pool: POOL },
      workerPermissions: ["run"],
    });
    expect(found).toEqual(["active-wildcard", "active-exact-pool", "shared-ok"]);
  });

  test("fails closed when deployment pool scope differs, inputs are malformed, or connector lacks worker run permission", async () => {
    const records: ReadonlyArray<MockConnectionRecord> = [{ ...BASE_CONNECTION, connection: "active-wildcard", reach: ["*"] }];
    const base: FindRunnerInput = {
      records,
      maybeWorkerScopedPool: Option.none(),
      asked: { account: ACCOUNT, pool: POOL },
      workerPermissions: ["run"],
    };
    expect(await runFinder({ ...base, maybeWorkerScopedPool: Option.some("other-pool") })).toEqual([]);
    expect(await runFinder({ ...base, maybeWorkerScopedPool: Option.some(POOL) })).toEqual(["active-wildcard"]);
    expect(await runFinder({ ...base, asked: { account: "", pool: POOL } })).toEqual([]);
    expect(await runFinder({ ...base, asked: { account: ACCOUNT, pool: "bad/pool" } })).toEqual([]);
    expect(await runFinder({ ...base, workerPermissions: ["administer"] })).toEqual([]);
  });
});

describe("stateless machine contract and legacy bound compatibility", () => {
  const startServer = (contract: ConnectorContract) => {
    const components: Record<string, object> = componentsGeneric();
    const installed: InstalledConnector = {
      ...PLAIN,
      mount: MOUNT,
      identity: { system: SYSTEM, name: "Cloud", reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
    };
    const launcher = computeLauncherFunctions({
      organization: ORGANIZATION,
      mount: MOUNT,
      module: "computeLauncher",
      workerModule: "workers",
      maybeWorkerScopedPool: Option.some(POOL),
      connector: contract,
      workflows: [workflow],
      connectors: { organization: ORGANIZATION, installed: [installed] },
      components,
    });
    const workflows = workflowFunctions({
      components,
      connectors: { organization: ORGANIZATION, installed: [installed] },
      workflows: [workflow],
      workflowNames: [workflow.name],
      workerModelResources: {},
      otherUses: [],
    });
    const compute = computeFunctions({
      mount: MOUNT,
      system: SYSTEM,
      components,
      launcherModule: "computeLauncher",
    });
    const http = httpRouter();
    http.route({ path: compute.workerReportPath, method: "POST", handler: compute.workerReport });

    const appSchema = defineSchema({
      ...computeLauncherTables,
      ...resourceTables,
      ...workerTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
    });
    const app = convexTest(appSchema, {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/computeLauncher.ts": () => Promise.resolve(launcher),
      "./convex/workflows.ts": () => Promise.resolve(workflows),
      "./convex/http.ts": () => Promise.resolve({ default: http }),
    });

    const component = app.registerComponent<ComponentApi>(workflow.name, platformSchema, platformModules);
    const records: Array<MockConnectionRecord> = [{ ...BASE_CONNECTION, connection: "primary" }];
    const machineCreates: Array<MachineCreateRecord> = [];
    const machineDestroys: Array<MachineDestroyCall> = [];
    const failingConnections = new Set<string>();
    const boundCalls: Array<string> = [];
    const legacyReports: Array<LegacyReportCall> = [];

    app.registerComponent(MOUNT, defineSchema({}), {
      "./connector/_generated/api.ts": () => Promise.resolve({}),
      "./connector/connection.ts": async () => ({
        types: queryGeneric({
          args: {},
          handler: () => [{ provider: "compute", type: "worker", permissions: ["run"] }],
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_ctx, args) => {
            const matching = records.filter((record) => record.visibleInForOrganization && record.organization === args.organization);
            return matching.map((record) => ({
              connection: record.connection,
              account: { id: record.accountId, name: record.accountName },
              expiresAt: NULL,
              resources: [...record.resources],
              status: { _tag: record.statusTag },
            }));
          },
        }),
        exportSealed: queryGeneric({
          args: { connection: v.string(), organization: v.string() },
          handler: (_ctx, args) => {
            const maybeFound = Option.fromUndefinedOr(records.find((record) => record.connection === args.connection));
            if (Option.isNone(maybeFound) || maybeFound.value.exportNull) return NULL;
            const record = maybeFound.value;
            return {
              organization: record.organization,
              system: record.system,
              account: { id: record.accountId, name: record.accountName },
              reach: [...record.reach],
              resources: [...record.resources],
              sealed: "fixture-sealed",
            };
          },
        }),
      }),
      "./connector/reports.ts": async () => ({
        report: actionGeneric({
          args: {
            worker: v.string(),
            secret: v.string(),
            exitCode: v.union(v.number(), v.null()),
            timedOut: v.boolean(),
            outputBase64: v.string(),
          },
          handler: (_ctx, args) => {
            legacyReports.push({ worker: args.worker, secret: args.secret });
            return { status: args.secret === "legacy-secret" ? "accepted" : "refused" };
          },
        }),
      }),
      "./connector/workers.ts": async () => ({
        createBound: actionGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string(), spec: v.record(v.string(), v.any()) },
          handler: (_ctx, args) => {
            const id = `${String(args.spec["pool"])}/${String(args.spec["name"])}`;
            boundCalls.push(`createBound:${args.connection}:${id}`);
            return { status: "ready", resource: { id, pool: args.id, state: "starting" } };
          },
        }),
        getBound: actionGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string(), worker: v.string() },
          handler: (_ctx, args) => {
            boundCalls.push(`getBound:${args.connection}:${args.worker}`);
            return { status: "found", resource: { id: args.worker, pool: args.id, state: "succeeded", exitCode: 0 } };
          },
        }),
        removeBound: actionGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string(), worker: v.string() },
          handler: (_ctx, args) => {
            boundCalls.push(`removeBound:${args.connection}:${args.worker}`);
            return { status: "removed" };
          },
        }),
        createMachine: actionGeneric({
          args: {
            connection: v.string(),
            organization: v.string(),
            id: v.string(),
            worker: v.string(),
            deployment: v.string(),
            spec: v.record(v.string(), v.any()),
          },
          handler: (_ctx, args) => {
            const report = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String, secret: Schema.String }))(args.spec["report"]);
            machineCreates.push({
              connection: args.connection,
              organization: args.organization,
              id: args.id,
              worker: args.worker,
              deployment: args.deployment,
              reportUrl: report.url,
              reportSecret: report.secret,
            });
            return {
              status: "created",
              account: ACCOUNT,
              machine: { id: args.worker, state: "starting", resources: 2, createdAt: Date.now() },
            };
          },
        }),
        getMachine: actionGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string(), worker: v.string(), deployment: v.string() },
          handler: (_ctx, args) => ({
            status: "found",
            account: ACCOUNT,
            machine: { id: args.worker, state: "running", resources: 2, createdAt: Date.now() },
          }),
        }),
        destroyMachine: actionGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string(), worker: v.string(), deployment: v.string() },
          handler: (_ctx, args) => {
            machineDestroys.push({ ...args });
            if (failingConnections.has(args.connection)) {
              return { status: "refused", reason: "connection disconnected" };
            }
            return { status: "gone" };
          },
        }),
        listMachines: actionGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string(), deployment: v.string() },
          handler: () => ({ status: "listed", machines: [] }),
        }),
      }),
    });

    const prepare = (activate = false) => app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization: ORGANIZATION, activate });
    const cancelWake = () => {
      return app.run(async (ctx) => {
        for (const schedule of await ctx.db.query("computeSchedules").withIndex("by_creation_time").take(16)) {
          await ctx.scheduler.cancel(schedule.job);
        }
      });
    };
    return {
      app,
      component,
      components,
      compute,
      records,
      machineCreates,
      machineDestroys,
      failingConnections,
      boundCalls,
      legacyReports,
      prepare,
      cancelWake,
    };
  };

  test("machine contract starts via createMachine, takes reports via launcherModule, and fails over destroyMachine to same-account connections", async () => {
    const server = startServer({ contract: "machine", system: SYSTEM });
    const restore = setEnvironment({
      CONVEX_SITE_URL: "https://acme.convex.site",
      CONVEX_CLOUD_URL: "https://acme.convex.cloud",
      JIVE_SESSION_SYNC_SECRET: crypto.randomUUID(),
    });
    try {
      await server.prepare();
      await server.app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), {
        workflow: workflow.name,
        resource: "machines",
        connection: `${MOUNT}:primary`,
        instance: POOL,
      });
      await server.app.mutation(server.component.workflows.register, { graph: workflow.graph });
      await server.app.mutation(server.component.tasks.create, { workflow: workflow.name, event: "arrive", fields: { item: "x" } });
      await server.prepare(true);

      await server.app.action(makeFunctionReference<"action">("computeLauncher:launch"), {});
      await server.app.finishAllScheduledFunctions(() => {});

      expect(server.boundCalls).toEqual([]);
      expect(server.machineCreates).toHaveLength(1);
      const created = Option.getOrThrow(Option.fromUndefinedOr(server.machineCreates[0]));
      expect(created.connection).toBe("primary");
      expect(created.id).toBe(POOL);
      expect(created.deployment).toBe("https://acme.convex.cloud");
      expect(created.reportUrl).toBe(`https://acme.convex.site${workerReportPath(SYSTEM)}`);

      // Transition the launch from `starting` to `running` via `getMachine` so `removed` settles immediately without waiting for `CREATE_SETTLE_MS`.
      await server.app.action(makeFunctionReference<"action">("computeLauncher:worker"), { worker: created.worker, operation: "refresh" });

      // Disconnect the starting connection and add sibling connections — only `backup-ok` is active, same-org, same-account, and reaches POOL.
      server.records.splice(
        0,
        server.records.length,
        { ...BASE_CONNECTION, connection: "primary", visibleInForOrganization: false, exportNull: true },
        { ...BASE_CONNECTION, connection: "wrong-account", accountId: "acct-other" },
        { ...BASE_CONNECTION, connection: "wrong-pool", reach: ["other-pool"] },
        { ...BASE_CONNECTION, connection: "expired", statusTag: "SignInExpired" },
        { ...BASE_CONNECTION, connection: "wrong-org", organization: "foreign-org" },
        { ...BASE_CONNECTION, connection: "backup-ok", reach: [POOL] },
      );
      server.failingConnections.add("primary");

      const reportPayload = JSON.stringify({
        worker: created.worker,
        secret: created.reportSecret,
        exitCode: 0,
        timedOut: false,
        outputBase64: btoa("machine finished cleanly"),
      });
      const accepted = await server.app.fetch(server.compute.workerReportPath, { method: "POST", body: reportPayload });
      expect(accepted.status).toBe(204);
      await server.app.finishAllScheduledFunctions(() => {});

      // Replaying the same report secret is refused once accepted.
      const replay = await server.app.fetch(server.compute.workerReportPath, { method: "POST", body: reportPayload });
      expect(replay.status).toBe(403);

      // Removal tried the original connection first, failed, then succeeded through `backup-ok` alone — never touching unauthorized connections.
      expect(server.machineDestroys.map((call) => call.connection)).toEqual(["primary", "backup-ok"]);
      const stored = await server.app.query(makeFunctionReference<"query">("computeLauncher:launched"), { worker: created.worker });
      expect(stored).toMatchObject({ state: "ended", result: "succeeded", exitCode: 0, account: ACCOUNT });
      expect(stored).toHaveProperty("machineGoneAt");
      expect(stored).toHaveProperty("outputFile");
    } finally {
      await server.cancelWake();
      restore();
    }
  });

  test("pre-upgrade bound launch rows still read, remove, and accept tag-only reports when the launcher runs on the machine contract", async () => {
    const server = startServer({ contract: "machine", system: SYSTEM });
    try {
      await server.prepare();
      await server.app.mutation(server.component.workflows.register, { graph: workflow.graph });
      await server.prepare(true);

      const getBoundRef = componentFunction<"action">(server.components, { mount: MOUNT, module: "workers", name: "getBound" });
      const removeBoundRef = componentFunction<"action">(server.components, { mount: MOUNT, module: "workers", name: "removeBound" });
      const getBound = await server.app.run(() => createFunctionHandle(getBoundRef));
      const removeBound = await server.app.run(() => createFunctionHandle(removeBoundRef));
      const legacyWorker = `${POOL}/pre-upgrade`;
      await server.app.run((ctx) => {
        return ctx.db.insert("computeLaunches", {
          workflow: workflow.name,
          holder: `workflow:${workflow.name}`,
          worker: legacyWorker,
          connection: "primary",
          resource: "machines",
          step: "compile",
          state: "running",
          assignment: {
            mount: MOUNT,
            module: "build/workflows",
            machine: {
              image: "fixture/worker:1",
              command: ["bun", "run-worker.ts"],
              cpus: 1,
              memoryGib: 1,
              network: { kind: "none" },
              timeoutSeconds: 600,
              filesystems: [],
            },
          },
          receipt: { organization: ORGANIZATION, pool: POOL, getBound, removeBound },
          startedAt: Date.now() - 1_000,
          deadline: Date.now() + 600_000,
        });
      });

      // Legacy report (no `/`) routes to connector's `reports:report`, not the launcher's `report`.
      const legacyReport = await server.app.fetch(server.compute.workerReportPath, {
        method: "POST",
        body: JSON.stringify({ worker: "legacy-tag-1", secret: "legacy-secret", exitCode: 0, timedOut: false, outputBase64: "" }),
      });
      expect(legacyReport.status).toBe(204);
      expect(server.legacyReports).toEqual([{ worker: "legacy-tag-1", secret: "legacy-secret" }]);

      // Refresh reads and removes the pre-upgrade launch via `getBound`/`removeBound`, never calling `destroyMachine`.
      await server.app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: workflow.name, refreshOnly: true });
      await server.app.finishAllScheduledFunctions(() => {});
      expect(server.boundCalls).toEqual([`getBound:primary:${legacyWorker}`, `removeBound:primary:${legacyWorker}`]);
      expect(server.machineDestroys).toEqual([]);
      const ended = await server.app.query(makeFunctionReference<"query">("computeLauncher:launched"), { worker: legacyWorker });
      expect(ended).toMatchObject({ state: "ended", result: "succeeded", exitCode: 0 });
    } finally {
      await server.cancelWake();
    }
  });

  test("a connector still on the bound contract continues starting machines via createBound and never calls createMachine", async () => {
    const server = startServer({ contract: "bound" });
    const restore = setEnvironment({
      CONVEX_SITE_URL: "https://acme.convex.site",
      CONVEX_CLOUD_URL: "https://acme.convex.cloud",
      JIVE_SESSION_SYNC_SECRET: crypto.randomUUID(),
    });
    try {
      await server.prepare();
      await server.app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), {
        workflow: workflow.name,
        resource: "machines",
        connection: `${MOUNT}:primary`,
        instance: POOL,
      });
      await server.app.mutation(server.component.workflows.register, { graph: workflow.graph });
      await server.app.mutation(server.component.tasks.create, { workflow: workflow.name, event: "arrive", fields: { item: "y" } });
      await server.prepare(true);

      await server.app.action(makeFunctionReference<"action">("computeLauncher:launch"), {});
      await server.app.finishAllScheduledFunctions(() => {});

      expect(server.machineCreates).toEqual([]);
      expect(server.boundCalls).toHaveLength(1);
      expect(Option.getOrThrow(Option.fromUndefinedOr(server.boundCalls[0]))).toStartWith(`createBound:primary:${POOL}/`);
    } finally {
      await server.cancelWake();
      restore();
    }
  });
});
