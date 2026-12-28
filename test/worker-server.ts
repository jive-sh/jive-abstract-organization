import { afterAll, beforeAll } from "bun:test";
import {
  WORKER_ACCESS_DEFAULTS,
  WORKER_ISSUER,
  computeLauncherTables,
  workerFunctions,
  workerHttp,
  workerTables,
  type WorkerAccessInput,
} from "@jive-sh/workflow-platform";
import { defineSchema, httpRouter, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option } from "effect";
import { NULL } from "./callers";
import { workflowReferences } from "./workflow-references";

/**
 * An organization's server as its workers reach it: the worker functions and routes over their own tables, and workflow
 * functions that are made here, which answer what a test says and record what they are asked.
 */
const ORGANIZATION = "acme";
const OWN_ISSUER = "https://acme.convex.site";

/** Has the server sign tokens as `OWN_ISSUER` while a file's tests run. */
export const signAsServer = (): void => {
  const variable = "CONVEX_SITE_URL";
  const maybeBefore = Option.fromUndefinedOr(process.env[variable]);
  beforeAll(() => {
    process.env[variable] = OWN_ISSUER;
  });
  afterAll(() => {
    if (Option.isSome(maybeBefore)) process.env[variable] = maybeBefore.value;
    else Reflect.deleteProperty(process.env, variable);
  });
};

/** A person's machine, by the token Jive's server signs for it: to work, and to add feedback. */
export const machine = {
  issuer: WORKER_ISSUER,
  subject: "account-1",
  organization: ORGANIZATION,
  purpose: "work",
  device: "d1",
  deviceName: "laptop",
  workflows: ["review", "tally"],
};
export const intake = { ...machine, purpose: "intake" };
/** The same machine by a token the organization's own server signed. */
export const managed = { ...machine, issuer: OWN_ISSUER, workerKind: "managed" };
/** A machine the launcher started, for one workflow. */
export const compute = {
  ...machine,
  issuer: OWN_ISSUER,
  subject: "compute:pool/w1",
  device: "compute:pool/w1",
  deviceName: "compute worker pool/w1",
  workflows: ["review"],
};
export const launchOf = (more: object) => ({
  worker: "pool/w1",
  workflow: "review",
  holder: "workflow:review",
  connection: "c1",
  resource: "machines",
  step: "write",
  state: "running" as const,
  startedAt: 0,
  deadline: Date.now() + 600_000,
  ...more,
});

/** A run each worker took, and one of another machine. */
export const run = (more: object = {}) => ({ run: "r1", device: "d1", workflow: "review", step: "write", task: "t1", takenAt: 0, ...more });
const reading = (id: string, ...read: ReadonlyArray<string>) => ({ id, access: { services: [], tasks: { read: [...read], write: [] } } });

type Settings = Omit<WorkerAccessInput, "organization" | "module" | "workflows">;
export interface Server {
  readonly settings: Settings;
  /** Whether the organization lets its workers call its resources. */
  readonly callsResources: boolean;
  /** Whether the organization wires `maybeWithdrawTask` for feedback retraction. */
  readonly withdrawsFeedback: boolean;
  /** What `workflows:task` answers for feedback retraction. */
  readonly taskRead: unknown;
  /** What `workflows:withdrawTask` answers. */
  readonly withdrawAnswer: unknown;
  /** What the workflows' `callResource` answers. */
  readonly resourceAnswer: unknown;
  /** What the internal `take` answers. */
  readonly taken: unknown;
  /** What each workflow registered. */
  readonly registered: unknown;
  readonly workerRuns: ReadonlyArray<object>;
  readonly feedbackItems: ReadonlyArray<object>;
  readonly computeLaunches: ReadonlyArray<object>;
}
export const TAKEN = {
  run: "new",
  workflow: "review",
  step: "write",
  task: { id: "t9", fields: { name: "one" }, files: [], notes: [] },
  resources: { code: { instance: "acme/app" } },
};
export const SERVER: Server = {
  settings: {
    ...WORKER_ACCESS_DEFAULTS,
    maybeWorkerScopedPool: Option.some("pool"),
    requirePackageVersionFor: [],
    maybeFeedback: Option.some({
      workflow: "review",
      textFile: "item.md",
      earlierTriesFile: "earlier-tries.md",
      fieldsOf: (fields) => fields,
      maybeRetraction: Option.none(),
    }),
  },
  callsResources: true,
  withdrawsFeedback: false,
  taskRead: { fields: {}, places: [], stepRuns: [] },
  withdrawAnswer: { outcome: "withdrawn" },
  resourceAnswer: { status: "found" },
  taken: TAKEN,
  registered: {
    package: { name: "review-workflow", version: "1.0.0" },
    graph: { steps: [reading("write"), reading("check", "tally", "secret"), { id: "plain" }] },
  },
  workerRuns: [run(), run({ run: "other", device: "d2" })],
  feedbackItems: [],
  computeLaunches: [],
};

export interface Call {
  readonly name: string;
  readonly args: unknown;
}

export const start = async (server: Server) => {
  const calls: Array<Call> = [];
  const answering = (name: string, answer: unknown) => (_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
    calls.push({ name, args });
    return answer;
  };
  const access: WorkerAccessInput = {
    ...server.settings,
    organization: ORGANIZATION,
    module: "workers",
    workflows: {
      ...workflowReferences,
      maybeCallResource: Option.filter(workflowReferences.maybeCallResource, () => server.callsResources),
      maybeWithdrawTask: Option.filter(Option.some(makeFunctionReference<"mutation">("workflows:withdrawTask")), () => server.withdrawsFeedback),
    },
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/files", method: "POST", handler: routes.storeFile });
  router.route({ path: "/worker/files", method: "GET", handler: routes.readFile });
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  router.route({ path: "/worker/feedback/retract", method: "POST", handler: routes.retractFeedback });
  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/http.ts": () => Promise.resolve({ default: router }),
    "./convex/workers.ts": () => Promise.resolve(functions),
    "./convex/workflows.ts": () =>
      Promise.resolve({
        take: internalMutationGeneric(answering("take", server.taken)),
        complete: internalMutationGeneric(answering("complete", NULL)),
        fail: internalMutationGeneric(answering("fail", NULL)),
        heartbeat: internalMutationGeneric(answering("heartbeat", NULL)),
        createTask: internalMutationGeneric(answering("createTask", "made")),
        findTasks: internalQueryGeneric(answering("findTasks", [{ id: "found" }])),
        budgets: internalQueryGeneric(
          answering("budgets", [
            { workflow: "review", budgets: { agents: 1, cpu: 1 } },
            { workflow: "secret", budgets: { agents: 9, cpu: 9 } },
            { workflow: "tally", budgets: NULL },
          ]),
        ),
        workflow: internalQueryGeneric(answering("workflow", server.registered)),
        task: internalQueryGeneric(answering("task", server.taskRead)),
        withdrawTask: internalMutationGeneric(answering("withdrawTask", server.withdrawAnswer)),
        callResource: internalActionGeneric(answering("callResource", server.resourceAnswer)),
      }),
  });
  await app.run(async ({ db }) => {
    for (const row of server.workerRuns) await db.insert("workerRuns", { ...run(), ...row });
    for (const row of server.feedbackItems)
      await db.insert("feedbackItems", { device: "d1", item: "one", contentHash: "", task: "t0", addedAt: Date.now(), ...row });
    for (const row of server.computeLaunches) await db.insert("computeLaunches", { ...launchOf({}), ...row });
  });

  /** The functions and routes as one caller reaches them: with their token, or with none. */
  const as = (maybeIdentity: Option.Option<object>) => {
    const caller = Option.match(maybeIdentity, { onNone: () => app, onSome: (identity) => app.withIdentity(identity) });
    return {
      call: (name: string, args: object): Promise<unknown> => {
        if (name === "resourceCall") return caller.action(makeFunctionReference<"action">("workers:resourceCall"), { ...args });
        return name === "findTasks" || name === "budgets"
          ? caller.query(makeFunctionReference<"query">(`workers:${name}`), { ...args })
          : caller.mutation(makeFunctionReference<"mutation">(`workers:${name}`), { ...args });
      },
      fetch: (path: string, init: RequestInit): Promise<Response> => caller.fetch(path, init),
    };
  };
  /** The rows of one table, without what Convex adds and when they were written. */
  const rowsOf = async (table: "workerRuns" | "workerFiles" | "feedbackItems"): Promise<ReadonlyArray<object>> =>
    (await app.run(({ db }) => db.query(table).withIndex("by_creation_time").take(256))).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => !["_id", "_creationTime", "takenAt", "writtenAt", "addedAt"].includes(name))),
    );
  const storedFiles = async (): Promise<number> => (await app.run(({ db }) => db.system.query("_storage").withIndex("by_creation_time").take(256))).length;
  /** Keeps a file of a task, as `POST /worker/files` does, and answers its name in storage. */
  const keepFile = (file: { readonly workflow: string; readonly task: string }): Promise<string> =>
    app.run(async ({ db, storage }) => {
      const ref = await storage.store(new Blob(["the draft"]));
      await db.insert("workerFiles", { ref, name: "draft.json", size: 9, device: "d9", writtenAt: 0, ...file });
      return ref;
    });
  /** What the internal function of that name was last asked. */
  const findAsked = (name: string) =>
    Option.map(
      Array.findLast(calls, (one) => one.name === name),
      ({ args }) => args,
    );
  return { app, functions, calls, findAsked, rowsOf, storedFiles, keepFile, as, machine: as(Option.some(machine)) };
};
