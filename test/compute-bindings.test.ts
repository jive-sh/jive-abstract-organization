import { getWorkerSessionToken } from "../app/session-sync/crypto";
import { sessionSyncFunctions } from "../app/session-sync/functions";
import { authorizeWorkerSession } from "../app/workflows/person";
import {
  AgentRunner,
  TaskSchema,
  WORKER_ACCESS_DEFAULTS,
  Workflow,
  computeLauncherTables,
  findLiveLaunch,
  machineLaunchUses,
  resourceTables,
  spendingLimitTables,
  workerFunctions,
  workerTables,
  workflowAdmissionTables,
  type WorkflowGraph,
} from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { actionGeneric, componentsGeneric, createFunctionHandle, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Effect, Exit, Option, Record, Schema } from "effect";
import { computeLauncherFunctions } from "../app/compute/integration";
import { componentFunction } from "../app/connectors/component-function";
import { workflowFunctions } from "../app/workflows/functions";
import { workflowReferences } from "./workflow-references";
import { decodeOrganizationManifest } from "../src/deploy/manifest";
import { BoundResource, type ManifestResources, resolveBindings } from "../src/deploy/named-resources";
import { NULL } from "./callers";
import { PLAIN } from "./github-pipeline";
import { platformModules, platformSchema } from "./platform-component";

/** Sets variables of the server's environment, and answers how to put back what was there. */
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

const resourcesIn = (graph: WorkflowGraph) => Option.getOrElse(Option.fromUndefinedOr(graph.resources), () => ({}));

const organization = "org";
const mount = "computeDigitalOcean";
const grant = v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) });
const connection = mount + ":owned";
const target = { name: "inputs", provider: "compute", type: "filesystem" };
const share = { ...target, connection, instance: "jive-compute-test/data", create: { sizeGib: 100, region: "nyc3" } };
const poolGrant = { resourceType: "worker", instance: "jive-compute-test", permission: "run" };
const mountGrant = { resourceType: "filesystem", instance: share.instance, permission: "mount" };
const shareA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const shareB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const project = { workflow: "build", resource: "data" };
const direct = { workflow: "build", resource: "machines", connection, instance: "jive-compute-test" };
const decode = (namedResources: unknown[], resources: unknown[]) =>
  decodeOrganizationManifest(
    JSON.stringify({
      jive: { organization: { name: organization, namedResources, resources } },
    }),
  );

/** The bindings as the deploy sends them. */
const sentBindings = (resources: ManifestResources) => resolveBindings(resources).map((one) => Schema.encodeSync(BoundResource)(one));

test("deployment resolves exact names and keeps direct bindings", async () => {
  const manifest = await Effect.runPromise(decode([share], [direct, { ...project, ...target }]));
  expect(sentBindings(manifest.jive.organization)).toEqual([
    direct,
    {
      ...project,
      provider: "compute",
      type: "filesystem",
      connection,
      instance: share.instance,
    },
  ]);
  for (const change of [{ provider: "foreign" }, { type: "worker" }, { name: "absent" }, { connection, instance: "*" }, { grants: ["administer"] }]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode([share], [{ ...target, ...project, ...change }])))).toBe(true);
  }
  for (const entries of [
    [share, share],
    [{ ...share, instance: "*" }],
    [{ ...share, create: { ...share.create, path: "/x" } }],
    [{ ...share, type: "worker", instance: "jive-compute-test" }],
    [{ ...share, organization: "elsewhere" }],
  ]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode(entries, [])))).toBe(true);
  }
  // One resource of a workflow is bound once, whichever form each binding has.
  expect(Exit.isFailure(await Effect.runPromiseExit(decode([share], [direct, direct])))).toBe(true);
  expect(
    Exit.isFailure(
      await Effect.runPromiseExit(
        decode(
          [share],
          [
            { ...project, ...target },
            { ...project, connection, instance: share.instance },
          ],
        ),
      ),
    ),
  ).toBe(true);
});

test("the organization manifest preserves a mount pin on either binding form", async () => {
  const expected = { ...project, connection, instance: share.instance, immutableId: shareA };
  const { create: _, ...existing } = share;
  const named = await Effect.runPromise(decode([existing], [{ ...project, ...target, immutableId: shareA }]));
  expect(sentBindings(named.jive.organization)).toEqual([{ ...expected, provider: "compute", type: "filesystem" }]);
  const direct = await Effect.runPromise(decode([], [expected]));
  expect(sentBindings(direct.jive.organization)).toEqual([expected]);
});

test("pinned manifest bindings identify existing shares", async () => {
  const pinned = { ...project, immutableId: shareA };
  await expect(Effect.runPromise(decode([share], [{ ...pinned, ...target }]))).rejects.toThrow();
  await expect(Effect.runPromise(decode([share], [{ ...pinned, connection, instance: share.instance }]))).rejects.toThrow();
  await expect(Effect.runPromise(decode([], [{ ...pinned, connection, instance: share.instance, immutableId: shareA + "\n" }]))).rejects.toThrow();
});

test("a named binding pins its share by any plain id, as a direct binding does, and the connector checks it", async () => {
  const { create: _, ...existing } = share;
  const named = { ...project, ...target, immutableId: "share-7" };
  const manifest = await Effect.runPromise(decode([existing], [named]));
  expect(sentBindings(manifest.jive.organization)).toEqual([
    { ...project, provider: "compute", type: "filesystem", connection, instance: share.instance, immutableId: "share-7" },
  ]);
  for (const immutableId of ["", " share-7", "share-7\n"]) {
    await expect(Effect.runPromise(decode([existing], [{ ...named, immutableId }]))).rejects.toThrow();
  }
});

const workflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "build",
  budgets: { agents: 1, cpu: 1 },
  task: TaskSchema.make({ fields: Schema.Struct({ item: Schema.String }) }),
  endStates: ["done"],
  events: {
    arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    previous: { ...Workflow.EVENT_DEFAULTS, kind: "request" },
  },
  resources: {
    machines: { provider: "compute", type: "worker", permissions: ["run"] },
    data: { provider: "compute", type: "filesystem", permissions: ["mount"] },
  },
  steps: (step) => ({
    prior: step.code({
      ...Workflow.STEP_DEFAULTS,
      access: { ...Workflow.NO_ACCESS, resources: ["machines"] },
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
    compile: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      access: { ...Workflow.NO_ACCESS, resources: ["machines", "data"] },
      maybeMachine: Option.some({
        module: "build/workflows",
        most: 1,
        image: "fixture",
        command: ["test"],
        cpus: 1,
        memoryGib: 1,
        network: { kind: "none" },
        timeoutSeconds: 600,
        filesystems: [{ filesystem: "data", path: "/data", readOnly: true }],
      }),
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "previous" }, to: { step: "prior" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "prior", endState: "done" }, to: { end: "done" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "compile" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "compile", endState: "done" }, to: { end: "done" } },
  ],
});
const components: Record<string, object> = componentsGeneric();
const workers = {
  getBound: componentFunction<"action">(components, { mount, module: "workers", name: "getBound" }),
  removeBound: componentFunction<"action">(components, { mount, module: "workers", name: "removeBound" }),
};
const installation = {
  organization,
  mount,
  maybeWorkerScopedPool: Option.some("jive-compute-test"),
  module: "computeLauncher",
  workerModule: "workers",
  components,
  connectors: {
    organization,
    installed: [
      {
        ...PLAIN,
        mount,
        identity: { system: "digitalocean", name: "DigitalOcean", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } },
      },
    ],
  },
  workflows: [workflow],
};

function fixture(connectorMount = mount, withModel = false, system = "digitalocean") {
  const definition = { ...workflow, graph: structuredClone(workflow.graph) };
  const capacity = { available: true };
  const caller = v.object({ holder: v.string(), organization: v.string() });
  const model = { provider: "agentic", type: "generative-inference", permissions: ["generate"] };
  if (withModel) {
    definition.graph = {
      ...definition.graph,
      resources: { ...resourcesIn(definition.graph), model },
      steps: definition.graph.steps.map((step) =>
        Option.isNone(Option.fromUndefinedOr(step.machine))
          ? step
          : {
              ...step,
              kind: "agent" as const,
              access: { services: [AgentRunner.AgentRunner.key], resources: ["machines", "data", "model"] },
            },
      ),
    };
  }
  const input = {
    ...installation,
    workflows: [definition],
    mount: connectorMount,
    connectors: {
      organization,
      installed: installation.connectors.installed.map((one) => ({ ...one, mount: connectorMount, identity: { ...one.identity, system } })),
    },
  };
  if (withModel)
    input.connectors.installed.push({
      ...PLAIN,
      mount: "generator",
      identity: { system: "generator", name: "Generator", reach: "account" as const, passkeySites: [], signIn: { _tag: "NotOffered" as const } },
    });
  const launcher = computeLauncherFunctions(input);
  const workflows = workflowFunctions({ ...input, workflowNames: ["build"], workerModelResources: {}, otherUses: [] });
  const workers = workerFunctions({
    ...WORKER_ACCESS_DEFAULTS,
    maybeAuthorizeSession: Option.some(authorizeWorkerSession()),
    organization,
    module: "workers",
    maybeWorkerScopedPool: input.maybeWorkerScopedPool,
    requirePackageVersionFor: [],
    workflows: workflowReferences,
  });
  const app = convexTest(
    defineSchema({
      ...computeLauncherTables,
      ...resourceTables,
      ...workerTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
    }),
    {
      "./convex/workers.ts": async () => workers,
      "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization }),
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/computeLauncher.ts": async () => launcher,
      "./convex/workflows.ts": async () => workflows,
    },
  );
  const account = {
    connection: "owned",
    account: { id: "account", name: "Team" },
    expiresAt: NULL,
    resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })),
  };
  const component = app.registerComponent<ComponentApi>("build", platformSchema, platformModules);
  if (withModel)
    app.registerComponent("generator", defineSchema({}), {
      "./connector/_generated/api.ts": async () => ({}),
      "./connector/connection.ts": async () => ({
        types: queryGeneric({ args: {}, handler: () => [model] }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_, args) => (args.organization === organization ? [{ connection: "team" }] : []),
        }),
        allow: mutationGeneric({ args: { organization: v.string(), holder: v.string(), connection: v.string(), grants: v.any() }, handler: () => NULL }),
      }),
      "./connector/inference.ts": async () => ({
        capacity: queryGeneric({
          args: { connection: v.string(), caller, id: v.string() },
          handler: (_, args) => ({
            available:
              capacity.available &&
              args.id === "primary" &&
              args.connection === "team" &&
              args.caller.organization === organization &&
              args.caller.holder === "workflow:build",
          }),
        }),
      }),
    });
  const owners: Array<string> = [];
  const migration = { owner: organization, conflict: false, count: 0, owners };
  const calls: string[] = [];
  const grants: Array<{
    readonly connection: string;
    readonly organization: string;
    readonly holder: string;
    readonly grants: ReadonlyArray<Infer<typeof grant>>;
  }> = [];
  const accounts = [account];
  const permissions = { worker: ["run"], filesystem: ["mount", "administer"] };
  const refusals: string[] = [];
  const creators = new Map<string, string>();
  const workerSessions = new Map<string, string>();
  const requireBound = (args: { connection: string; caller: { holder: string; organization: string }; id: string }, worker: string, create = false) => {
    const maybeCurrent = Array.findLast(grants, (one) => one.connection === args.connection && one.holder === args.caller.holder);
    const isGranted = Option.exists(
      maybeCurrent,
      (current) =>
        current.organization === organization &&
        current.grants.some((one) => one.resourceType === "worker" && one.permission === "run" && one.instance === args.id),
    );
    if (
      args.caller.organization !== organization ||
      !isGranted ||
      args.caller.holder !== "workflow:build" ||
      args.id !== direct.instance ||
      !worker.startsWith(args.id + "/")
    ) {
      return false;
    }
    const owner = JSON.stringify([args.connection, args.caller.organization, args.caller.holder]);
    if (create && !creators.has(worker)) creators.set(worker, owner);
    return Option.contains(Option.fromUndefinedOr(creators.get(worker)), owner);
  };
  const lookup = { connection: v.string(), caller, id: v.string() };
  const resource = { id: "jive-compute-test/data", region: "nyc3", sizeGib: 100, state: "ready" };
  app.registerComponent(connectorMount, defineSchema({}), {
    "./connector/_generated/api.ts": async () => ({}),
    "./connector/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: () =>
          ["worker", "filesystem"].map((type) => ({
            provider: "compute",
            type,
            permissions: type === "worker" ? permissions.worker : permissions.filesystem,
          })),
      }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_, args) => (args.organization === organization ? accounts : []),
      }),
      exportSealed: queryGeneric({
        args: { connection: v.string(), organization: v.string() },
        handler: () => ({ system: "digitalocean", organization: migration.owner, uses: [{ organization }], sealed: "fixture-secret" }),
      }),
      migrateFilesystems: mutationGeneric({
        args: { connection: v.string(), organization: v.string() },
        handler: (_, args) => {
          if (migration.conflict || args.connection !== "owned" || args.organization !== migration.owner) throw new Error("mixed grants");
          migration.owners.push(args.organization);
          return migration.count++ ? { grants: 0, resources: 0 } : { grants: 1, resources: 1 };
        },
      }),
      allow: mutationGeneric({
        args: { organization: v.string(), holder: v.string(), connection: v.string(), grants: v.array(grant) },
        handler: (_, args) => {
          grants.push(args);
        },
      }),
    }),
    "./connector/workers.ts": async () => ({
      createBound: actionGeneric({
        args: { ...lookup, spec: v.record(v.string(), v.any()) },
        handler: (_, args) => {
          const id = `${String(args.spec["pool"])}/${String(args.spec["name"])}`;
          if (!requireBound(args, id, true)) return { status: "refused", reason: "unbound" };
          const environment = Schema.decodeUnknownSync(Schema.Struct({ JIVE_ORG_SESSION_TOKEN: Schema.String }))(args.spec["environment"]);
          workerSessions.set(id, environment.JIVE_ORG_SESSION_TOKEN);
          calls.push("create:" + args.connection + ":" + args.caller.holder);
          return { status: "ready", resource: { id, pool: args.id, state: "starting" } };
        },
      }),
      getBound: actionGeneric({
        args: { ...lookup, worker: v.string() },
        handler: (_, args) => {
          if (!requireBound(args, args.worker)) {
            refusals.push("get:" + args.connection + ":" + args.worker);
            return { status: "refused", reason: "revoked" };
          }
          calls.push("get:" + args.worker);
          return {
            status: "found",
            resource: { id: args.worker, pool: args.id, state: args.worker.endsWith("/legacy") ? "running" : "succeeded", exitCode: 0 },
          };
        },
      }),
      removeBound: actionGeneric({
        args: { ...lookup, worker: v.string() },
        handler: (_, args) => {
          if (!requireBound(args, args.worker)) {
            refusals.push("remove:" + args.connection + ":" + args.worker);
            return { status: "refused", reason: "revoked" };
          }
          calls.push("remove:" + args.worker);
          return { status: "removed" };
        },
      }),
    }),
    "./connector/filesystems.ts": async () => ({
      get: actionGeneric({
        args: lookup,
        handler: (_, args) => {
          calls.push("read:" + args.id);
          return calls.includes("provision:repository:42") ? { status: "found", resource } : { status: "missing" };
        },
      }),
      create: actionGeneric({
        args: { caller, connection: v.string(), spec: v.any() },
        handler: (_, args) => {
          expect(args.spec).toEqual({ pool: "jive-compute-test", name: "data", ...share.create });
          calls.push("provision:" + args.caller.holder);
          return { status: "ready", resource };
        },
      }),
    }),
  });
  const prepare = (activate = false) => app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization, activate });
  /** The last grants a workflow was given on one of the connections. */
  const grantsOn = (name: string) =>
    Option.map(
      Array.findLast(grants, (one) => one.connection === name && one.holder === "workflow:build"),
      (one) => one.grants,
    );
  return {
    app,
    component,
    grantsOn,
    account,
    accounts,
    calls,
    grants,
    migration,
    prepare,
    refusals,
    definition,
    permissions,
    capacity,
    creators,
    workerSessions,
  };
}

test("activation installs one platform wake even after a redeploy and an empty queue", async () => {
  const { app, calls, prepare, component } = fixture();
  const pending = () =>
    app.run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").withIndex("by_creation_time").take(256);
      return jobs.filter((job) => job.name === "computeLauncher:wake" && job.state.kind === "pending");
    });
  await prepare();
  expect(await pending()).toEqual([]);
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance });
  await app.mutation(component.workflows.register, { graph: workflow.graph });
  await prepare(true);
  await prepare(true);
  await app.finishAllScheduledFunctions(() => {});
  const first = Option.getOrThrow(Option.fromNullOr(await app.run((ctx) => ctx.db.query("computeSchedules").withIndex("by_creation_time").unique())));
  expect(first.module).toBe("computeLauncher");
  expect((await pending()).map((job) => job._id)).toEqual([first.job]);
  await prepare();
  await prepare(true);
  await app.finishAllScheduledFunctions(() => {});
  const jobs = await pending();
  expect(jobs).toEqual([expect.objectContaining({ _id: first.job, args: [{ generation: first.generation }] })]);
  expect(calls).toEqual([]);
  await app.run((ctx) => ctx.scheduler.cancel(first.job));
});

test("machines start only for the installation that was prepared and activated", async () => {
  const { app, prepare, component } = fixture();
  await prepare();
  await app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), direct);
  await app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), { ...project, connection, instance: share.instance });
  await app.mutation(component.workflows.register, { graph: workflow.graph });
  await prepare(true);
  const claim = () => app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: "build" });
  const change = (fields: object) =>
    app.run(async ({ db }) => {
      for (const { _id } of await db.query("computePreparation").withIndex("by_creation_time").take(256)) await db.patch(_id, fields);
    });
  const right = { organization, mount, active: true, workerScopedPool: Option.getOrThrow(installation.maybeWorkerScopedPool) };
  for (const wrong of [{ active: false }, { workerScopedPool: "other" }, { mount: "otherCompute" }, { organization: "foreign" }]) {
    await change({ ...right, ...wrong });
    await expect(claim()).rejects.toThrow("Compute deployment is not active");
  }
  await change(right);
  await claim();
});

test("a machine's worker is given the connector's functions only while its step still declares the machines and is bound to them", async () => {
  const { app, prepare, definition, accounts, account } = fixture();
  await prepare();
  accounts.push({ ...account, connection: "replacement" });
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance });
  await prepare(true);
  const machine = {
    image: "fixture",
    command: ["test"],
    cpus: 1,
    memoryGib: 1,
    network: { kind: "none" as const },
    timeoutSeconds: 600,
    filesystems: [{ filesystem: share.instance, path: "/data", readOnly: true }],
  };
  const launch = await app.run(async ({ db }) =>
    db.insert("computeLaunches", {
      workflow: "build",
      holder: "workflow:build",
      worker: "jive-compute-test/one",
      connection: "owned",
      resource: "machines",
      step: "compile",
      state: "running",
      assignment: { mount, module: "build/workflows", machine },
      receipt: {
        organization,
        pool: direct.instance,
        getBound: await createFunctionHandle(workers.getBound),
        removeBound: await createFunctionHandle(workers.removeBound),
      },
      startedAt: Date.now() - 1_000,
      deadline: Date.now() + 600_000,
    }),
  );
  const may = async () =>
    typeof (await app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), {
      workflow: "build",
      beforeWorkerAction: { launch, operation: "getBound" },
    })) === "string";
  const declared = structuredClone(workflow.graph);
  const compile = (change: (step: (typeof declared)["steps"][number]) => (typeof declared)["steps"][number]) => ({
    ...declared,
    steps: declared.steps.map((step) => (step.id === "compile" ? change(step) : step)),
  });
  expect(await may()).toBe(true);
  for (const graph of [
    compile((step) => ({ ...step, access: { services: [], resources: ["data"] } })),
    compile(({ machine: _machine, ...step }) => step),
    { ...declared, steps: declared.steps.filter(({ id }) => id !== "compile") },
    { ...declared, resources: { ...resourcesIn(declared), machines: { provider: "compute", type: "worker", permissions: [] } } },
  ]) {
    definition.graph = graph;
    expect(await may()).toBe(false);
  }
  definition.graph = declared;
  expect(await may()).toBe(true);
  await app.mutation(bind, { ...direct, connection: mount + ":replacement" });
  expect(await may()).toBe(false);
});

test("compute is made only for one installed connector of the organization", () => {
  for (const wrong of [
    { organization: "" },
    { mount: "otherCompute" },
    { connectors: { organization, installed: [...installation.connectors.installed, ...installation.connectors.installed] } },
    { connectors: { organization: "foreign", installed: installation.connectors.installed } },
  ]) {
    expect(() => computeLauncherFunctions({ ...installation, ...wrong })).toThrow("Compute requires one installed connector of this organization");
  }
});

test("a wrong organization, disabled type or wildcard cannot bind a pool", async () => {
  expect(() => computeLauncherFunctions({ ...installation, organization: "foreign" })).toThrow();
  const { app, account, grants, prepare, permissions } = fixture();
  await prepare();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  for (const change of [{ connection: mount + ":foreign" }, { instance: "*" }, { instance: "foreign" }, { provider: "compute", type: "filesystem" }]) {
    await expect(app.mutation(bind, { ...direct, ...change })).rejects.toThrow();
  }
  permissions.worker = [];
  await expect(app.mutation(bind, direct)).rejects.toThrow();
  permissions.worker = ["run"];
  permissions.filesystem = ["administer"];
  await expect(app.mutation(bind, { ...project, connection, instance: share.instance })).rejects.toThrow();
  account.resources.shift();
  await expect(app.mutation(bind, direct)).rejects.toThrow();
  expect(grants).toEqual([]);
});

test("an expired access token does not revoke an attached compute binding", async () => {
  const { app, account, grants, prepare, calls } = fixture();
  await prepare();
  account.expiresAt = 1;
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await app.mutation(bind, direct);
  expect(grants).toEqual([
    {
      connection: "owned",
      organization: installation.organization,
      holder: "workflow:build",
      grants: [{ resourceType: "worker", instance: direct.instance, permission: "run" }],
    },
  ]);
  expect(calls).toEqual([]);
});

test("registration rebuilds the exact workflow grants from the persisted share pin", async () => {
  const { app, definition, grants, prepare, calls } = fixture();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  const register = makeFunctionReference<"action">("workflows:register");
  const mount = { ...project, connection, instance: share.instance, immutableId: shareA };
  await prepare();
  await expect(app.mutation(bind, { ...direct, immutableId: shareA })).rejects.toThrow("declared DigitalOcean filesystem mount");
  await expect(app.mutation(bind, { ...mount, immutableId: "not-a-uuid" })).rejects.toThrow("share UUID");
  definition.graph = {
    ...definition.graph,
    resources: { ...resourcesIn(definition.graph), administration: { provider: "compute", type: "filesystem", permissions: ["administer"] } },
  };
  await expect(app.mutation(bind, { ...mount, resource: "administration" })).rejects.toThrow("declared DigitalOcean filesystem mount");
  await app.mutation(bind, direct);
  await app.mutation(bind, mount);
  await app.mutation(bind, { ...project, connection, resource: "administration", instance: share.instance });
  await app.action(register, {});
  const current = () => grants.slice(-1);
  const expected = {
    connection: "owned",
    organization,
    holder: "workflow:build",
    grants: [poolGrant, { ...mountGrant, immutableId: shareA }, { ...mountGrant, permission: "administer" }],
  };
  expect(current()).toEqual([expected]);
  const stored = await app.run((ctx) =>
    ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", project.workflow).eq("resource", project.resource))
      .take(256),
  );
  expect(stored).toMatchObject([mount]);
  await app.action(register, {});
  expect(current()).toEqual([expected]);
  expect(calls).toEqual([]);
});

test("a connector without verified DigitalOcean mount pin support refuses a pinned binding", async () => {
  const { app, grants, prepare } = fixture(mount, false, "other");
  await prepare();
  await expect(
    app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), {
      ...project,
      connection,
      instance: share.instance,
      immutableId: shareA,
    }),
  ).rejects.toThrow("declared DigitalOcean filesystem mount");
  expect(grants).toEqual([]);
});

test("another declaration cannot broaden the exact filesystem mount grant", async () => {
  const { app, definition, grants, grantsOn, prepare } = fixture();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await prepare();
  definition.graph = {
    ...definition.graph,
    resources: { ...resourcesIn(definition.graph), sibling: { provider: "compute", type: "filesystem", permissions: ["mount"] } },
  };
  const mount = { ...project, connection, instance: share.instance };
  const sibling = { ...mount, resource: "sibling" };
  await app.mutation(bind, { ...mount, immutableId: shareA });
  for (const pin of [{}, { immutableId: shareB }]) {
    await expect(app.mutation(bind, { ...sibling, ...pin })).rejects.toThrow("must agree on its immutable ID");
  }
  expect(grants).toHaveLength(1);
  expect(await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toHaveLength(1);
  await app.mutation(bind, { ...sibling, immutableId: shareA });
  expect(grantsOn("owned")).toEqual(
    Option.some([
      { ...mountGrant, immutableId: shareA },
      { ...mountGrant, immutableId: shareA },
    ]),
  );
});

test("a mounted share cannot act as the workflow's compute worker or read another share", async () => {
  const { app, calls, prepare, component } = fixture();
  await prepare();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance, provider: "compute", type: "filesystem" });
  await app.mutation(component.workflows.register, { graph: workflow.graph });
  await app.mutation(component.tasks.create, { workflow: "build", event: "arrive", fields: { item: "x" } });
  const active = Option.getOrThrow(
    Option.fromNullOr(
      await app.mutation(component.worker.take, {
        steps: [{ workflow: "build", step: "compile" }],
        worker: "managed",
        leaseMs: 60_000,
      }),
    ),
  );
  const call = makeFunctionReference<"action">("workflows:callResource");
  const run = { ...project, step: "compile", run: active.run };
  for (const operation of [
    { module: "workers", function: "create", args: { spec: {} } },
    { module: "workers", function: "createBound", args: { id: direct.instance, spec: {} } },
    { module: "filesystems", function: "get", args: { id: "jive-compute-test/other" } },
  ]) {
    expect(await app.action(call, { ...run, ...operation })).toMatchObject({ status: "refused" });
  }
  expect(calls).toEqual([]);
  expect(await app.action(call, { ...run, module: "filesystems", function: "get" })).toEqual({ status: "missing" });
  expect(calls).toEqual(["read:" + share.instance]);
});

test("the platform receives no check action and a workflow cannot acquire an undeclared run permission", async () => {
  expect(Object.keys(computeLauncherFunctions(installation))).not.toContain("check");
  const { app, grants, prepare, definition } = fixture();
  await prepare();
  definition.graph = {
    ...definition.graph,
    resources: {
      ...resourcesIn(definition.graph),
      machines: { provider: "compute", type: "worker" },
    },
  };
  await expect(app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), direct)).rejects.toThrow();
  expect(grants).toEqual([]);
});

test("legacy rows retain their scope, expiry and history without a second launch table", async () => {
  const { app } = fixture();
  const worker = "jive-compute-test/legacy";
  const device = "compute:" + worker;
  await app.run(async (ctx) => {
    const id = await ctx.db.insert("computeLaunches", {
      worker,
      connection: "owned",
      holder: "workflow:build",
      workflow: "build",
      resource: "machines",
      state: "running",
      startedAt: Date.now(),
      deadline: Date.now() + 60_000,
    });
    expect(Option.isSome(await findLiveLaunch(ctx.db, device, ["build"]))).toBe(true);
    expect(await findLiveLaunch(ctx.db, device, ["other"])).toEqual(Option.none());
    expect(await findLiveLaunch(ctx.db, device, ["build", "other"])).toEqual(Option.none());
    await ctx.db.patch(id, { deadline: Date.now() - 1 });
    expect(await findLiveLaunch(ctx.db, device, ["build"])).toEqual(Option.none());
    await ctx.db.patch(id, { state: "ended", deadline: Date.now() + 60_000, result: "failed", endedAt: 123, exitCode: 1 });
    expect(await findLiveLaunch(ctx.db, device, ["build"])).toEqual(Option.none());
    expect(await machineLaunchUses.findLatest(ctx, { workflow: "build", resource: "machines" })).toMatchObject(
      Option.some({ by: "machine", name: worker, at: 123 }),
    );
  });
});

test("deployment creates only a missing filesystem under the source repository grant and preserves an existing instance", async () => {
  const { app, calls, grants, prepare } = fixture("otherCompute");
  await prepare();
  const env = { ORGANIZATION_SOURCE_REPOSITORY: "org/repo", ORGANIZATION_SOURCE_REPOSITORY_ID: "42", ORGANIZATION_GITHUB_OWNER_ID: "9" };
  const restore = setEnvironment(env);
  try {
    const action = makeFunctionReference<"action">("workflows:provisionResource");
    const args = { organization, repository: "42", connection: "otherCompute:owned", instance: share.instance, ...share.create };
    await expect(app.action(action, { ...args, repository: "7" })).rejects.toThrow();
    await expect(app.action(action, { ...args, connection: mount + ":foreign" })).rejects.toThrow();
    expect(calls).toEqual([]);
    await app.action(action, args);
    await app.action(action, args);
    await expect(app.action(action, { ...args, region: "elsewhere" })).rejects.toThrow();
    expect(calls).toEqual(["read:jive-compute-test/data", "provision:repository:42", "read:jive-compute-test/data", "read:jive-compute-test/data"]);
    expect(grants).toEqual([]);
  } finally {
    restore();
  }
});

test("migration uses the stored account owner, preserves IDs, and keeps starts gated until registration succeeds", async () => {
  const { app, calls, grants, prepare, migration } = fixture();
  const isActive = async () =>
    Option.exists(Option.fromNullOr(await app.run((ctx) => ctx.db.query("computePreparation").withIndex("by_creation_time").unique())), (row) => row.active);
  const id = await app.run((ctx) =>
    ctx.db.insert("resourceBindings", { ...project, provider: "compute", type: "volume", connection, instance: share.instance }),
  );
  for (const request of [
    { connection, instance: "other/data" },
    { connection: "otherCompute:owned", instance: share.instance },
  ]) {
    await expect(app.mutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization, provision: [request] })).rejects.toThrow();
  }
  migration.owner = "account:admin";
  migration.conflict = true;
  await expect(prepare()).rejects.toThrow();
  expect(await isActive()).toBe(false);
  const findStored = async () => Option.fromNullOr(await app.run((ctx) => ctx.db.get(id)));
  expect(await findStored()).toMatchObject(Option.some({ type: "volume" }));
  migration.conflict = false;
  expect(await prepare()).toEqual({ grants: 1, resources: 1 });
  expect(await prepare()).toEqual({ grants: 0, resources: 0 });
  expect(migration.owners).toEqual(["account:admin", "account:admin"]);
  expect(await findStored()).toMatchObject(Option.some({ connection, instance: share.instance, type: "filesystem" }));
  expect(await isActive()).toBe(false);
  expect(calls).toEqual([]);
  expect(grants).toEqual([]);
});

test("launches without a receipt cannot authenticate and must drain before the next worker starts", async () => {
  const { app, calls, prepare, definition, grants, grantsOn, component, workerSessions } = fixture();
  const environment = {
    CONVEX_SITE_URL: "https://fixture.convex.site",
    CONVEX_CLOUD_URL: "https://fixture.convex.cloud",
    JIVE_SESSION_SYNC_SECRET: crypto.randomUUID(),
  };
  const restore = setEnvironment(environment);
  try {
    await prepare();
    const bind = makeFunctionReference<"mutation">("workflows:bindResource");
    await app.mutation(bind, direct);
    await app.mutation(bind, { ...project, connection, instance: share.instance });
    await app.mutation(component.workflows.register, { graph: workflow.graph });
    const enqueue = (event: string) =>
      app.mutation(component.tasks.create, {
        workflow: "build",
        event,
        fields: { item: event },
      });
    const identity = (sessionToken: string) => ({
      mutation: (ref: ReturnType<typeof makeFunctionReference<"mutation">>, args: object) => app.mutation(ref, { ...args, sessionToken }),
    });
    const old = "jive-compute-test/legacy";
    const device = "compute:" + old;
    const deadline = Date.now() + 600_000;
    const legacy = identity(await getWorkerSessionToken({ organization, worker: old, workflow: "build", expiresAt: deadline }));
    const take = makeFunctionReference<"mutation">("workers:take");
    const offer = (step: string) => ({ steps: [{ workflow: "build", step }], leaseMs: 60_000 });
    await enqueue("previous");
    const prior = Option.getOrThrow(Option.fromNullOr(await app.mutation(component.worker.take, { ...offer("prior"), worker: device })));
    await app.run(async (ctx) => {
      await ctx.db.insert("workerRuns", { run: prior.run, workflow: "build", device, step: "prior", task: prior.task.id, takenAt: Date.now() });
      await ctx.db.insert("computeLaunches", {
        worker: old,
        holder: "workflow:build",
        workflow: "build",
        resource: "machines",
        state: "running",
        startedAt: Date.now(),
        deadline,
        connection: "owned",
      });
    });
    const turn = async () => {
      await app.action(makeFunctionReference<"action">("computeLauncher:launch"), {});
      await app.finishAllScheduledFunctions(() => {});
    };
    const beforeLaunch = [...grants];
    await enqueue("arrive");
    await turn();
    expect(calls.some((one) => one.startsWith("create:"))).toBe(false);
    await prepare(true);
    await turn();
    expect(calls).not.toContain("remove:" + old);
    await expect(legacy.mutation(take, offer("compile"))).rejects.toThrow();
    const run = { workflow: "build", run: prior.run };
    await expect(legacy.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { ...run, leaseMs: 60_000 })).rejects.toThrow();
    await expect(legacy.mutation(makeFunctionReference<"mutation">("workers:complete"), { ...run, endState: "done" })).rejects.toThrow();
    await turn();
    expect(calls).toEqual([]);
    await expect(app.mutation(bind, { ...project, connection, instance: "jive-compute-test/rebound" })).rejects.toThrow();
    // Simulate the old installation completing its run and confirming removal before cutover.
    await app.mutation(component.worker.complete, { ...run, endState: "done" });
    await app.run(async (ctx) => {
      const row = Option.getOrThrow(
        Option.fromNullOr(
          await ctx.db
            .query("computeLaunches")
            .withIndex("by_worker", (q) => q.eq("worker", old))
            .unique(),
        ),
      );
      await ctx.db.patch(row._id, { state: "ended", endedAt: Date.now(), result: "removed" });
    });
    await turn();
    const active = await app.run(async (ctx) =>
      (await ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256)).filter((row) => row.state !== "ended"),
    );
    const [launched] = Schema.decodeUnknownSync(Schema.Tuple([Schema.Struct({ worker: Schema.String, deadline: Schema.Number })]))(active);
    expect(calls).toContain("create:owned:workflow:build");
    expect(grants).toEqual(beforeLaunch);
    expect(grantsOn("owned")).toEqual(Option.some([poolGrant, mountGrant]));
    expect(active).toMatchObject([{ step: "compile", workflow: "build", resource: "machines" }]);
    const current = identity(Option.getOrThrow(Option.fromUndefinedOr(workerSessions.get(launched.worker))));
    await enqueue("previous");
    expect(await current.mutation(take, { ...offer("prior"), worker: device })).toBeNull();
    await app.mutation(bind, { ...project, provider: "compute", type: "filesystem", connection, instance: "jive-compute-test/rebound" });
    expect(await current.mutation(take, offer("compile"))).toBeNull();
    await app.mutation(bind, { ...project, connection, instance: share.instance });
    const changed = {
      ...workflow.graph,
      steps: workflow.graph.steps.map((step) =>
        Option.match(Option.fromUndefinedOr(step.machine), {
          onNone: () => step,
          onSome: (machine) => ({ ...step, machine: { ...machine, image: "different-image" } }),
        }),
      ),
    };
    definition.graph = changed;
    await app.mutation(component.workflows.register, { graph: changed });
    expect(await current.mutation(take, offer("compile"))).toBeNull();
    definition.graph = workflow.graph;
    await app.action(makeFunctionReference<"action">("workflows:register"), {});
    expect(grantsOn("owned")).toEqual(Option.some([poolGrant, mountGrant]));
    const acquired: unknown = await current.mutation(take, offer("compile"));
    expect(acquired).toMatchObject({ workflow: "build", step: "compile" });
    const { run: acquiredRun } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(acquired);
    await app.mutation(bind, { ...project, connection, instance: "jive-compute-test/rebound" });
    await current.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { workflow: "build", run: acquiredRun, leaseMs: 60_000 });
    await current.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow: "build", run: acquiredRun, endState: "done" });
    await expect(legacy.mutation(take, offer("compile"))).rejects.toThrow();
  } finally {
    restore();
  }
});

for (const source of ["direct", "named", "unbind"] as const) {
  test(`revoking the last run grant (${source}) leaves cleanup with the original provider`, async () => {
    const { app, calls, prepare, account, accounts, refusals, grants, grantsOn, creators } = fixture();
    await prepare();
    accounts.push({ ...account, connection: "replacement", account: { id: "team-two", name: "Second team" } });
    const bind = makeFunctionReference<"mutation">("workflows:bindResource");
    await app.mutation(bind, direct);
    await app.mutation(bind, { ...project, connection, instance: share.instance });
    const holder = "workflow:build";
    const worker = "jive-compute-test/old";
    creators.set(worker, JSON.stringify(["owned", organization, holder]));
    await prepare(true);
    const launch = await app.run(async (ctx) =>
      ctx.db.insert("computeLaunches", {
        workflow: "build",
        holder,
        worker,
        connection: "owned",
        resource: "machines",
        step: "compile",
        state: "running",
        assignment: {
          mount,
          module: "build/workflows",
          machine: {
            image: "fixture",
            command: ["test"],
            cpus: 1,
            memoryGib: 1,
            network: { kind: "none" },
            timeoutSeconds: 600,
            filesystems: [{ filesystem: share.instance, path: "/data", readOnly: true }],
          },
        },
        receipt: {
          organization,
          pool: direct.instance,
          getBound: await createFunctionHandle(workers.getBound),
          removeBound: await createFunctionHandle(workers.removeBound),
        },
        startedAt: Date.now() - 1_000,
        deadline: Date.now() + 600_000,
      }),
    );
    const authorize = (operation: "getBound" | "removeBound") =>
      app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: "build", beforeWorkerAction: { launch, operation } });
    const next = mount + ":replacement";
    const target = { provider: "compute", type: "worker", name: "builders" };
    const manifest = await Effect.runPromise(
      decode([{ ...target, connection: next, instance: direct.instance }], [{ ...target, workflow: "build", resource: "machines" }]),
    );
    const named = Option.getOrThrow(Array.head(sentBindings(manifest.jive.organization)));
    const move = () =>
      source === "unbind"
        ? app.mutation(makeFunctionReference<"mutation">("workflows:unbindResource"), { workflow: "build", resource: "machines" })
        : app.mutation(bind, source === "direct" ? { ...direct, connection: next } : named);
    const old = () => grantsOn("owned");
    const refresh = async () => {
      await app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: "build", refreshOnly: true });
      await app.finishAllScheduledFunctions(() => {});
    };
    expect(old()).toEqual(Option.some([poolGrant, mountGrant]));
    for (const op of ["getBound", "removeBound"] as const) expect(typeof (await authorize(op))).toBe("string");
    await move();
    expect(old()).toEqual(Option.some([mountGrant]));
    for (const op of ["getBound", "removeBound"] as const) expect(await authorize(op)).toBeNull();
    await refresh();
    // The platform stops at the binding check. Even a direct connector call must independently refuse.
    expect(refusals).toEqual([]);
    expect(calls).toEqual([]);
    const access = { id: direct.instance, caller: { organization, holder }, worker };
    for (const connection of ["owned", "replacement"]) {
      for (const op of ["getBound", "removeBound"] as const) {
        expect(await app.action(workers[op], { ...access, connection })).toMatchObject({ status: "refused" });
      }
    }
    expect(calls).toEqual([]);
    const launches = () => app.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256));
    expect(await launches()).toMatchObject([
      {
        connection: "owned",
        state: "running",
        draining: true,
        cleanupUnconfirmed: true,
        receipt: { organization, pool: direct.instance },
      },
    ]);
    await app.run((ctx) => ctx.db.patch(launch, { deadline: Date.now() - 1 }));
    await refresh();
    expect(await launches()).toMatchObject([{ state: "ended", cleanupUnconfirmed: true, result: "expired with connector cleanup unconfirmed" }]);
    expect(calls).toEqual([]);
    await app.mutation(bind, { ...project, connection: next, instance: share.instance });
    expect(old()).toEqual(Option.some([]));
    expect(
      grants
        .flatMap((one) => one.grants)
        .filter((grant) => grant.resourceType === "worker")
        .every((one) => one.instance === direct.instance && one.permission === "run"),
    ).toBe(true);
  });
}

test("a worker binding never keeps a revoked filesystem grant alive on the same connection", async () => {
  const { app, grantsOn, prepare, definition } = fixture();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await prepare();
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance });
  const worker = "jive-compute-test/active";
  await app.run(async (ctx) => {
    const row = {
      worker,
      workflow: "build",
      resource: "machines",
      holder: "workflow:build",
      connection: "owned",
      startedAt: Date.now() - 10_000,
      deadline: Date.now() + 60_000,
    };
    await ctx.db.insert("computeLaunches", {
      ...row,
      state: "running",
      draining: true,
      receipt: {
        organization,
        pool: direct.instance,
        getBound: "fixture-get",
        removeBound: "fixture-remove",
      },
    });
    await ctx.db.insert("computeLaunches", {
      ...row,
      worker: "jive-compute-test/recent",
      state: "ended",
      result: "succeeded",
    });
  });
  const current = () => grantsOn("owned");
  const instance = "jive-compute-test/rebound";
  await app.mutation(bind, { ...project, connection, instance, provider: "compute", type: "filesystem" });
  expect(current()).toEqual(Option.some([poolGrant, { resourceType: "filesystem", instance, permission: "mount" }]));
  await app.mutation(makeFunctionReference<"mutation">("workflows:unbindResource"), project);
  expect(current()).toEqual(Option.some([poolGrant]));
  await app.mutation(bind, { ...project, connection, instance: share.instance });
  definition.graph = {
    ...definition.graph,
    resources: { machines: { provider: "compute", type: "worker", permissions: ["run"] } },
    steps: definition.graph.steps.map((step) =>
      Option.isNone(Option.fromUndefinedOr(step.machine))
        ? step
        : {
            ...step,
            access: { services: [], resources: ["machines"] },
            machine: { ...Option.getOrThrow(Option.fromUndefinedOr(step.machine)), filesystems: [] },
          },
    ),
  };
  await app.action(makeFunctionReference<"action">("workflows:register"), {});
  expect(current()).toEqual(Option.some([poolGrant]));
});

for (const change of ["activation", "model", "filesystem", "share pin"] as const) {
  test(`the scheduled action checks current ${change} before provider create without acquiring a model`, async () => {
    const { app, calls, prepare, definition, capacity, grantsOn, component } = fixture(mount, true);
    const bind = makeFunctionReference<"mutation">("workflows:bindResource");
    const claim = makeFunctionReference<"mutation">("computeLauncher:claim");
    const environment = {
      CONVEX_SITE_URL: "https://fixture.convex.site",
      CONVEX_CLOUD_URL: "https://fixture.convex.cloud",
      JIVE_SESSION_SYNC_SECRET: crypto.randomUUID(),
    };
    const restore = setEnvironment(environment);
    try {
      await prepare();
      await app.mutation(bind, direct);
      const filesystem = { ...project, connection, instance: share.instance };
      await app.mutation(bind, { ...filesystem, ...(change === "share pin" ? { immutableId: shareA } : {}) });
      await app.mutation(bind, { workflow: "build", resource: "model", connection: "generator:team", instance: "primary" });
      await app.mutation(component.workflows.register, { graph: definition.graph });
      await app.mutation(component.tasks.create, { workflow: "build", event: "arrive", fields: { item: "input" } });
      await prepare(true);
      capacity.available = false;
      const reserve = { workflow: "build", startsAfter: 0 };
      expect(await app.mutation(claim, reserve)).toMatchObject({ started: [] });
      capacity.available = true;
      // Commit the change with the reservation so the scheduled action can never race the fixture.
      const worker = await app.run(async (ctx) => {
        const {
          started: [only],
        } = Schema.decodeUnknownSync(Schema.Struct({ started: Schema.Tuple([Schema.String]) }))(await ctx.runMutation(claim, reserve));
        if (change === "model") capacity.available = false;
        if (change === "activation") await ctx.runMutation(makeFunctionReference<"mutation">("computeLauncher:prepare"), { organization });
        if (change === "filesystem") await ctx.runMutation(bind, { ...project, connection, instance: "jive-compute-test/new" });
        if (change === "share pin") await ctx.runMutation(bind, { ...filesystem, immutableId: shareB });
        return only;
      });
      await app.finishAllScheduledFunctions(() => {});
      expect(calls).toEqual([]);
      expect(await app.query(makeFunctionReference<"query">("computeLauncher:launched"), { worker })).toMatchObject({
        state: "ended",
        result: "not started: assignment unavailable",
      });
      expect(await app.run((ctx) => ctx.db.query("modelRunClaims").withIndex("by_creation_time").take(256))).toEqual([]);
      expect(grantsOn("owned")).toEqual(
        Option.some([
          poolGrant,
          {
            ...mountGrant,
            instance: change === "filesystem" ? "jive-compute-test/new" : share.instance,
            ...(change === "share pin" ? { immutableId: shareB } : {}),
          },
        ]),
      );
    } finally {
      restore();
    }
  });
}

test("a foreign active worker blocks replacement instead of losing its cleanup grant or gaining a local grant", async () => {
  const { app, grants, prepare } = fixture();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await prepare();
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance });
  const before = [...grants];
  await app.run((ctx) =>
    ctx.db.insert("computeLaunches", {
      worker: "foreign/retained",
      workflow: "build",
      holder: "workflow:build",
      resource: "machines",
      connection: "owned",
      state: "running",
      startedAt: Date.now(),
      deadline: Date.now() + 60_000,
    }),
  );
  await expect(app.mutation(bind, { ...project, connection, instance: "jive-compute-test/new" })).rejects.toThrow();
  expect(grants).toEqual(before);
  const binding = await app.run((ctx) =>
    ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", project.workflow).eq("resource", project.resource))
      .take(256),
  );
  expect(binding).toMatchObject([{ instance: share.instance }]);
});
