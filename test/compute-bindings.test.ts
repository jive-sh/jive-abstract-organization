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
import { Array, Cause, Effect, Exit, Option, Record, Result, Schema } from "effect";
import { computeLauncherFunctions } from "../app/compute/integration";
import { componentFunction } from "../app/connectors/component-function";
import { workflowFunctions } from "../app/workflows/functions";
import { workflowReferences } from "./workflow-references";
import { decodeOrganizationManifest } from "../src/deploy/manifest";
import { BoundResource, type InstalledConnectorName, type ManifestResources, resolveBindings } from "../src/deploy/named-resources";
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

/** The connectors the organization installs, as its build reads them from src/index.ts. */
const INSTALLED: ReadonlyArray<InstalledConnectorName> = [
  { mount: "gitHostGithub", system: "github" },
  { mount, system: "digitalocean" },
];
/** The bindings as the deploy sends them, or why it can't bind them. */
const resolved = (resources: ManifestResources, installed: ReadonlyArray<InstalledConnectorName> = INSTALLED) =>
  Result.map(resolveBindings(resources, installed), (bindings) => bindings.map((one) => Schema.encodeSync(BoundResource)(one)));
const sentBindings = (resources: ManifestResources) => {
  const answer = resolved(resources);
  if (Result.isFailure(answer)) throw new Error(answer.failure);
  return answer.success;
};
/** The share, as a named resource in the generic form (0.98.0), and a workflow's binding of it by name. */
const inputs = { name: "inputs", provider: "compute", resourceType: "filesystem", id: share.instance, connector: "digitalocean.owned" };
const byName = { ...project, name: "inputs" };
const failureOf = async (exit: Promise<Exit.Exit<unknown, unknown>>) => {
  const done = await exit;
  return Exit.isFailure(done) ? String(Cause.squash(done.cause)) : "decoded";
};

test("deployment resolves bindings by name and keeps direct bindings", async () => {
  const manifest = await Effect.runPromise(decode([inputs], [direct, byName]));
  expect(sentBindings(manifest.jive.organization)).toEqual([
    direct,
    { ...project, provider: "compute", type: "filesystem", connection, instance: share.instance },
  ]);
  for (const change of [{ name: "absent" }, { provider: "compute" }, { connection }, { grants: ["administer"] }]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode([inputs], [{ ...byName, ...change }])))).toBe(true);
  }
  const { connector: _, ...withoutConnector } = inputs;
  for (const [entries, bindings] of [
    [[inputs, inputs], []],
    [[{ ...inputs, id: " jive-compute-test/data" }], []],
    [[{ ...inputs, organization: "elsewhere" }], []],
    [[{ ...inputs, connector: "computeDigitalOcean:owned" }], []],
    // A resource a workflow binds names its connector: the deploy binds on that connection, never on a default.
    [[withoutConnector], [byName]],
  ] as const) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode([...entries], [...bindings])))).toBe(true);
  }
  // One resource of a workflow is bound once, whichever form each binding has.
  expect(Exit.isFailure(await Effect.runPromiseExit(decode([inputs], [direct, direct])))).toBe(true);
  expect(Exit.isFailure(await Effect.runPromiseExit(decode([inputs], [byName, { ...project, connection, instance: share.instance }])))).toBe(true);
});

test("a named resource's connector is the one installed connector of its system, and anything else names the choices", async () => {
  const manifest = await Effect.runPromise(
    decode([inputs, { ...inputs, name: "elsewhere", connector: "other.owned" }], [byName, { ...byName, resource: "more", name: "elsewhere" }]),
  );
  expect(resolved(manifest.jive.organization)).toEqual(
    Result.fail(
      "Workflow binding build.more: Connector other.owned names other, which no connector this organization installs connects to. Installed: github (mounted as gitHostGithub), digitalocean (mounted as computeDigitalOcean).",
    ),
  );
  const one = await Effect.runPromise(decode([inputs], [byName]));
  expect(resolved(one.jive.organization, [...INSTALLED, { mount: "computeOther", system: "digitalocean" }])).toEqual(
    Result.fail(
      "Workflow binding build.data: Connector digitalocean.owned names digitalocean, which several installed connectors connect to: digitalocean (mounted as computeDigitalOcean), digitalocean (mounted as computeOther). Install one connector for each system a resource is bound through.",
    ),
  );
  expect(resolved(one.jive.organization, [])).toEqual(
    Result.fail(
      "Workflow binding build.data: Connector digitalocean.owned names digitalocean, which no connector this organization installs connects to. Installed: none.",
    ),
  );
});

test("the organization manifest preserves a mount pin on either binding form, as any plain id the connector then checks", async () => {
  const expected = { ...project, connection, instance: share.instance, immutableId: shareA };
  const named = await Effect.runPromise(decode([inputs], [{ ...byName, immutableId: shareA }]));
  expect(sentBindings(named.jive.organization)).toEqual([{ ...expected, provider: "compute", type: "filesystem" }]);
  const written = await Effect.runPromise(decode([], [expected]));
  expect(sentBindings(written.jive.organization)).toEqual([expected]);
  const plain = await Effect.runPromise(decode([inputs], [{ ...byName, immutableId: "share-7" }]));
  expect(sentBindings(plain.jive.organization)).toEqual([{ ...expected, immutableId: "share-7", provider: "compute", type: "filesystem" }]);
  for (const immutableId of ["", " share-7", "share-7\n"]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(decode([inputs], [{ ...byName, immutableId }])))).toBe(true);
    expect(Exit.isFailure(await Effect.runPromiseExit(decode([], [{ ...expected, immutableId }])))).toBe(true);
  }
});

/** jive-sh/organization's manifest entries at ee94bc1, in the compute-only form 0.98.0 removed. */
const JIVE_SH_CONNECTION = "computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3";
const JIVE_SH_WORKFLOWS = ["computeCheck", "computeAlwaysCheck", "computeMountCheck", "computeMirrorCheck"];
const JIVE_SH_OLD = {
  namedResources: [
    { provider: "compute", name: "computeCheckWorkers", type: "worker", connection: JIVE_SH_CONNECTION, instance: "jive-compute-test" },
    { provider: "compute", name: "renovateWorkers", type: "worker", connection: JIVE_SH_CONNECTION, instance: "renovate" },
  ],
  resources: JIVE_SH_WORKFLOWS.map((workflow) => ({ workflow, resource: "machines", provider: "compute", name: "computeCheckWorkers", type: "worker" })),
};
/** The same entries in the generic form. */
const JIVE_SH_NEW = {
  namedResources: [
    {
      name: "computeCheckWorkers",
      provider: "compute",
      resourceType: "worker",
      id: "jive-compute-test",
      connector: "digitalocean.jd77bzafvry012w90k8majqqed8ke9j3",
    },
    { name: "renovateWorkers", provider: "compute", resourceType: "worker", id: "renovate", connector: "digitalocean.jd77bzafvry012w90k8majqqed8ke9j3" },
  ],
  resources: JIVE_SH_WORKFLOWS.map((workflow) => ({ workflow, resource: "machines", name: "computeCheckWorkers" })),
};
/**
 * What 0.97.0's deploy sent `workflows:bindResources` for JIVE_SH_OLD: each compute binding by name with its provider and
 * type, on the named resource's connection and instance (its resolveBindings at d509d67, src/deploy/named-resources.ts).
 * The server writes each workflow's rows and grants from these arguments alone.
 */
const JIVE_SH_SENT_BY_0_97 = JIVE_SH_WORKFLOWS.map((workflow) => ({
  workflow,
  resource: "machines",
  provider: "compute",
  type: "worker",
  connection: JIVE_SH_CONNECTION,
  instance: "jive-compute-test",
}));
const JIVE_SH_INSTALLED: ReadonlyArray<InstalledConnectorName> = [
  { mount: "gitHostGithub", system: "github" },
  { mount: "computeDigitalOcean", system: "digitalocean" },
  { mount: "packageRegistryNpm", system: "npm" },
];
const decodeOrganization = (entries: object) => decodeOrganizationManifest(JSON.stringify({ jive: { organization: { name: "jive-sh", ...entries } } }));

test("jive-sh/organization's entries in the generic form send exactly the bindings the compute-only form sent", async () => {
  const manifest = await Effect.runPromise(decodeOrganization(JIVE_SH_NEW));
  expect(resolved(manifest.jive.organization, JIVE_SH_INSTALLED)).toEqual(Result.succeed(JIVE_SH_SENT_BY_0_97));
});

test("a manifest in the compute-only form is refused, naming each entry in the generic form", async () => {
  expect(await failureOf(Effect.runPromiseExit(decodeOrganization(JIVE_SH_OLD)))).toContain(
    `namedResources entry "computeCheckWorkers" uses the compute-only form { name, provider, type, connection, instance }, which jive-abstract-organization 0.98.0 removed. Write it as {"name":"computeCheckWorkers","provider":"compute","resourceType":"worker","id":"jive-compute-test","connector":"<system>.jd77bzafvry012w90k8majqqed8ke9j3"}, where <system> is the system the connector mounted as computeDigitalOcean connects to (digitalocean for jive-connector-digitalocean).`,
  );
  expect(await failureOf(Effect.runPromiseExit(decodeOrganization({ ...JIVE_SH_NEW, resources: JIVE_SH_OLD.resources })))).toContain(
    'resources entry computeCheck.machines uses the compute-only form { workflow, resource, provider, name, type }, which jive-abstract-organization 0.98.0 removed. Write it as {"workflow":"computeCheck","resource":"machines","name":"computeCheckWorkers"}',
  );
  expect(await failureOf(Effect.runPromiseExit(decodeOrganization(JIVE_SH_NEW)))).toBe("decoded");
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
  createBound: componentFunction<"action">(components, { mount, module: "workers", name: "createBound" }),
  getBound: componentFunction<"action">(components, { mount, module: "workers", name: "getBound" }),
  removeBound: componentFunction<"action">(components, { mount, module: "workers", name: "removeBound" }),
};
const installation = {
  organization,
  mount,
  maybeWorkerScopedPool: Option.some("jive-compute-test"),
  connector: { contract: "bound" as const },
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
        schema: queryGeneric({
          args: {},
          handler: () => [
            {
              provider: "agentic",
              resourceTypes: [
                {
                  name: "generative-inference",
                  module: "inference",
                  requires: { create: "generate", get: "generate", list: "generate", update: "generate", remove: "generate" },
                  spec: { type: "object", value: {} },
                  operations: [{ name: "generate", requires: "generate", args: {}, idArguments: [] }],
                },
              ],
            },
          ],
        }),
        forOrganization: queryGeneric({
          args: { organization: v.string() },
          handler: (_, args) => (args.organization === organization ? [{ connection: "team" }] : []),
        }),
        allow: mutationGeneric({ args: { organization: v.string(), holder: v.string(), connection: v.string(), grants: v.any() }, handler: () => NULL }),
      }),
      "./connector/inference.ts": async () => ({
        capacity: queryGeneric({
          args: { connection: v.string(), organization: v.string(), id: v.string() },
          handler: (_, args) => ({
            available: capacity.available && args.id === "primary" && args.connection === "team" && args.organization === organization,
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
  const createdSpecs: Array<Readonly<Record<string, unknown>>> = [];
  const requireBound = (args: { connection: string; organization: string; id: string; owner: string }, worker: string, create = false) => {
    if (args.organization !== organization || args.owner !== "workflow:build" || args.id !== direct.instance || !worker.startsWith(args.id + "/")) {
      return false;
    }
    const ownerKey = JSON.stringify([args.connection, args.organization, args.owner]);
    if (create && !creators.has(worker)) creators.set(worker, ownerKey);
    return Option.contains(Option.fromUndefinedOr(creators.get(worker)), ownerKey);
  };
  const lookup = { connection: v.string(), organization: v.string(), id: v.string(), owner: v.string() };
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
      schema: queryGeneric({
        args: {},
        handler: () => [
          {
            provider: "compute",
            resourceTypes: [
              {
                name: "worker",
                module: "workers",
                requires: { create: "run", get: "run", list: "run", update: "run", remove: "run" },
                spec: { type: "object", value: {} },
                operations: [],
              },
              {
                name: "filesystem",
                module: "filesystems",
                requires: { create: "administer", get: "mount", list: "administer", update: "administer", remove: "administer" },
                spec: { type: "object", value: {} },
                operations: [],
              },
            ],
          },
        ],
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
          createdSpecs.push(args.spec);
          calls.push("create:" + args.connection + ":" + args.owner);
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
        args: { connection: v.string(), organization: v.string(), id: v.string() },
        handler: (_, args) => {
          calls.push("read:" + args.id);
          return { status: "missing" };
        },
      }),
      create: actionGeneric({
        args: { connection: v.string(), organization: v.string(), spec: v.any() },
        handler: (_, args) => {
          expect(args.spec).toEqual({ pool: "jive-compute-test", name: "data", ...share.create });
          calls.push("create:" + args.connection);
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
    workflows,
    grantsOn,
    account,
    accounts,
    calls,
    createdSpecs,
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

test("reading/removing a machine reads the launch row after rebind, while starting a new one requires current declaration and binding", async () => {
  const { app, prepare, definition, accounts, account, component } = fixture();
  await prepare();
  accounts.push({ ...account, connection: "replacement" });
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance, immutableId: shareA });
  await app.mutation(component.workflows.register, { graph: workflow.graph });
  await app.mutation(component.tasks.create, { workflow: "build", event: "arrive", fields: { item: "x" } });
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
  const mayReadOrRemove = async (operation: "getBound" | "removeBound") =>
    typeof (await app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), {
      workflow: "build",
      beforeWorkerAction: { launch, operation },
    })) === "string";
  const declared = structuredClone(workflow.graph);
  const compile = (change: (step: (typeof declared)["steps"][number]) => (typeof declared)["steps"][number]) => ({
    ...declared,
    steps: declared.steps.map((step) => (step.id === "compile" ? change(step) : step)),
  });
  // Existing launches keep their cleanup handles from the launch row regardless of declaration or rebind changes (7.0.0).
  expect(await mayReadOrRemove("getBound")).toBe(true);
  expect(await mayReadOrRemove("removeBound")).toBe(true);
  for (const graph of [
    compile((step) => ({ ...step, access: { services: [], resources: ["data"] } })),
    compile(({ machine: _machine, ...step }) => step),
    { ...declared, steps: declared.steps.filter(({ id }) => id !== "compile") },
    { ...declared, resources: { ...resourcesIn(declared), machines: { provider: "compute", type: "worker", permissions: [] } } },
  ]) {
    definition.graph = graph;
    expect(await mayReadOrRemove("getBound")).toBe(true);
    expect(await mayReadOrRemove("removeBound")).toBe(true);
    const claimed = await app.mutation(makeFunctionReference<"mutation">("computeLauncher:claim"), { workflow: "build", startsAfter: 0 });
    expect(claimed).toMatchObject({ started: [] });
  }
  definition.graph = declared;
  await app.mutation(bind, { ...direct, connection: mount + ":replacement" });
  expect(await mayReadOrRemove("getBound")).toBe(true);
  expect(await mayReadOrRemove("removeBound")).toBe(true);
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
  expect(grants).toEqual([]);
  const stored = await app.run((ctx) =>
    ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", direct.workflow).eq("resource", direct.resource))
      .take(256),
  );
  expect(stored).toMatchObject([direct]);
  expect(calls).toEqual([]);
});

test("registration rebuilds the exact workflow grants from the persisted share pin", async () => {
  const { app, definition, grants, prepare, calls } = fixture();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  const register = makeFunctionReference<"action">("workflows:register");
  const mount = { ...project, connection, instance: share.instance, immutableId: shareA };
  await prepare();
  await expect(app.mutation(bind, { ...direct, immutableId: shareA })).rejects.toThrow(
    "has no immutable id: its type has none and its provider pins none of the permissions it declares",
  );
  await expect(app.mutation(bind, { ...mount, immutableId: "1/../2" })).rejects.toThrow("is pinned to an immutable id that is no plain text");
  definition.graph = {
    ...definition.graph,
    resources: { ...resourcesIn(definition.graph), administration: { provider: "compute", type: "filesystem", permissions: ["administer"] } },
  };
  await expect(app.mutation(bind, { ...mount, resource: "administration" })).rejects.toThrow(
    "has no immutable id: its type has none and its provider pins none of the permissions it declares",
  );
  await app.mutation(bind, direct);
  await app.mutation(bind, mount);
  await app.mutation(bind, { ...project, connection, resource: "administration", instance: share.instance });
  await app.action(register, {});
  expect(grants).toEqual([]);
  const stored = await app.run((ctx) =>
    ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", project.workflow).eq("resource", project.resource))
      .take(256),
  );
  expect(stored).toMatchObject([mount]);
  await app.action(register, {});
  expect(grants).toEqual([]);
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
  ).rejects.toThrow("The installed connector does not support the filesystem mount pin.");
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
  expect(grants).toEqual([]);
  expect(await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toHaveLength(1);
  await app.mutation(bind, { ...sibling, immutableId: shareA });
  expect(grantsOn("owned")).toEqual(Option.none());
  expect(await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toMatchObject([
    { resource: project.resource, immutableId: shareA },
    { resource: "sibling", immutableId: shareA },
  ]);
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

test("workflows:provisionResource is removed in 7.0.0", () => {
  const { workflows } = fixture("otherCompute");
  expect("provisionResource" in workflows).toBe(false);
});

test("migration uses the stored account owner, preserves IDs, and keeps starts gated until registration succeeds", async () => {
  const { app, calls, grants, prepare, migration } = fixture();
  const isActive = async () =>
    Option.exists(Option.fromNullOr(await app.run((ctx) => ctx.db.query("computePreparation").withIndex("by_creation_time").unique())), (row) => row.active);
  const id = await app.run((ctx) =>
    ctx.db.insert("resourceBindings", { ...project, provider: "compute", type: "volume", connection, instance: share.instance }),
  );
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
  const { app, calls, createdSpecs, prepare, definition, grants, grantsOn, component, workerSessions } = fixture();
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
    await app.mutation(bind, { ...project, connection, instance: share.instance, immutableId: shareA });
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
    expect(createdSpecs).toMatchObject([{ filesystems: [{ filesystem: share.instance, path: "/data", readOnly: true, immutableId: shareA }] }]);
    expect(grants).toEqual(beforeLaunch);
    expect(grantsOn("owned")).toEqual(Option.none());
    expect(active).toMatchObject([{ step: "compile", workflow: "build", resource: "machines" }]);
    const current = identity(Option.getOrThrow(Option.fromUndefinedOr(workerSessions.get(launched.worker))));
    await enqueue("previous");
    expect(await current.mutation(take, { ...offer("prior"), worker: device })).toBeNull();
    await app.mutation(bind, { ...project, provider: "compute", type: "filesystem", connection, instance: "jive-compute-test/rebound", immutableId: shareB });
    expect(await current.mutation(take, offer("compile"))).toBeNull();
    await app.mutation(bind, { ...project, connection, instance: share.instance, immutableId: shareA });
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
    expect(grantsOn("owned")).toEqual(Option.none());
    const acquired: unknown = await current.mutation(take, offer("compile"));
    expect(acquired).toMatchObject({ workflow: "build", step: "compile" });
    const { run: acquiredRun } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.String }))(acquired);
    await app.mutation(bind, { ...project, connection, instance: "jive-compute-test/rebound", immutableId: shareB });
    await current.mutation(makeFunctionReference<"mutation">("workers:heartbeat"), { workflow: "build", run: acquiredRun, leaseMs: 60_000 });
    await current.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow: "build", run: acquiredRun, endState: "done" });
    await expect(legacy.mutation(take, offer("compile"))).rejects.toThrow();
  } finally {
    restore();
  }
});

for (const source of ["direct", "named", "unbind"] as const) {
  test(`rebind or unbind (${source}) still cleans up existing machines on their original connection and refuses legacy caller arguments`, async () => {
    const { app, calls, prepare, account, accounts, refusals, grants, grantsOn, creators } = fixture();
    await prepare();
    accounts.push({ ...account, connection: "replacement", account: { id: "team-two", name: "Second team" } });
    const bind = makeFunctionReference<"mutation">("workflows:bindResource");
    await app.mutation(bind, direct);
    await app.mutation(bind, { ...project, connection, instance: share.instance, immutableId: shareA });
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
    const builders = { name: "builders", provider: "compute", resourceType: "worker", id: direct.instance, connector: "digitalocean.replacement" };
    const manifest = await Effect.runPromise(decode([builders], [{ workflow: "build", resource: "machines", name: "builders" }]));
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
    expect(old()).toEqual(Option.none());
    for (const op of ["getBound", "removeBound"] as const) expect(typeof (await authorize(op))).toBe("string");
    await move();
    expect(old()).toEqual(Option.none());
    // In 7.0.0, cleanup reads the launch's own row so rebound/unbound workflows still clean up their original machines.
    for (const op of ["getBound", "removeBound"] as const) expect(typeof (await authorize(op))).toBe("string");
    await refresh();
    expect(calls).toEqual(["get:" + worker, "remove:" + worker]);
    expect(refusals).toEqual([]);
    const access = { id: direct.instance, organization, owner: holder, worker };
    for (const op of ["getBound", "removeBound"] as const) {
      expect(await app.action(workers[op], { ...access, connection: "replacement" })).toMatchObject({ status: "refused" });
    }
    // Mixed-version refusal: a 7.0.0 connector refuses legacy 6.x `{ caller }` calls at validation before running.
    const legacyCaller = { connection: "owned", caller: { organization, holder }, id: direct.instance };
    await expect(app.action(workers.createBound, { ...legacyCaller, spec: {} })).rejects.toThrow(/ArgumentValidationError|Validator error/);
    await expect(app.action(workers.getBound, { ...legacyCaller, worker })).rejects.toThrow(/ArgumentValidationError|Validator error/);
    await expect(app.action(workers.removeBound, { ...legacyCaller, worker })).rejects.toThrow(/ArgumentValidationError|Validator error/);
    const launches = () => app.run((ctx) => ctx.db.query("computeLaunches").withIndex("by_creation_time").take(256));
    expect(await launches()).toMatchObject([{ connection: "owned", state: "ended", result: "succeeded" }]);
    await app.mutation(bind, { ...project, connection: next, instance: share.instance });
    expect(grants).toEqual([]);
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
  expect(current()).toEqual(Option.none());
  expect(await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toMatchObject([
    { resource: "machines", instance: direct.instance },
    { resource: project.resource, instance },
  ]);
  await app.mutation(makeFunctionReference<"mutation">("workflows:unbindResource"), project);
  expect(current()).toEqual(Option.none());
  expect(await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toMatchObject([
    { resource: "machines", instance: direct.instance },
  ]);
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
  expect(current()).toEqual(Option.none());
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
      await app.mutation(bind, { ...filesystem, immutableId: shareA });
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
        if (change === "filesystem") await ctx.runMutation(bind, { ...project, connection, instance: "jive-compute-test/new", immutableId: shareB });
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
      expect(grantsOn("owned")).toEqual(Option.none());
      expect(await app.run((ctx) => ctx.db.query("resourceBindings").withIndex("by_creation_time").take(256))).toContainEqual(
        expect.objectContaining({
          resource: project.resource,
          instance: change === "filesystem" ? "jive-compute-test/new" : share.instance,
          immutableId: change === "share pin" || change === "filesystem" ? shareB : shareA,
        }),
      );
    } finally {
      restore();
    }
  });
}

test("a foreign active worker fences new machine starts while binding writes zero connector grants", async () => {
  const { app, grants, prepare } = fixture();
  const bind = makeFunctionReference<"mutation">("workflows:bindResource");
  await prepare();
  await app.mutation(bind, direct);
  await app.mutation(bind, { ...project, connection, instance: share.instance, immutableId: shareA });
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
  await app.mutation(bind, { ...project, connection, instance: "jive-compute-test/new", immutableId: shareB });
  expect(grants).toEqual(before);
  const binding = await app.run((ctx) =>
    ctx.db
      .query("resourceBindings")
      .withIndex("by_workflow_resource", (q) => q.eq("workflow", project.workflow).eq("resource", project.resource))
      .take(256),
  );
  expect(binding).toMatchObject([{ instance: "jive-compute-test/new", immutableId: shareB }]);
});
