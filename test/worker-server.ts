import { afterAll, beforeAll } from "bun:test";
import { computeLauncherTables } from "@jive-sh/workflow-platform";
import { defineSchema, httpRouter, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option } from "effect";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, defineTeam, orgPermissions, TEAM_DEFAULTS, teamAuth, teamFunctions, teamTables } from "../app/teams/index";
import { WORKER_ACCESS_DEFAULTS, workerFunctions, workerHttp, workerTables, type WorkerAccessInput } from "../app/worker-access";
import { NULL } from "./callers";
import { isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";
import { workflowReferences } from "./workflow-references";

/**
 * An organization's server as its workers reach it: the worker functions and routes over their own tables, and workflow
 * functions that are made here, which answer what a test says and record what they are asked.
 */
const ORGANIZATION = "acme";
const OWN_ISSUER = "https://acme.convex.site";

export const workerPolicy = createTeamPolicy(ORGANIZATION, [
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "workers",
    permissions: [orgPermissions.workflows.work],
  }),
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "intakers",
    permissions: [orgPermissions.workflows.intake],
  }),
]);

/** Has the server sign compute-worker tokens as `OWN_ISSUER` while a file's tests run. */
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

/** A local worker proxied through `jive-daemon` using a push-synced session: to work, and to add feedback. */
export const machine = syncedCaller({
  accountId: "account-1",
  organization: ORGANIZATION,
  isAdmin: false,
  deviceId: "d1",
  teams: ["workers"],
});
export const intake = syncedCaller({
  accountId: "account-intake",
  organization: ORGANIZATION,
  isAdmin: false,
  deviceId: "d1",
  teams: ["intakers"],
});
/** Alias for local synced-session worker (replaces the deleted managed worker JWT). */
export const managed = machine;
/** A machine the launcher started, for one workflow. */
export const compute = {
  issuer: OWN_ISSUER,
  subject: "compute:pool/w1",
  organization: ORGANIZATION,
  purpose: "work",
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
    ...teamAuth(workerPolicy),
    maybeWorkerWorkflows: Option.some({ work: ["review", "tally"], intake: ["review", "tally"] }),
    maybeWorkerScopedPool: Option.some("pool"),
    requirePackageVersionFor: [],
    maybeFeedback: Option.some({ workflow: "review", textFile: "item.md", earlierTriesFile: "earlier-tries.md", fieldsOf: (fields) => fields }),
  },
  callsResources: true,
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
    workflows: { ...workflowReferences, maybeCallResource: Option.filter(workflowReferences.maybeCallResource, () => server.callsResources) },
  };
  const functions = workerFunctions(access);
  const routes = workerHttp(access, functions.references);
  const router = httpRouter();
  router.route({ path: "/worker/files", method: "POST", handler: routes.storeFile });
  router.route({ path: "/worker/files", method: "GET", handler: routes.readFile });
  router.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });
  const app = convexTest(defineSchema({ ...workerTables, ...computeLauncherTables, ...sessionSyncTables, ...teamTables }), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/http.ts": () => Promise.resolve({ default: router }),
    "./convex/workers.ts": () => Promise.resolve(functions),
    "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
    "./convex/teams.ts": () => Promise.resolve(teamFunctions({ organization: ORGANIZATION, policy: workerPolicy, connectors: [], components: {} })),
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
        callResource: internalActionGeneric(answering("callResource", server.resourceAnswer)),
      }),
  });
  await app.run(async ({ db }) => {
    for (const row of server.workerRuns) await db.insert("workerRuns", { ...run(), ...row });
    for (const row of server.feedbackItems)
      await db.insert("feedbackItems", { device: "d1", item: "one", contentHash: "", task: "t0", addedAt: Date.now(), ...row });
    for (const row of server.computeLaunches) await db.insert("computeLaunches", { ...launchOf({}), ...row });
  });

  /** The functions and routes as one caller reaches them: with their synced session or compute JWT, or with none. */
  const as = (maybeIdentity: Option.Option<object>) => ({
    call: async (name: string, args: object): Promise<unknown> => {
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        const withAuth = { ...args, sessionToken };
        if (name === "resourceCall") return app.action(makeFunctionReference<"action">("workers:resourceCall"), withAuth);
        return name === "findTasks" || name === "budgets"
          ? app.query(makeFunctionReference<"query">(`workers:${name}`), withAuth)
          : app.mutation(makeFunctionReference<"mutation">(`workers:${name}`), withAuth);
      }
      const caller = Option.match(maybeIdentity, { onNone: () => app, onSome: (identity) => app.withIdentity(identity) });
      if (name === "resourceCall") return caller.action(makeFunctionReference<"action">("workers:resourceCall"), { ...args });
      return name === "findTasks" || name === "budgets"
        ? caller.query(makeFunctionReference<"query">(`workers:${name}`), { ...args })
        : caller.mutation(makeFunctionReference<"mutation">(`workers:${name}`), { ...args });
    },
    fetch: async (path: string, init: RequestInit): Promise<Response> => {
      if (Option.isSome(maybeIdentity) && isTestSyncedCaller(maybeIdentity.value)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), maybeIdentity.value, ORGANIZATION);
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${sessionToken}`);
        return app.fetch(path, { ...init, headers });
      }
      const caller = Option.match(maybeIdentity, { onNone: () => app, onSome: (identity) => app.withIdentity(identity) });
      return caller.fetch(path, init);
    },
  });
  /** The rows of one table, without what Convex adds and when they were written. */
  const rowsOf = async (table: "workerRuns" | "workerFiles" | "feedbackItems"): Promise<ReadonlyArray<object>> =>
    (await app.run(({ db }) => db.query(table).collect())).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => !["_id", "_creationTime", "takenAt", "writtenAt", "addedAt"].includes(name))),
    );
  const storedFiles = async (): Promise<number> => (await app.run(({ db }) => db.system.query("_storage").collect())).length;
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
