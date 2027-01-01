import { describe, expect, test } from "bun:test";
import { getWorkerSessionToken } from "../app/session-sync/crypto";
import { getFunctionName, makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import type { GetObjectResult } from "jive-resource-provider-object-store";
import { WORKER_ACCESS_DEFAULTS } from "@jive-sh/workflow-platform";
import { NULL } from "./callers";
import { compute, intake, launchOf, machine, SERVER, signAsServer, start, TAKEN, type Server } from "./worker-server";

/** What a worker may ask of its organization's server, by the token it calls with and the runs its machine took. */
signAsServer();
const NOT_ALLOWED = {
  data: {
    tag: "WorkerRefused",
    message: "This worker's token doesn't allow this.",
  },
};
const refusal = (tag: string, message: string) => ({
  data: { tag, message: expect.stringContaining(message) },
});
const tooLarge = (what: string) => refusal("WorkerRequestTooLarge", `${what} is too large`);
const ofRun = { workflow: "review", run: "r1" };
const offered = { steps: [{ workflow: "review", step: "write" }], leaseMs: 60_000 };

/** Every function a worker may call, asked as its machine may ask it. */
const CALLS: ReadonlyArray<{ readonly name: string; readonly args: Readonly<Record<string, unknown>> }> = [
  { name: "take", args: offered },
  { name: "complete", args: { ...ofRun, endState: "done" } },
  { name: "fail", args: { ...ofRun, error: "boom" } },
  { name: "heartbeat", args: { ...ofRun, leaseMs: 60_000 } },
  { name: "findTasks", args: { ...ofRun, in: "tally", limit: 1 } },
  { name: "budgets", args: {} },
  { name: "resourceCall", args: { run: "r1", resource: "code", module: "repositories", function: "get" } },
];
const OF_RUN = CALLS.filter(({ args }) => Object.hasOwn(args, "run"));

describe("a worker's token", () => {
  test.each([...CALLS])("lets its machine call $name", async ({ name, args }) => {
    const { machine: worker, calls } = await start(SERVER);
    await worker.call(name, args);
    expect(calls.map((call) => call.name)).toEqual([name === "resourceCall" ? "callResource" : name]);
  });

  const WRONG = [
    { name: "no token", maybeIdentity: Option.none() },
    { name: "a token to add feedback", maybeIdentity: Option.some(intake) },
    {
      name: "another organization's token",
      maybeIdentity: Option.some({ ...machine, organization: "other" }),
    },
    {
      name: "a legacy Jive worker JWT",
      maybeIdentity: Option.some({
        issuer: "https://api.jive.sh",
        subject: "account-1",
        organization: "acme",
        purpose: "work",
        device: "d1",
        deviceName: "laptop",
        workflows: ["review"],
      }),
    },
    {
      name: "another issuer's token",
      maybeIdentity: Option.some({
        issuer: "https://evil.test",
        subject: "account-1",
        organization: "acme",
        purpose: "work",
        device: "d1",
        deviceName: "laptop",
        workflows: ["review"],
      }),
    },
    {
      name: "a machine that says it is a compute worker",
      maybeIdentity: Option.some({
        ...machine,
        maybeDeviceId: Option.some("compute:pool/w1"),
      }),
    },
  ];
  test.each(CALLS.flatMap((call) => WRONG.map((wrong) => ({ call: call.name, args: call.args, ...wrong }))))(
    "is asked for by $call, which refuses $name",
    async ({ call, args, maybeIdentity }) => {
      const { as, calls } = await start(SERVER);
      await expect(as(maybeIdentity).call(call, args)).rejects.toMatchObject(NOT_ALLOWED);
      expect(calls).toEqual([]);
    },
  );

  test.each([
    { name: "whose launch isn't recorded", launches: [] },
    { name: "that has ended", launches: [launchOf({ state: "ended" })] },
    { name: "past its deadline", launches: [launchOf({ deadline: 1 })] },
    { name: "started for another workflow", launches: [launchOf({ workflow: "tally", holder: "workflow:tally" })] },
    { name: "started for another organization", launches: [launchOf({ receipt: { organization: "other", pool: "pool", getBound: "a", removeBound: "b" } })] },
  ])("is refused for a compute worker $name", async ({ launches }) => {
    const { as } = await start({ ...SERVER, computeLaunches: launches });
    await expect(as(Option.some(compute)).call("budgets", {})).rejects.toMatchObject(NOT_ALLOWED);
  });

  test("rejects tampering and replay against a replacement launch for the same worker", async () => {
    const launch = launchOf({});
    const { app } = await start({ ...SERVER, computeLaunches: [launch] });
    const sessionToken = await getWorkerSessionToken({ organization: "acme", worker: launch.worker, workflow: launch.workflow, expiresAt: launch.deadline });
    const budgets = makeFunctionReference<"query">("workers:budgets");
    await expect(app.query(budgets, { sessionToken: sessionToken + "x" })).rejects.toMatchObject(NOT_ALLOWED);
    await app.query(budgets, { sessionToken });
    await app.run(async ({ db }) => {
      const row = Option.getOrThrow(
        Option.fromNullOr(
          await db
            .query("computeLaunches")
            .withIndex("by_worker", (q) => q.eq("worker", launch.worker))
            .unique(),
        ),
      );
      await db.patch(row._id, { deadline: launch.deadline + 1 });
    });
    await expect(app.query(budgets, { sessionToken })).rejects.toMatchObject(NOT_ALLOWED);
  });

  test("is good for a compute worker while it runs", async () => {
    for (const launch of [launchOf({}), launchOf({ receipt: { organization: "acme", pool: "pool", getBound: "a", removeBound: "b" } })]) {
      const { as } = await start({ ...SERVER, computeLaunches: [launch] });
      expect(await as(Option.some(compute)).call("budgets", {})).toEqual([{ workflow: "review", budgets: { agents: 1, cpu: 1 } }]);
    }
  });
});

describe("a run", () => {
  test.each([...OF_RUN])("of another machine, or that no machine took, is refused by $name", async ({ name, args }) => {
    const { machine: worker, calls } = await start(SERVER);
    for (const other of ["other", "gone"])
      await expect(worker.call(name, { ...args, run: other })).rejects.toMatchObject(refusal("RunNotYours", "that run isn't this device's"));
    expect(calls).toEqual([]);
  });

  test.each([...OF_RUN])("of a workflow the allowlist no longer names is refused by $name", async ({ name, args }) => {
    const { as, calls } = await start({
      ...SERVER,
      settings: {
        ...SERVER.settings,
        maybeWorkerWorkflows: Option.some({
          work: ["tally"],
          intake: ["tally"],
        }),
      },
    });
    await expect(as(Option.some(machine)).call(name, args)).rejects.toMatchObject(NOT_ALLOWED);
    expect(calls).toEqual([]);
  });

  test.each(OF_RUN.filter(({ name }) => name !== "resourceCall"))("is refused by $name as a run of another workflow", async ({ name, args }) => {
    const { machine: worker, calls } = await start(SERVER);
    await expect(worker.call(name, { ...args, workflow: "tally" })).rejects.toMatchObject(refusal("RunNotYours", "that run isn't of this workflow"));
    expect(calls).toEqual([]);
  });

  test("is never completed for a workflow the token doesn't name", async () => {
    const { machine: worker } = await start(SERVER);
    await expect(worker.call("complete", { ...ofRun, workflow: "secret", endState: "done" })).rejects.toMatchObject(NOT_ALLOWED);
  });
});

describe("taking a task", () => {
  test("is asked in the machine's own name, and its run is that machine's from then on", async () => {
    const { machine: worker, findAsked, rowsOf } = await start({ ...SERVER, workerRuns: [] });
    expect(await worker.call("take", { ...offered, worker: "someone-else", modelPriority: true, modelGroups: true })).toEqual(TAKEN);
    expect(findAsked("take")).toEqual(Option.some({ ...offered, worker: "d1", modelPriority: true, modelGroups: true }));
    expect(await rowsOf("workerRuns")).toEqual([{ run: "new", device: "d1", workflow: "review", step: "write", task: "t9" }]);
    await worker.call("take", { ...offered, modelPriority: false, modelGroups: false });
    expect(findAsked("take")).toEqual(Option.some({ ...offered, worker: "d1" }));
  });

  test("answers null when no task waits, or none was asked for, and records no run", async () => {
    const { machine: worker, rowsOf } = await start({ ...SERVER, workerRuns: [], taken: NULL });
    expect(await worker.call("take", offered)).toEqual(NULL);
    expect(await worker.call("take", { ...offered, steps: [] })).toEqual(NULL);
    expect(await rowsOf("workerRuns")).toEqual([]);
  });

  const steps = (count: number) => Array.from({ length: count }, () => ({ workflow: "review", step: "write" }));
  const offer = { workflow: "review", resource: "opus", model: "big", connector: "Codex", available: true };
  test.each([
    { name: "a workflow the token doesn't name", args: { ...offered, steps: [...offered.steps, { workflow: "secret", step: "write" }] }, error: NOT_ALLOWED },
    { name: "more than 200 steps", args: { ...offered, steps: steps(201) }, error: tooLarge("the list of steps") },
    {
      name: "more than 200 model offers",
      args: { ...offered, modelOffers: Array.from({ length: 201 }, () => offer) },
      error: tooLarge("the list of model offers"),
    },
  ])("is refused for $name", async ({ args, error }) => {
    const { machine: worker, calls } = await start(SERVER);
    await expect(worker.call("take", args)).rejects.toMatchObject(error);
    expect(calls).toEqual([]);
  });

  test("takes up to 200 steps and model offers", async () => {
    const { machine: worker, calls } = await start(SERVER);
    await worker.call("take", { ...offered, steps: steps(200), modelOffers: Array.from({ length: 200 }, () => offer) });
    expect(calls).toHaveLength(1);
  });

  test("never gives a task of a workflow the token doesn't name", async () => {
    const { machine: worker, rowsOf } = await start({ ...SERVER, workerRuns: [], taken: { ...TAKEN, workflow: "secret" } });
    await expect(worker.call("take", offered)).rejects.toMatchObject(NOT_ALLOWED);
    expect(await rowsOf("workerRuns")).toEqual([]);
  });

  const live: Server = { ...SERVER, computeLaunches: [launchOf({}), launchOf({ worker: "pools/w1" })] };
  const inPool = (maybeWorkerScopedPool: Option.Option<string>): Server => ({ ...live, settings: { ...SERVER.settings, maybeWorkerScopedPool } });
  test("is for a compute worker of the organization's own pool", async () => {
    const { as, findAsked } = await start(live);
    expect(await as(Option.some(compute)).call("take", offered)).toEqual(TAKEN);
    expect(findAsked("take")).toEqual(Option.some({ ...offered, worker: "compute:pool/w1" }));
  });

  test.each([
    {
      name: "of another pool",
      server: inPool(Option.some("other")),
      identity: compute,
    },
    {
      name: "of a pool whose name starts the same",
      server: live,
      identity: { ...compute, device: "compute:pools/w1" },
    },
  ])("is for no compute worker $name", async ({ server, identity }) => {
    const { as, calls } = await start(server);
    expect(await as(Option.some(identity)).call("take", offered)).toEqual(NULL);
    expect(calls).toEqual([]);
  });

  test("is for a compute worker of any pool only where the organization says so", async () => {
    const { as } = await start(inPool(Option.none()));
    expect(await as(Option.some({ ...compute, device: "compute:pools/w1" })).call("take", offered)).toEqual(TAKEN);
    expect(Object.keys(WORKER_ACCESS_DEFAULTS)).toEqual(["workerModelResources", "maybeFeedback", "maybeAuthorizeSession", "maybeWorkerWorkflows"]);
  });
});

describe("the models of a worker's own machine", () => {
  const offer = (workflow: string, resource: string) => ({ workflow, resource, model: "big", connector: "Codex", available: true });
  const offers = [offer("review", "opus"), offer("review", "judge"), offer("tally", "opus")];
  const provided: Server = { ...SERVER, settings: { ...SERVER.settings, workerModelResources: { review: ["opus"] } }, computeLaunches: [launchOf({})] };
  const asking = { ...offered, modelGroups: true, packageVersions: { review: "1.0.0" }, modelOffers: offers };
  const report = { workflow: "review", version: "1.0.0", account: "account-1", device: "d1" };
  const passedOn = async (identity: object, args: object) => {
    const { as, findAsked } = await start(provided);
    await as(Option.some(identity)).call("take", args);
    return findAsked("take");
  };
  const plain = { steps: offered.steps, leaseMs: offered.leaseMs, worker: "d1" };

  test("are reported for the resources that the organization lets its workers provide, and no other", async () => {
    expect(await passedOn(machine, asking)).toEqual(
      Option.some({
        ...plain,
        modelGroups: true,
        managed: true,
        modelReports: [{ ...report, offers: [offer("review", "opus")] }],
      }),
    );
  });

  test("are left out for a machine that didn't ask by group", async () => {
    expect(await passedOn(machine, { ...asking, modelGroups: false })).toEqual(
      Option.some({
        ...plain,
        managed: true,
        modelReports: [{ ...report, offers: [] }],
      }),
    );
  });

  test("are never reported for a compute worker, or for an account without a name", async () => {
    expect(await passedOn(compute, asking)).toEqual(Option.some({ ...plain, worker: "compute:pool/w1", modelGroups: true }));
    await expect(passedOn({ ...machine, accountId: "" }, asking)).rejects.toMatchObject(NOT_ALLOWED);
  });

  test("count only with the version of the package that is registered", async () => {
    for (const packageVersions of [{}, { review: "" }, { review: "0.9.0" }])
      expect(await passedOn(machine, { ...asking, packageVersions })).toEqual(Option.none());
    const { as, findAsked } = await start({
      ...provided,
      registered: { graph: { steps: [] } },
    });
    expect(await as(Option.some(machine)).call("take", asking)).toEqual(NULL);
    expect(findAsked("take")).toEqual(Option.none());
  });
});

describe("completing a run", () => {
  const complete = { ...ofRun, endState: "done" };
  test("passes on what the run reports, as it reported it", async () => {
    const { machine: worker, findAsked, keepFile } = await start(SERVER);
    const ref = await keepFile({ workflow: "review", task: "t1" });
    const reported = {
      ...complete,
      fields: { name: "two" },
      files: [{ name: "a", ref }],
      measurements: { tokens: 1 },
      note: "Done.",
      listed: [{ id: 1 }],
      others: [
        { workflow: "tally", task: "t2", note: "n", files: [{ name: "b", ref }] },
        { workflow: "review", task: "t3", note: "n" },
      ],
    };
    expect(await worker.call("complete", reported)).toEqual(NULL);
    expect(findAsked("complete")).toEqual(Option.some(reported));
  });

  const long = (bytes: number) => "x".repeat(bytes);
  test.each([
    { name: "fields", args: { fields: long(199_999) }, what: "the task's fields" },
    { name: "a note", args: { note: long(19_999) }, what: "the note" },
    { name: "measurements", args: { measurements: long(199_999) }, what: "the measurements" },
    { name: "listed items", args: { listed: [long(200_000)] }, what: "the items listed" },
    { name: "writes to other tasks", args: { others: [{ workflow: "tally", note: long(200_000) }] }, what: "the other writes" },
    { name: "over 50 of them", args: { others: Array.from({ length: 51 }, () => ({ workflow: "tally" })) }, what: "the other writes" },
    { name: "over 40 files", args: { files: Array.from({ length: 41 }, () => ({ name: "a", ref: "b" })) }, what: "the file list" },
  ])("is refused with too much: $name", async ({ args, what }) => {
    const { machine: worker, calls } = await start(SERVER);
    await expect(worker.call("complete", { ...complete, ...args })).rejects.toMatchObject(tooLarge(what));
    expect(calls).toEqual([]);
  });

  test("may be as large as its limits, counted in bytes of JSON", async () => {
    const { machine: worker } = await start(SERVER);
    expect(await worker.call("complete", { ...complete, fields: long(199_998), note: long(19_998) })).toEqual(NULL);
    await expect(worker.call("complete", { ...complete, note: "é".repeat(10_000) })).rejects.toMatchObject(tooLarge("the note"));
  });

  test("writes only to tasks of workflows the token names", async () => {
    const { machine: worker } = await start(SERVER);
    await expect(worker.call("complete", { ...complete, others: [{ workflow: "tally" }, { workflow: "secret" }] })).rejects.toMatchObject(NOT_ALLOWED);
    for (const other of [{}, { workflow: 1 }, "tally"])
      await expect(worker.call("complete", { ...complete, others: [other] })).rejects.toMatchObject(
        refusal("WorkerRefused", "another task's write names its workflow"),
      );
  });

  test("reports only files that were stored for its own task", async () => {
    const { machine: worker, keepFile, calls } = await start(SERVER);
    const foreign = refusal("WorkerRefused", "a file the run reports wasn't stored for its task");
    for (const ref of [await keepFile({ workflow: "review", task: "t2" }), await keepFile({ workflow: "tally", task: "t1" }), "gone"]) {
      await expect(worker.call("complete", { ...complete, files: [{ name: "a", ref }] })).rejects.toMatchObject(foreign);
      await expect(worker.call("complete", { ...complete, others: [{ workflow: "tally", files: [{ name: "a", ref }] }] })).rejects.toMatchObject(foreign);
    }
    for (const files of ["a", [{ name: "a" }], [{ ref: 1 }]])
      await expect(worker.call("complete", { ...complete, others: [{ workflow: "tally", files }] })).rejects.toMatchObject(foreign);
    expect(calls).toEqual([]);
    await worker.call("complete", { ...complete, others: [{ workflow: "tally", files: NULL }] });
  });
});

describe("what a run says or asks while it works", () => {
  test("a failure is passed on, with the outside service that caused it", async () => {
    const { machine: worker, findAsked } = await start(SERVER);
    const failed = { ...ofRun, error: "claude: limit", measurements: { tokens: 1 }, outside: { service: "claude", reason: "limit", retryAt: 5 } };
    expect(await worker.call("fail", failed)).toEqual(NULL);
    expect(findAsked("fail")).toEqual(Option.some(failed));
  });

  test.each([
    { name: "an error", args: { error: "x".repeat(19_999) }, what: "the error" },
    { name: "an outside failure", args: { outside: { service: "claude", reason: "x".repeat(20_000) } }, what: "the outside failure" },
    { name: "measurements", args: { measurements: "x".repeat(199_999) }, what: "the measurements" },
  ])("a failure is refused with too much: $name", async ({ args, what }) => {
    const { machine: worker, calls } = await start(SERVER);
    await expect(worker.call("fail", { ...ofRun, error: "boom", ...args })).rejects.toMatchObject(tooLarge(what));
    expect(calls).toEqual([]);
  });

  test("a lease is from one second to 30 minutes, for a new run and one under way", async () => {
    const { machine: worker, findAsked } = await start(SERVER);
    for (const leaseMs of [1000, 1_800_000]) {
      expect(await worker.call("heartbeat", { ...ofRun, leaseMs })).toEqual(NULL);
      expect(findAsked("heartbeat")).toEqual(Option.some({ ...ofRun, leaseMs }));
      expect(await worker.call("take", { ...offered, leaseMs })).toEqual(TAKEN);
    }
    for (const leaseMs of [999, 1_800_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const [name, args] of [
        ["heartbeat", ofRun],
        ["take", offered],
      ] as const) {
        await expect(worker.call(name, { ...args, leaseMs })).rejects.toMatchObject(refusal("WorkerRefused", "a lease is from one second to 30 minutes"));
      }
    }
  });

  test("tasks are found in a workflow the token names, up to 500 at a time", async () => {
    const { machine: worker, findAsked } = await start(SERVER);
    const asked = { ...ofRun, in: "tally", where: { name: "one" }, at: { step: "check" }, limit: 500 };
    expect(await worker.call("findTasks", asked)).toEqual([{ id: "found" }]);
    expect(findAsked("findTasks")).toEqual(Option.some(asked));
    await expect(worker.call("findTasks", { ...asked, in: "secret" })).rejects.toMatchObject(NOT_ALLOWED);
    await expect(worker.call("findTasks", { ...asked, where: "x".repeat(19_999) })).rejects.toMatchObject(tooLarge("the filter"));
    for (const limit of [0, 501, 1.5])
      await expect(worker.call("findTasks", { ...asked, limit })).rejects.toMatchObject(refusal("WorkerRefused", "a limit is from 1 to 500"));
  });

  test("budgets are those of the workflows the token names", async () => {
    const { machine: worker } = await start(SERVER);
    expect(await worker.call("budgets", {})).toEqual([
      { workflow: "review", budgets: { agents: 1, cpu: 1 } },
      { workflow: "tally", budgets: NULL },
    ]);
  });
});

describe("a call on a resource", () => {
  const asked = { run: "r1", resource: "code", module: "repositories", function: "get", args: { id: "acme/app" } };

  test("is made as the run's own workflow and step", async () => {
    const { machine: worker, findAsked } = await start(SERVER);
    expect(await worker.call("resourceCall", asked)).toEqual({ status: "found" });
    expect(findAsked("callResource")).toEqual(Option.some({ ...asked, workflow: "review", step: "write" }));
    for (const args of [
      { run: "r1", resource: "code", module: "repositories", function: "get" },
      { ...asked, args: NULL },
    ]) {
      await worker.call("resourceCall", args);
      expect(findAsked("callResource")).toEqual(Option.some({ ...asked, args: {}, workflow: "review", step: "write" }));
    }
  });

  test("answers a download as the connector does, with the headers to send with it", async () => {
    const ready: GetObjectResult = {
      status: "ready",
      url: "https://storage.example/report.json?signed",
      expiresAt: 1_900_000_000_000,
      headers: { "if-match": '"etag-1"', "X-Signed": " kept as it is " },
      version: "etag-1",
    };
    const { machine: worker } = await start({ ...SERVER, resourceAnswer: ready });
    const download = { run: "r1", resource: "inputs", module: "buckets", function: "getObject", args: { key: "report.json" } };
    expect(await worker.call("resourceCall", download)).toStrictEqual(ready);
  });

  test("is refused by an organization that gives its workers none, and with too much", async () => {
    const without = await start({ ...SERVER, callsResources: false });
    expect(await without.machine.call("resourceCall", asked)).toEqual({ status: "refused", reason: "this organization gives its workers no resource calls" });
    const { machine: worker, calls } = await start(SERVER);
    await expect(worker.call("resourceCall", { ...asked, args: "x".repeat(199_999) })).rejects.toMatchObject(tooLarge("the call's arguments"));
    expect([...without.calls, ...calls]).toEqual([]);
  });
});

test("a worker reaches the functions made for it, and the routes' own functions stay internal", async () => {
  const { functions } = await start(SERVER);
  const Visible = Schema.Struct({ isPublic: Schema.OptionFromOptionalKey(Schema.Boolean), isInternal: Schema.OptionFromOptionalKey(Schema.Boolean) });
  const namesOf = (kind: "isPublic" | "isInternal") =>
    Object.entries(functions)
      .filter(
        ([name, one]) =>
          name !== "references" &&
          Option.contains(
            Option.flatMap(Schema.decodeUnknownOption(Visible)({ ...one }), (visible) => visible[kind]),
            true,
          ),
      )
      .map(([name]) => name);
  expect(namesOf("isPublic")).toEqual(["take", "complete", "fail", "heartbeat", "findTasks", "waiting", "reportModels", "budgets", "resourceCall"]);
  expect(namesOf("isInternal")).toEqual(["runAllowed", "fileAllowed", "recordFile", "recordFeedback", "retractFeedback", "feedbackStatus", "forgetFile"]);
  // The routes find them in the module that exports them, so no client can point a route elsewhere.
  expect(Object.values(functions.references).map((reference) => getFunctionName(reference))).toEqual(namesOf("isInternal").map((name) => `workers:${name}`));
});
