import { describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import { headersOf } from "./callers";
import { isTestSyncedCaller, seedSyncedCallerToken } from "./synced-session-fixture";
import { intake, launchOf, compute, machine, run, SERVER, signAsServer, start, type Server } from "./worker-server";

/** The routes a worker keeps and reads files by, and adds feedback by. */
signAsServer();
const REFUSED = {
  status: 403,
  body: {
    refused: true,
    reason: "This worker's token doesn't allow this.",
  },
};
const refused = (status: number, reason: string) => ({
  status,
  body: { refused: true, reason },
});
const read = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
});
const over = (limit: number) => ({ "content-length": String(limit + 1) });
const MAX_FILE = 5_000_000;

const LEFT_OUT: ReadonlyArray<{ readonly name: string; readonly maybeIdentity: Option.Option<object> }> = [
  { name: "no token", maybeIdentity: Option.none() },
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
];

describe("a file of a run", () => {
  const keep = "/worker/files?run=r1&name=draft.json";
  const post = (body: BodyInit, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", body, headers });

  test("is kept for the run's task, and read by it from then on", async () => {
    const { machine: worker, rowsOf } = await start(SERVER);
    const kept = await worker.fetch(keep, post("the draft"));
    expect(headersOf(kept, "cache-control", "content-type")).toEqual(["no-store", "application/json"]);
    const { name, ref } = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, ref: Schema.String }))((await read(kept)).body, {
      onExcessProperty: "error",
    });
    expect(name).toBe("draft.json");
    expect(await rowsOf("workerFiles")).toEqual([{ ref, name: "draft.json", size: 9, workflow: "review", task: "t1", device: "d1" }]);
    const got = await worker.fetch(`/worker/files?run=r1&ref=${ref}`, {});
    expect([got.status, await got.text()]).toEqual([200, "the draft"]);
    expect(headersOf(got, "cache-control", "content-type")).toEqual(["no-store", "application/octet-stream"]);
  });

  test.each([
    ...[...LEFT_OUT, { name: "a token to add feedback", maybeIdentity: Option.some(intake) }].map((one) => ({ ...one, isStranger: true })),
    {
      name: "another machine's token",
      isStranger: false,
      maybeIdentity: Option.some({
        ...machine,
        accountId: "account-2",
        maybeDeviceId: Option.some("d2"),
      }),
    },
    {
      name: "a compute worker that isn't running",
      isStranger: false,
      maybeIdentity: Option.some(compute),
    },
  ])("is neither kept nor read with $name", async ({ maybeIdentity, isStranger }) => {
    const { as, keepFile, rowsOf, storedFiles } = await start(SERVER);
    const ref = await keepFile({ workflow: "review", task: "t1" });
    expect(await read(await as(maybeIdentity).fetch(keep, post("x")))).toEqual(REFUSED);
    if (isStranger) expect(await read(await as(maybeIdentity).fetch("/worker/files", post("x")))).toEqual(REFUSED);
    expect(await read(await as(maybeIdentity).fetch(`/worker/files?run=r1&ref=${ref}`, {}))).toEqual(REFUSED);
    expect([(await rowsOf("workerFiles")).length, await storedFiles()]).toEqual([1, 1]);
  });

  test("is kept and read by a compute worker while it runs", async () => {
    const { as, keepFile } = await start({ ...SERVER, workerRuns: [run({ device: compute.device })], computeLaunches: [launchOf({})] });
    const ref = await keepFile({ workflow: "review", task: "t1" });
    expect((await as(Option.some(compute)).fetch(keep, post("x"))).status).toBe(200);
    expect((await as(Option.some(compute)).fetch(`/worker/files?run=r1&ref=${ref}`, {})).status).toBe(200);
  });

  test("needs a run and a name of up to 120 characters", async () => {
    const { machine: worker, storedFiles } = await start(SERVER);
    for (const path of ["/worker/files", "/worker/files?run=r1", "/worker/files?name=a", `/worker/files?run=r1&name=${"x".repeat(121)}`]) {
      expect(await read(await worker.fetch(path, post("x")))).toEqual(refused(400, "a file needs a run and a name"));
    }
    for (const path of ["/worker/files", "/worker/files?run=r1", "/worker/files?ref=a"])
      expect(await read(await worker.fetch(path, {}))).toEqual(refused(400, "a file read needs a run and a file"));
    expect(await storedFiles()).toBe(0);
    expect((await worker.fetch(`/worker/files?run=r1&name=${"x".repeat(120)}`, post("x"))).status).toBe(200);
  });

  test("is at most 5 MB, by what the request says and by what it holds", async () => {
    const { machine: worker, storedFiles } = await start(SERVER);
    expect(await read(await worker.fetch(keep, post("x", over(MAX_FILE))))).toEqual(refused(413, "the file is too large"));
    expect(await read(await worker.fetch(keep, post(new Uint8Array(MAX_FILE + 1))))).toEqual(refused(413, "the file is too large"));
    expect(await storedFiles()).toBe(0);
    expect((await worker.fetch(keep, post(new Uint8Array(MAX_FILE)))).status).toBe(200);
  });

  test("of another run or none is refused before the request's body is read", async () => {
    const { machine: worker, storedFiles } = await start(SERVER);
    for (const other of ["other", "gone"])
      expect(await read(await worker.fetch(`/worker/files?run=${other}&name=a`, post("x", over(MAX_FILE))))).toEqual(REFUSED);
    expect(await storedFiles()).toBe(0);
  });

  test("of another task is read only by a step that may read that workflow's tasks", async () => {
    const {
      machine: worker,
      keepFile,
      calls,
    } = await start({ ...SERVER, workerRuns: [run(), run({ run: "r2", step: "check" }), run({ run: "r3", step: "plain" }), run({ run: "r4", step: "gone" })] });
    const tally = await keepFile({ workflow: "tally", task: "t8" });
    const get = async (name: string, ref: string) => (await worker.fetch(`/worker/files?run=${name}&ref=${ref}`, {})).status;
    expect([await get("r1", tally), await get("r2", tally), await get("r3", tally), await get("r4", tally)]).toEqual([403, 200, 403, 403]);
    expect([
      await get("r2", await keepFile({ workflow: "secret", task: "t8" })),
      await get("r2", await keepFile({ workflow: "review", task: "t8" })),
      await get("r2", "gone"),
    ]).toEqual([403, 403, 403]);
    expect(calls.every(({ name, args }) => name === "workflow" && JSON.stringify(args) === JSON.stringify({ workflow: "review" }))).toBe(true);
  });

  test("that storage no longer holds is no file", async () => {
    const { machine: worker, keepFile, app } = await start(SERVER);
    const ref = await keepFile({ workflow: "review", task: "t1" });
    await app.run(async ({ storage, db }) => {
      for (const file of await db.query("workerFiles").withIndex("by_creation_time").take(256)) await storage.delete(file.ref);
    });
    expect(await read(await worker.fetch(`/worker/files?run=r1&ref=${ref}`, {}))).toEqual(refused(404, "no such file"));
  });

  test("is deleted again when the run ended while it was being stored", async () => {
    const { machine: worker, app, rowsOf, storedFiles } = await start(SERVER);
    const forgetRuns = () =>
      app.run(async ({ db }) => {
        for (const { _id } of await db.query("workerRuns").withIndex("by_creation_time").take(256)) await db.delete(_id);
      });
    const body = new ReadableStream(
      {
        pull: async (sent) => {
          await forgetRuns();
          sent.enqueue(new TextEncoder().encode("the draft"));
          sent.close();
        },
      },
      { highWaterMark: 0 },
    );
    expect(await read(await worker.fetch(keep, post(body)))).toEqual(REFUSED);
    expect([await rowsOf("workerFiles"), await storedFiles()]).toEqual([[], 0]);
  });

  test("is recorded under the same limits, whichever route stored it", async () => {
    const { app } = await start(SERVER);
    const ref = await app.run(({ storage }) => storage.store(new Blob(["x"])));
    const sessionToken = await seedSyncedCallerToken(app.run.bind(app), machine, "acme");
    const record = (file: { readonly name: string; readonly size: number }) =>
      app.mutation(makeFunctionReference<"mutation">("workers:recordFile"), {
        run: "r1",
        ref,
        sessionToken,
        ...file,
      });
    for (const file of [
      { name: "x".repeat(121), size: 1 },
      { name: "a", size: MAX_FILE + 1 },
    ]) {
      await expect(record(file)).rejects.toMatchObject({ data: { tag: "WorkerRequestTooLarge", message: "the file is too large" } });
    }
    await record({ name: "x".repeat(120), size: MAX_FILE });
  });
});

describe("a feedback item", () => {
  const add = (item: object, headers: Record<string, string> = {}): readonly [string, RequestInit] => [
    "/worker/feedback",
    { method: "POST", body: JSON.stringify(item), headers },
  ];
  const ITEM = { item: "2026-11-30T10-00-00-first", text: "their words" };
  const adding = async (server: Server) => {
    const started = await start(server);
    return { ...started, adder: started.as(Option.some(intake)) };
  };

  test("becomes one task, with its text in a file", async () => {
    const { adder, rowsOf, findAsked, storedFiles } = await adding(SERVER);
    expect(await read(await adder.fetch(...add(ITEM)))).toEqual({ status: 200, body: { task: "made", added: true } });
    expect(await rowsOf("workerFiles")).toMatchObject([{ name: "item.md", size: 11, workflow: "review", task: "made", device: "d1" }]);
    expect(findAsked("createTask")).toEqual(
      Option.some({
        workflow: "review",
        event: "task",
        fields: { item: ITEM.item, machine: "d1", earlierTries: false },
        files: [{ name: "item.md", ref: expect.any(String) }],
      }),
    );
    const contentHash = new Bun.CryptoHasher("sha256").update(ITEM.text).digest("hex");
    expect(await rowsOf("feedbackItems")).toEqual([{ device: "d1", item: ITEM.item, contentHash, task: "made" }]);
    expect(await storedFiles()).toBe(1);
  });

  test("keeps its earlier tries in a file of their own, where it has any", async () => {
    const { adder, findAsked, rowsOf, storedFiles } = await adding(SERVER);
    await adder.fetch(...add({ ...ITEM, earlierTries: "two drafts" }));
    expect(findAsked("createTask")).toMatchObject(Option.some({ fields: { earlierTries: true }, files: [{ name: "item.md" }, { name: "earlier-tries.md" }] }));
    expect([(await rowsOf("workerFiles")).length, await storedFiles()]).toEqual([2, 2]);
    await adder.fetch(...add({ ...ITEM, item: "second", earlierTries: "" }));
    expect(findAsked("createTask")).toMatchObject(Option.some({ fields: { earlierTries: false }, files: [{ name: "item.md" }] }));
  });

  test("is added once: again it is the same task, and with other words it is refused", async () => {
    const { adder, as, calls, storedFiles } = await adding(SERVER);
    await adder.fetch(...add(ITEM));
    expect(await read(await adder.fetch(...add({ ...ITEM, earlierTries: "two drafts" })))).toEqual({ status: 200, body: { task: "made", added: false } });
    expect(await read(await adder.fetch(...add({ ...ITEM, text: "other words" })))).toEqual({ ...REFUSED, status: 409 });
    expect([calls.length, await storedFiles()]).toEqual([1, 1]);
    expect(
      await read(
        await as(
          Option.some({
            ...intake,
            accountId: "account-intake-2",
            maybeDeviceId: Option.some("d2"),
          }),
        ).fetch(...add({ ...ITEM, text: "other words" })),
      ),
    ).toMatchObject({
      body: { added: true },
    });
  });

  test("is one of at most 300 an hour from a machine", async () => {
    const hour = (count: number, more: object = {}) => Array.from({ length: count }, (_, index) => ({ item: `old-${index}`, ...more }));
    const full = await adding({ ...SERVER, feedbackItems: hour(300) });
    expect(await read(await full.adder.fetch(...add(ITEM)))).toEqual({ ...REFUSED, status: 429 });
    expect([full.calls.length, await full.storedFiles()]).toEqual([0, 0]);
    const free = await adding({ ...SERVER, feedbackItems: [...hour(299), ...hour(5, { device: "d2" }), ...hour(5, { addedAt: Date.now() - 3_600_001 })] });
    expect((await free.adder.fetch(...add(ITEM))).status).toBe(200);
  });

  test.each([...LEFT_OUT, { name: "a token to work", maybeIdentity: Option.some(machine) }])(
    "is refused with $name, before its body is read",
    async ({ maybeIdentity }) => {
      const { as, calls, storedFiles } = await start(SERVER);
      expect(await read(await as(maybeIdentity).fetch(...add(ITEM, over(200_000))))).toEqual(REFUSED);
      expect([calls.length, await storedFiles()]).toEqual([0, 0]);
    },
  );

  test("is recorded only for an intake-authorized caller, whichever route asks", async () => {
    const { app, calls } = await start(SERVER);
    const ref = await app.run(({ storage }) => storage.store(new Blob(["x"])));
    const record = async (identity: object) => {
      if (isTestSyncedCaller(identity)) {
        const sessionToken = await seedSyncedCallerToken(app.run.bind(app), identity, "acme");
        return app.mutation(makeFunctionReference<"mutation">("workers:recordFeedback"), { item: "one", contentHash: "a", ref, size: 1, sessionToken });
      }
      return app.withIdentity(identity).mutation(makeFunctionReference<"mutation">("workers:recordFeedback"), {
        item: "one",
        contentHash: "a",
        ref,
        size: 1,
      });
    };
    for (const wrong of [machine])
      await expect(record(wrong)).rejects.toMatchObject({
        data: { tag: "WorkerRefused" },
      });
    expect(calls).toEqual([]);
    expect(await record(intake)).toEqual({ task: "made", added: true });
  });

  test("is refused by an organization that takes none", async () => {
    const { adder, storedFiles } = await adding({ ...SERVER, settings: { ...SERVER.settings, maybeFeedback: Option.none() } });
    expect(await read(await adder.fetch(...add(ITEM)))).toEqual(REFUSED);
    expect(await storedFiles()).toBe(0);
  });

  test.each([
    { name: "null", body: "null" },
    { name: "a list", body: "[]" },
    { name: "no JSON", body: "{" },
    { name: "without a name", body: JSON.stringify({ text: "x" }) },
    { name: "without words", body: JSON.stringify({ item: "a" }) },
    { name: "with empty words", body: JSON.stringify({ item: "a", text: "" }) },
    { name: "with earlier tries that are no text", body: JSON.stringify({ ...ITEM, earlierTries: 1 }) },
    { name: "with earlier tries of null", body: `{"item":"a","text":"b","earlierTries":null}` },
  ])("is refused as malformed: $name", async ({ body }) => {
    const { adder, storedFiles } = await adding(SERVER);
    expect(await read(await adder.fetch("/worker/feedback", { method: "POST", body }))).toEqual(refused(400, "not a feedback item"));
    expect(await storedFiles()).toBe(0);
  });

  test("is at most 100,000 characters, as are its earlier tries", async () => {
    const { adder, storedFiles } = await adding(SERVER);
    const long = "x".repeat(100_001);
    for (const [item, headers] of [
      [ITEM, over(200_000)],
      [{ ...ITEM, text: "x".repeat(200_000) }, {}],
      [{ ...ITEM, text: long }, {}],
      [{ ...ITEM, earlierTries: long }, {}],
    ] as const) {
      expect(await read(await adder.fetch(...add(item, headers)))).toEqual(refused(413, "the item is too large"));
    }
    expect(await storedFiles()).toBe(0);
    expect((await adder.fetch(...add({ ...ITEM, text: long.slice(1) }))).status).toBe(200);
  });

  test.each([{ item: "" }, { item: "../../x" }, { item: "a b" }, { item: "x".repeat(161) }])(
    "is refused under a name no machine gives one: $item",
    async ({ item }) => {
      const { adder, storedFiles, calls } = await adding(SERVER);
      expect(await read(await adder.fetch(...add({ ...ITEM, item, earlierTries: "two drafts" })))).toEqual(REFUSED);
      expect([calls.length, await storedFiles()]).toEqual([0, 0]);
    },
  );
});

describe("retracting feedback (#22)", () => {
  const retract = (item: string): [string, RequestInit] => ["/worker/feedback/retract", { method: "POST", body: JSON.stringify({ item }) }];
  const withRetraction: Server = {
    ...SERVER,
    withdrawsFeedback: true,
    feedbackItems: [{ device: "d1", item: "2026-12-26-oops", task: "t0" }],
    settings: {
      ...SERVER.settings,
      maybeFeedback: Option.map(SERVER.settings.maybeFeedback, (feedback) => ({
        ...feedback,
        maybeRetraction: Option.some({ endState: "retracted", keepWhenEndedAs: ["installed"], changesThatStay: {} }),
      })),
    },
  };

  test("answers 404 when retraction is not configured (Option.none())", async () => {
    const { as, calls } = await start(SERVER);
    expect(await read(await as(Option.some(intake)).fetch(...retract("2026-12-26-oops")))).toEqual(refused(404, "this organization doesn't retract feedback"));
    expect(calls).toEqual([]);
  });

  test("withdraws only the delivering device's item under an intake token for the feedback workflow", async () => {
    const { as, findAsked } = await start(withRetraction);
    expect(await read(await as(Option.some(intake)).fetch(...retract("2026-12-26-oops")))).toEqual({
      status: 200,
      body: { outcome: "retracted", task: "t0", changesThatStay: [] },
    });
    expect(findAsked("withdrawTask")).toMatchObject(Option.some({ workflow: "review", task: "t0", endState: "retracted" }));
    expect(await read(await as(Option.some({ ...intake, maybeDeviceId: Option.some("d2") })).fetch(...retract("2026-12-26-oops")))).toEqual({
      status: 404,
      body: { outcome: "notFound" },
    });
    expect(await read(await as(Option.some(machine)).fetch(...retract("2026-12-26-oops")))).toEqual(REFUSED);
    const restricted = await start({
      ...withRetraction,
      settings: { ...withRetraction.settings, maybeWorkerWorkflows: Option.some({ work: ["review"], intake: ["tally"] }) },
    });
    expect(await read(await restricted.as(Option.some(intake)).fetch(...retract("2026-12-26-oops")))).toEqual(REFUSED);
    expect(restricted.calls).toEqual([]);
  });
});

describe("feedback status (#92)", () => {
  const statusOf = (item: string): [string, RequestInit] => [`/worker/feedback?item=${item}`, {}];
  const withStatus: Server = {
    ...SERVER,
    tellsFeedbackStatus: true,
    feedbackItems: [{ device: "d1", item: "2026-12-26-oops", task: "t0" }],
  };

  test("answers 404 when taskStatus is not wired (Option.none())", async () => {
    const { as, calls } = await start(SERVER);
    const notOffered = refused(404, "this organization doesn't tell what became of feedback");
    expect(await read(await as(Option.some(intake)).fetch(...statusOf("2026-12-26-oops")))).toEqual(notOffered);
    expect(calls).toEqual([]);
  });

  test("answers only the delivering device's item under an intake token for the feedback workflow", async () => {
    const { as, findAsked } = await start(withStatus);
    expect(await read(await as(Option.some(intake)).fetch(...statusOf("2026-12-26-oops")))).toEqual({
      status: 200,
      body: { outcome: "queued", task: "t0", step: "draft" },
    });
    expect(findAsked("taskStatus")).toEqual(Option.some({ workflow: "review", task: "t0" }));
    expect(await read(await as(Option.some({ ...intake, maybeDeviceId: Option.some("d2") })).fetch(...statusOf("2026-12-26-oops")))).toEqual({
      status: 404,
      body: { outcome: "notFound" },
    });
    expect(await read(await as(Option.some(machine)).fetch(...statusOf("2026-12-26-oops")))).toEqual(REFUSED);
    const restricted = await start({
      ...withStatus,
      settings: { ...withStatus.settings, maybeWorkerWorkflows: Option.some({ work: ["review"], intake: ["tally"] }) },
    });
    expect(await read(await restricted.as(Option.some(intake)).fetch(...statusOf("2026-12-26-oops")))).toEqual(REFUSED);
    expect(restricted.calls).toEqual([]);
  });
});
