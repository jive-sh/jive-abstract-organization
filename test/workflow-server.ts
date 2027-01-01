import {
  AgentRunner,
  TaskSchema,
  Workflow,
  computeLauncherTables,
  machineLaunchUses,
  resourceTables,
  spendingLimitTables,
  workflowAdmissionTables,
  type OrganizationWorkflow,
  type WorkflowGraph,
} from "@jive-sh/workflow-platform";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { ConvexError, type PropertyValidators } from "convex/values";
import { Array, Option, Record, Schema } from "effect";
import type { InstalledConnector } from "../app/connectors/inventory";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { workflowFunctions } from "../app/workflows/functions";
import { NULL, ORGANIZATION, owner } from "./callers";
import { PLAIN } from "./github-pipeline";
import { isTestSyncedCaller, seedSyncedCallerToken } from "./synced-session-fixture";

/**
 * An organization's server over two workflows and three connectors that are made here: they answer what a test says, and
 * every call that would change something at one of them is recorded. `review` depends on resources; `tally` on none.
 */
const step = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;
export const review = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "review",
  maybePackage: Option.some({ name: "review-workflow", version: "1.0.0" }),
  task: TaskSchema.make({ fields: Schema.Struct({}) }),
  endStates: ["done"],
  budgets: { agents: 1, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (steps) => ({ write: steps.code(step), check: steps.code(step) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "write" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "write", endState: "done" }, to: { step: "check" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "check", endState: "done" }, to: { end: "done" } },
  ],
});
export const tally = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "tally",
  task: TaskSchema.make({ fields: Schema.Struct({ name: Schema.String }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (steps) => ({ count: steps.code(step) }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "count" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "count", endState: "done" }, to: { end: "done" } },
  ],
});

type Resources = Readonly<Record<string, { readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>>;
export const RESOURCES: Resources = {
  machines: { provider: "compute", type: "worker", permissions: ["run"] },
  data: { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
  code: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
  opus: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  spare: { provider: "agentic", type: "generative-inference", permissions: ["generate"] },
  judge: { provider: "classifier", type: "classifier", permissions: ["classify"] },
};
const bound = (resource: keyof typeof RESOURCES, connection: string, instance: string) => {
  const { provider, type } = Option.getOrThrow(Record.get(RESOURCES, resource));
  return { workflow: "review", resource, provider, type, connection, instance };
};
/** The immutable id GitHub knows the bound repository by, which the deploy read. */
export const CODE_ID = "1515672628";
/** The code binding as it was stored before a deploy read its immutable id. */
export const CODE_WITHOUT_ID = bound("code", "github:g1", "acme/app");
export const BOUND = {
  machines: bound("machines", "compute:c1", "pool"),
  data: bound("data", "compute:c1", "pool/data"),
  code: { ...CODE_WITHOUT_ID, immutableId: CODE_ID },
  opus: bound("opus", "models:a1", "one"),
  spare: bound("spare", "models:a1", "two"),
  judge: bound("judge", "models:a1", "jev"),
};
/** What the first model is bound to, as a run's claim of it keeps it. */
export const OPUS = { connection: "models:a1", provider: "agentic", type: "generative-inference", instance: "one" };

export interface Server {
  readonly resources: Resources;
  /** What `review`'s first step uses: resources, one of a group's models, and other workflows' tasks. The second uses nothing. */
  readonly lists: ReadonlyArray<string>;
  readonly maybeGroup: Option.Option<string>;
  readonly maybeTasks: Option.Option<{ readonly read: ReadonlyArray<string>; readonly write: ReadonlyArray<string> }>;
  readonly groups: object;
  /** Whether that step is an agent's. One that names a group always is. */
  readonly isAgent: boolean;
  readonly bindings: ReadonlyArray<object>;
  readonly computeSystem: string;
  readonly preparation: ReadonlyArray<object>;
  readonly launches: ReadonlyArray<object>;
  /** The spending limit and its newest reading, as they are stored. */
  readonly spending: ReadonlyArray<object>;
  /** The runs the workflow's component knows, by id, and the newest runs of every step. */
  readonly runs: Readonly<Record<string, object>>;
  readonly recent: ReadonlyArray<object>;
  readonly claims: ReadonlyArray<object>;
  /** What a connector says of an instance's capacity. */
  readonly capacity: (instance: string) => object;
  /** What a connector's function answers, by its module and name. One that isn't named says it found what it was asked for. */
  readonly answers: Readonly<Record<string, object>>;
  readonly provides: ReadonlyArray<{ readonly provider: string; readonly type: string }>;
  readonly workerModels: ReadonlyArray<string>;
  /** `review`'s definition, of the one with this server's graph. */
  readonly define: (usual: OrganizationWorkflow) => OrganizationWorkflow;
  /** What `review` is registered as, of what its definition says. */
  readonly registered: (usual: object, graph: WorkflowGraph) => unknown;
  /** When each workflow's oldest task began to wait. A workflow that isn't named has none waiting. */
  readonly waiting: Readonly<Record<string, number>>;
  /** The tasks every workflow has, by id, and what a component says of a write to one. */
  readonly tasks: Readonly<Record<string, object>>;
  readonly writes: unknown;
  /** What `review`'s component recorded of the tasks a sub-workflow step waits for, by their place in its list. */
  readonly recorded: Readonly<Record<string, object>>;
  /** The model a component says it gave a run, of the one it was asked to. */
  readonly gives: (asked: Readonly<Record<string, unknown>>) => object;
  /** Workflows whose `workflows.register` mutation throws a refusal, by workflow name. */
  readonly registerRefuses: Readonly<Record<string, { readonly tag: string; readonly message: string }>>;
  /** Optional Convex argument validator applied to connector resource actions (for mixed-version refusal tests). */
  readonly maybeConnectorArgs: Option.Option<PropertyValidators>;
}
export const SERVER: Server = {
  resources: RESOURCES,
  lists: Object.keys(RESOURCES),
  maybeGroup: Option.none(),
  maybeTasks: Option.none(),
  groups: {},
  isAgent: false,
  bindings: Object.values(BOUND),
  computeSystem: "digitalocean",
  preparation: [{ organization: ORGANIZATION, mount: "compute", active: true, workerScopedPool: "pool" }],
  launches: [],
  spending: [],
  runs: {},
  recent: [],
  claims: [],
  capacity: () => ({ available: true }),
  answers: {},
  provides: [
    { provider: "agentic", type: "generative-inference" },
    { provider: "classifier", type: "classifier" },
  ],
  workerModels: [],
  define: (usual) => usual,
  registered: (usual) => usual,
  waiting: { review: 1 },
  tasks: {},
  writes: NULL,
  recorded: {},
  gives: (asked) => asked,
  registerRefuses: {},
  maybeConnectorArgs: Option.none(),
};

export interface Call {
  readonly name: string;
  readonly args: unknown;
}
type Arguments = Readonly<Record<string, unknown>>;

const connector = (mount: string, system: string): InstalledConnector => ({
  ...PLAIN,
  mount,
  identity: { system, name: `The ${system}`, reach: "account", passkeySites: [], signIn: { _tag: "NotOffered" } },
  modelGroups: mount === "models",
});
const Steps = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
const Registered = Schema.Struct({ graph: Schema.Unknown, budgets: Schema.Unknown, package: Schema.optionalKey(Schema.Unknown) });
const Listed = Schema.Struct({ version: Schema.Unknown, package: Schema.optionalKey(Schema.Unknown) });
const summaryOf = (registered: unknown) => {
  const maybeRegistered = Schema.decodeUnknownOption(Registered)(registered);
  if (Option.isNone(maybeRegistered)) return NULL;
  const { budgets, ...rest } = maybeRegistered.value;
  return { graphHash: "fixture-hash", budgets, paused: false, ...rest };
};
const overviewOf = (registered: unknown, counts: unknown) =>
  Option.match(Schema.decodeUnknownOption(Listed)(registered), { onNone: () => NULL, onSome: (listed) => ({ ...listed, counts }) });
const nothing = () => Promise.resolve({});
const answering = (answer: (args: Arguments) => unknown) => (_ctx: unknown, args: Arguments) => answer(args);

export const graphOf = (server: Server): WorkflowGraph => {
  const access = {
    services: Option.isSome(server.maybeGroup) || server.isAgent ? [AgentRunner.AgentRunner.key] : [],
    resources: [...server.lists],
    ...Record.getSomes({ tasks: Option.map(server.maybeTasks, ({ read, write }) => ({ read: [...read], write: [...write] })) }),
  };
  const isAgent = Option.isSome(server.maybeGroup) || server.isAgent;
  return {
    ...review.graph,
    resources: Record.map(server.resources, (declared) => ({ ...declared, permissions: [...declared.permissions] })),
    modelGroups: { ...server.groups },
    steps: review.graph.steps.map((one) =>
      one.id === "write"
        ? { ...one, access, ...(isAgent ? { kind: "agent" as const } : {}), ...Record.getSomes({ modelGroup: server.maybeGroup }) }
        : { ...one, access: { services: [], resources: [] } },
    ),
  };
};

/** The functions of the server a test describes, before anyone calls them. */
export const functionsOf = (server: Server) =>
  workflowFunctions({
    workflowNames: ["review", "tally"],
    workflows: [server.define({ ...review, graph: graphOf(server) }), tally],
    components: componentsGeneric(),
    workerModelResources: { review: [...server.workerModels] },
    connectors: {
      organization: ORGANIZATION,
      installed: [connector("compute", server.computeSystem), connector("github", "github"), connector("models", "claude")],
    },
    otherUses: [machineLaunchUses],
  });

export const start = async (server: Server) => {
  const calls: Array<Call> = [];
  const oldestTakeableCalls: Array<Arguments> = [];
  const recording = (name: string, answer: (args: Arguments) => unknown) => (_ctx: unknown, args: Arguments) => {
    calls.push({ name, args });
    return answer(args);
  };
  const graph = graphOf(server);
  const app = convexTest(
    defineSchema({
      ...resourceTables,
      ...computeLauncherTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": nothing,
      "./convex/workflows.ts": () => Promise.resolve(functionsOf(server)),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization: ORGANIZATION,
            policy: createTeamPolicy(ORGANIZATION, []),
          }),
        ),
    },
  );
  /** The platform's component of one workflow. */
  const register = (name: string, registered: () => unknown) => {
    const countsOf = () => ({
      lines: (name === "review" ? graph : tally.graph).lines.map(({ id }, index) => ({
        line: id,
        tasks: index === 0 && Record.has(server.waiting, name) ? 1 : 0,
      })),
      steps: [{ step: name === "review" ? "write" : "count", tasks: 0 }],
      ends: [],
      budgets: [],
    });
    return app.registerComponent(name, defineSchema({}), {
      [`./${name}/_generated/api.ts`]: nothing,
      [`./${name}/worker.ts`]: () =>
        Promise.resolve({
          runOf: queryGeneric(
            answering(({ run }) =>
              Option.getOrElse(
                Option.filter(Record.get(server.runs, String(run)), () => name === "review"),
                () => NULL,
              ),
            ),
          ),
          oldestTakeable: mutationGeneric(
            answering((args) => {
              oldestTakeableCalls.push(args);
              return Option.getOrElse(Record.get(server.waiting, name), () => NULL);
            }),
          ),
          take: mutationGeneric(
            recording("take", ({ steps }) => {
              const maybeFirst = Array.head(Schema.decodeUnknownSync(Steps)(steps));
              return { run: "new", task: { id: "t1" }, ...server.gives(Option.getOrElse(maybeFirst, () => ({}))) };
            }),
          ),
          complete: mutationGeneric(recording("complete", () => NULL)),
          fail: mutationGeneric(recording("fail", () => NULL)),
          heartbeat: mutationGeneric(recording("heartbeat", () => NULL)),
        }),
      [`./${name}/workflows.ts`]: () =>
        Promise.resolve({
          get: queryGeneric(answering(registered)),
          registrationSummary: queryGeneric(answering(() => summaryOf(registered()))),
          overview: queryGeneric(answering(() => overviewOf(registered(), countsOf()))),
          register: mutationGeneric(
            recording("register", () => {
              const maybeRefusal = Record.get(server.registerRefuses, name);
              if (Option.isSome(maybeRefusal)) throw new ConvexError(maybeRefusal.value);
              return NULL;
            }),
          ),
          remove: mutationGeneric(recording("remove", () => NULL)),
          setBudgets: mutationGeneric(recording("setBudgets", () => NULL)),
          counts: queryGeneric(answering(countsOf)),
        }),
      [`./${name}/steps.ts`]: () =>
        Promise.resolve({ recentRuns: queryGeneric(answering((args) => (args["step"] === "write" ? server.recent.slice(0, Number(args["limit"])) : []))) }),
      [`./${name}/events.ts`]: () =>
        Promise.resolve({
          startTimerTurn: mutationGeneric(recording("startTimerTurn", () => NULL)),
          refuseTimerTurn: mutationGeneric(recording("refuseTimerTurn", () => NULL)),
        }),
      [`./${name}/tasks.ts`]: () =>
        Promise.resolve({
          get: queryGeneric(answering(({ task }) => Option.getOrElse(Record.get(server.tasks, String(task)), () => NULL))),
          find: queryGeneric(recording("find", () => [{ taskId: "t1", fields: {} }])),
          create: mutationGeneric(recording("create", () => "made")),
          requeue: mutationGeneric(recording("requeue", () => NULL)),
          setFields: mutationGeneric(recording("setFields", () => NULL)),
          writeOther: mutationGeneric(recording("writeOther", () => server.writes)),
          subWorkflowTaskOf: queryGeneric(answering(({ entryIndex }) => Option.getOrElse(Record.get(server.recorded, String(entryIndex)), () => NULL))),
          recordSubWorkflowTask: mutationGeneric(recording("recordSubWorkflowTask", () => NULL)),
          subWorkflowTaskEnded: mutationGeneric(recording("subWorkflowTaskEnded", () => NULL)),
          moveToFront: mutationGeneric(recording("moveToFront", () => ({ moved: ["t1"], notWaiting: [] }))),
        }),
      [`./${name}/retention.ts`]: () => Promise.resolve({ pruneNow: actionGeneric(recording("pruneNow", () => ({ runs: 1 }))) }),
    });
  };
  register("review", () =>
    server.registered({ graph, version: "v", budgets: { agents: 1, cpu: 1 }, package: { name: "review-workflow", version: "1.0.0" } }, graph),
  );
  register("tally", () => ({ graph: tally.graph, version: "v", budgets: { agents: 0, cpu: 1 } }));

  const accounts = (mount: string, types: ReadonlyArray<object>, schema: ReadonlyArray<object>, ...connections: ReadonlyArray<string>) => ({
    [`./${mount}/_generated/api.ts`]: nothing,
    [`./${mount}/connection.ts`]: () =>
      Promise.resolve({
        types: queryGeneric({ args: {}, handler: () => [...types] }),
        schema: queryGeneric({ args: {}, handler: () => [...schema] }),
        forOrganization: queryGeneric(
          answering(({ organization }) =>
            organization === ORGANIZATION
              ? connections.map((connection) => ({
                  connection,
                  account: { id: "team", name: "Team" },
                  resources: ["worker", "filesystem"].map((resourceType) => ({ provider: "compute", resourceType })),
                }))
              : [],
          ),
        ),
        allow: mutationGeneric(recording("allow", () => NULL)),
      }),
  });
  /** A resource function of a connector, which answers what the test says. */
  const operation = (name: string) =>
    Option.match(server.maybeConnectorArgs, {
      onNone: () => actionGeneric(recording(name, () => Option.getOrElse(Record.get(server.answers, name), () => ({ status: "found" })))),
      onSome: (args) =>
        actionGeneric({ args, handler: recording(name, () => Option.getOrElse(Record.get(server.answers, name), () => ({ status: "found" }))) }),
    });
  app.registerComponent("compute", defineSchema({}), {
    ...accounts(
      "compute",
      [
        { provider: "compute", type: "worker", permissions: ["run"] },
        { provider: "compute", type: "filesystem", permissions: ["mount", "administer"] },
        { provider: "object-store", type: "bucket", permissions: ["read"] },
      ],
      [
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
        {
          provider: "object-store",
          resourceTypes: [
            {
              name: "bucket",
              module: "buckets",
              requires: { create: "administer", get: "read", list: "read", update: "administer", remove: "administer" },
              spec: { type: "object", value: {} },
              operations: [{ name: "getObject", requires: "read", args: {}, idArguments: [] }],
            },
          ],
        },
      ],
      "c1",
      "c2",
    ),
    "./compute/filesystems.ts": () => Promise.resolve({ get: operation("filesystems.get"), remove: operation("filesystems.remove") }),
    "./compute/buckets.ts": () => Promise.resolve({ getObject: operation("buckets.getObject") }),
  });
  app.registerComponent("github", defineSchema({}), {
    ...accounts(
      "github",
      [{ provider: "git-host", type: "repository" }],
      [
        {
          provider: "git-host",
          resourceTypes: [
            {
              name: "repository",
              module: "repositories",
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: { type: "object", value: {} },
              operations: [],
            },
          ],
        },
      ],
      "g1",
      "g2",
    ),
    "./github/repositories.ts": () =>
      Promise.resolve({
        get: operation("repositories.get"),
        remove: operation("repositories.remove"),
        list: operation("repositories.list"),
        ...(Record.has(server.answers, "repositories.resolve") ? { resolve: operation("repositories.resolve") } : {}),
      }),
    "./github/organizations.ts": () => Promise.resolve({ get: operation("organizations.get") }),
  });
  const capacity = answering(({ id }) => server.capacity(String(id)));
  app.registerComponent("models", defineSchema({}), {
    ...accounts(
      "models",
      server.provides,
      [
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
        {
          provider: "classifier",
          resourceTypes: [
            {
              name: "classifier",
              module: "classifiers",
              requires: { create: "classify", get: "classify", list: "classify", update: "classify", remove: "classify" },
              spec: { type: "object", value: {} },
              operations: [{ name: "classify", requires: "classify", args: {}, idArguments: [] }],
            },
          ],
        },
      ],
      "a1",
      "a2",
    ),
    "./models/inference.ts": () => Promise.resolve({ capacity: queryGeneric(capacity), generate: operation("inference.generate") }),
    "./models/classifiers.ts": () => Promise.resolve({ capacity: queryGeneric(capacity), classify: operation("classifiers.classify") }),
  });

  await app.run(async ({ db }) => {
    for (const row of server.bindings) await db.insert("resourceBindings", { ...CODE_WITHOUT_ID, ...row });
    for (const row of server.preparation) await db.insert("computePreparation", { organization: ORGANIZATION, mount: "compute", active: true, ...row });
    for (const row of server.claims)
      await db.insert("modelRunClaims", { workflow: "review", run: "r1", resource: "opus", connection: "models:a1", instance: "one", binding: OPUS, ...row });
    for (const row of server.launches)
      await db.insert("computeLaunches", {
        worker: "pool/w1",
        workflow: "review",
        holder: "workflow:review",
        connection: "c1",
        resource: "machines",
        state: "running",
        startedAt: 0,
        deadline: 0,
        ...row,
      });
    for (const row of server.spending) await db.insert("spendingLimit", { ...row });
  });

  /** The functions as one caller reaches them: with their synced session or pipeline token, or with none. */
  const as = (maybeIdentity: Option.Option<object>, internal = false) => {
    const resolveCall = async (args: object) => {
      if (internal) return { caller: app, args: { ...args } };
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        return { caller: app, args: { ...args, sessionToken } };
      }
      return {
        caller: Option.match(maybeIdentity, {
          onNone: () => app,
          onSome: (identity) => app.withIdentity(identity),
        }),
        args: { ...args, sessionToken: "jive_org_unknown" },
      };
    };
    return {
      read: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.query(makeFunctionReference<"query">(`workflows:${name}`), withAuth);
      },
      change: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.mutation(makeFunctionReference<"mutation">(`workflows:${name}`), withAuth);
      },
      act: async (name: string, args: object = {}): Promise<unknown> => {
        const { caller, args: withAuth } = await resolveCall(args);
        return caller.action(makeFunctionReference<"action">(`workflows:${name}`), withAuth);
      },
    };
  };
  const rows = async () =>
    (await app.run(({ db }) => db.query("resourceBindings").withIndex("by_creation_time").take(256))).map(({ _id, _creationTime, ...row }) => row);
  /** Everything called of that name, in order, and what a connector was last told to allow on one of its connections. */
  const asked = (name: string): ReadonlyArray<unknown> => calls.filter((one) => one.name === name).map(({ args }) => args);
  const grantsOn = (connection: string) =>
    Option.map(
      Array.findLast(calls, ({ name, args }) => name === "allow" && isOn(connection, args)),
      ({ args }) => args,
    );
  return {
    app,
    calls,
    oldestTakeableCalls,
    asked,
    rows,
    grantsOn,
    as,
    ...as(Option.none(), true),
    owner: as(Option.some(owner)),
  };
};
const isOn = (connection: string, args: unknown): boolean =>
  Option.exists(Schema.decodeUnknownOption(Schema.Struct({ connection: Schema.String }))(args), (one) => one.connection === connection);

/** What a refused call answers with. */
export const refused = (tag: string, message: string) => ({ data: { tag, message } });
