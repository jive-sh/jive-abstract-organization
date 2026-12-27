import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Array, Option, Schema, Struct } from "effect";
import { localBackend } from "../integration/local-backend";
import { NULL } from "../test/callers";
import { makeKeys, signedWith } from "./keys";

/**
 * What a worker's token opens, on a real Convex backend. The tokens are made here with a key pair of this run's own, so
 * nothing but this test can make one the backend trusts.
 */
const keys = await makeKeys();
const { url, site, asAdmin } = localBackend({
  name: "worker",
  app: resolve(import.meta.dir, "convex"),
  port: 3262,
  prepare: async () => {
    await Bun.write(resolve(import.meta.dir, "convex/keys.ts"), keys.module);
  },
});

const now = () => Math.floor(Date.now() / 1000);
const claims = (change: object = {}) => ({
  iss: "https://api.jive.sh",
  aud: "jive-organization:fixture",
  sub: "account1",
  organization: "fixture",
  device: "device-1",
  deviceName: "testbox",
  purpose: "work",
  workflows: ["skillRefinement"],
  iat: now(),
  exp: now() + 600,
  ...change,
});
const tokenOf = async (change: object = {}) => Option.some(await signedWith(keys.own, claims(change)));
type MaybeToken = Option.Option<string>;

type Kind = "query" | "mutation" | "action";
interface Call {
  readonly name: string;
  readonly kind: Kind;
  readonly args: object;
}
const ask = (maybeToken: MaybeToken, { name, kind, args }: Call): Promise<unknown> => {
  const client = new ConvexHttpClient(url);
  if (Option.isSome(maybeToken)) client.setAuth(maybeToken.value);
  if (kind === "query") return client.query(makeFunctionReference<"query">(`workers:${name}`), { ...args });
  return kind === "mutation"
    ? client.mutation(makeFunctionReference<"mutation">(`workers:${name}`), { ...args })
    : client.action(makeFunctionReference<"action">(`workers:${name}`), { ...args });
};
const change = async (maybeToken: MaybeToken, name: string, args: object) => ask(maybeToken, { name, kind: "mutation", args });
const flow = { workflow: "skillRefinement" };
/** Each worker call, with the arguments it takes. */
const CALLS: ReadonlyArray<Call> = [
  { name: "take", kind: "mutation", args: { steps: [{ ...flow, step: "reader" }], leaseMs: 60_000 } },
  { name: "complete", kind: "mutation", args: { ...flow, run: "r", endState: "done" } },
  { name: "fail", kind: "mutation", args: { ...flow, run: "r", error: "e" } },
  { name: "heartbeat", kind: "mutation", args: { ...flow, run: "r", leaseMs: 60_000 } },
  { name: "findTasks", kind: "query", args: { ...flow, run: "r", in: "skillRefinement", limit: 1 } },
  { name: "budgets", kind: "query", args: {} },
];
const Run = Schema.Struct({ run: Schema.String, task: Schema.Struct({ id: Schema.String }) });
const takeRun = async (device: string, step = "reader"): Promise<string> =>
  Schema.decodeUnknownSync(Run)(await change(await tokenOf({ device }), "take", { steps: [{ ...flow, step }], leaseMs: 60_000 })).run;
const Asked = Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.Record(Schema.String, Schema.Unknown) }));
/** What reached the organization's workflow functions under one name, in order. */
const reached = async (name: string) =>
  Schema.decodeUnknownSync(Asked)(await asAdmin("workflows:calls"))
    .filter((one) => one.name === name)
    .map(({ args }) => args);

describe("nothing opens", () => {
  test.each([
    { name: "no token", token: () => Promise.resolve(Option.none()) },
    { name: "another organization's audience", token: () => tokenOf({ aud: "jive-organization:other" }) },
    { name: "another issuer", token: () => tokenOf({ iss: "https://evil.test" }) },
    { name: "a token that has ended", token: () => tokenOf({ iat: now() - 1200, exp: now() - 600 }) },
    { name: "a token another key signed", token: async () => Option.some(await signedWith(keys.other, claims())) },
    { name: "the intake purpose", token: () => tokenOf({ purpose: "intake" }) },
    { name: "a purpose Jive adds later", token: () => tokenOf({ purpose: "reader" }) },
    { name: "no purpose", token: async () => Option.some(await signedWith(keys.own, Struct.omit(claims(), ["purpose"]))) },
    { name: "another organization in the claim", token: () => tokenOf({ organization: "other" }) },
    { name: "no device", token: async () => Option.some(await signedWith(keys.own, Struct.omit(claims(), ["device"]))) },
    { name: "an empty device", token: () => tokenOf({ device: "" }) },
    { name: "no workflows", token: () => tokenOf({ workflows: [] }) },
    { name: "workflows that aren't a list", token: () => tokenOf({ workflows: "skillRefinement" }) },
  ])("for $name", async ({ token }) => {
    const maybeToken = await token();
    for (const call of CALLS) await expect(ask(maybeToken, call)).rejects.toThrow();
  });

  test("for a token of another workflow, but the budgets of its own, which are none here", async () => {
    const maybeToken = await tokenOf({ workflows: ["otherFlow"] });
    for (const call of CALLS.filter(({ name }) => name !== "budgets")) await expect(ask(maybeToken, call)).rejects.toThrow();
    expect(await ask(maybeToken, { name: "budgets", kind: "query", args: {} })).toEqual([]);
  });
});

test("a work token takes a task under its device's own name, whatever the caller asks", async () => {
  await change(await tokenOf({ device: "device-take" }), "take", { steps: [{ ...flow, step: "reader" }], leaseMs: 60_000, worker: "someone-else" });
  const workers = (await reached("take")).map(({ worker }) => worker);
  expect(workers).toContain("device-take");
  expect(workers).not.toContain("someone-else");
});

describe("a run", () => {
  const NOT_ITS = "isn't this device's";

  test("belongs to the device that took it: another device, with its own valid token, is refused", async () => {
    const run = await takeRun("device-a");
    const maybeOther = await tokenOf({ device: "device-b" });
    for (const call of CALLS.filter(({ args }) => "run" in args))
      await expect(ask(maybeOther, { ...call, args: { ...call.args, run } })).rejects.toThrow(NOT_ITS);
    const maybeOwn = await tokenOf({ device: "device-a" });
    expect(await change(maybeOwn, "heartbeat", { ...flow, run, leaseMs: 60_000 })).toEqual(NULL);
    expect(await change(maybeOwn, "complete", { ...flow, run, endState: "done" })).toEqual(NULL);
  });

  test("that nobody took through these functions is refused, even by a valid token", async () => {
    await expect(change(await tokenOf(), "heartbeat", { ...flow, run: "r-unknown", leaseMs: 60_000 })).rejects.toThrow(NOT_ITS);
  });

  test("calls a resource as its own workflow and step, and only by the device that took it", async () => {
    const run = await takeRun("device-resource");
    const args = { run, resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } };
    const call = async (token: Promise<MaybeToken>) => ask(await token, { name: "resourceCall", kind: "action", args });
    expect(await call(tokenOf({ device: "device-resource" }))).toEqual({ status: "found", asked: { ...flow, step: "reader", ...args } });
    await expect(call(tokenOf({ device: "device-other" }))).rejects.toThrow(NOT_ITS);
    await expect(call(tokenOf({ device: "device-resource", purpose: "intake" }))).rejects.toThrow();
    await expect(call(Promise.resolve(Option.none()))).rejects.toThrow();
  });

  test("is of the workflow that is named, and the other workflows a call names are the token's", async () => {
    const run = await takeRun("device-c");
    const maybeOwn = await tokenOf({ device: "device-c" });
    const done = { ...flow, run, endState: "done" };
    for (const wrong of [{ workflow: "secretFlow" }, { others: [{ workflow: "secretFlow", task: "t", note: "n" }] }, { others: [{ task: "t", note: "n" }] }])
      await expect(change(maybeOwn, "complete", { ...done, ...wrong })).rejects.toThrow();
    await expect(ask(maybeOwn, { name: "findTasks", kind: "query", args: { ...flow, run, in: "secretFlow", limit: 1 } })).rejects.toThrow();
    expect(await ask(maybeOwn, { name: "budgets", kind: "query", args: {} })).toEqual([{ ...flow, budgets: { agents: 1, cpu: 1 } }]);
  });
});

const send = (maybeToken: MaybeToken, path: string, init: RequestInit = {}) =>
  fetch(`${site}${path}`, {
    ...init,
    redirect: "error",
    headers: Option.match(maybeToken, { onNone: () => ({}), onSome: (token) => ({ authorization: `Bearer ${token}` }) }),
  });

describe("a file", () => {
  const Stored = Schema.Struct({ ref: Schema.String, name: Schema.String });
  const store = async (maybeToken: MaybeToken, run: string, name: string, body: string) => {
    const response = await send(maybeToken, `/worker/files?run=${run}&name=${name}`, { method: "POST", body });
    expect(response.status).toBe(200);
    const answer = await response.text();
    expect(answer).not.toContain("http");
    return Schema.decodeUnknownSync(Schema.fromJsonString(Stored))(answer);
  };

  test("is read only through a run of its task, by its device, and no answer carries an address", async () => {
    const run = await takeRun("device-d");
    const maybeOwn = await tokenOf({ device: "device-d" });
    const { ref, name } = await store(maybeOwn, run, "draft.json", "the draft");
    expect(name).toBe("draft.json");
    const read = (maybeToken: MaybeToken, through: string) => send(maybeToken, `/worker/files?run=${through}&ref=${ref}`);
    expect(await (await read(maybeOwn, run)).text()).toBe("the draft");
    const [maybeAnothers, another] = [await tokenOf({ device: "device-e" }), await takeRun("device-e", "lonely")];
    for (const { who, through, maybeToken } of [
      { who: "no token", through: run, maybeToken: Option.none() },
      { who: "another device", through: run, maybeToken: maybeAnothers },
      { who: "another device's own run", through: another, maybeToken: maybeAnothers },
      { who: "the intake purpose", through: run, maybeToken: await tokenOf({ device: "device-d", purpose: "intake" }) },
      { who: "another organization", through: run, maybeToken: await tokenOf({ device: "device-d", aud: "jive-organization:other" }) },
      { who: "an unknown run", through: "r-unknown", maybeToken: maybeOwn },
    ])
      expect({ who, status: (await read(maybeToken, through)).status }).toEqual({ who, status: 403 });
    // A run of a step whose access lists the workflow may read other tasks' files; one of a step that lists none may not.
    expect((await read(maybeOwn, await takeRun("device-d"))).status).toBe(200);
    expect((await read(maybeOwn, await takeRun("device-d", "lonely"))).status).toBe(403);
  });

  test("is reported only by a run of the task it was stored for", async () => {
    const [run, other] = [await takeRun("device-f"), await takeRun("device-f")];
    const maybeOwn = await tokenOf({ device: "device-f" });
    const { ref } = await store(maybeOwn, other, "a", "x");
    const report = (by: string) => change(maybeOwn, "complete", { ...flow, run: by, endState: "done", files: [{ name: "a", ref }] });
    await expect(report(run)).rejects.toThrow("wasn't stored for its task");
    expect(await report(other)).toEqual(NULL);
  });
});

describe("a feedback item", () => {
  const Added = Schema.Struct({ task: Schema.String, added: Schema.Boolean });
  const addAs = (maybeToken: MaybeToken, body: unknown) => send(maybeToken, "/worker/feedback", { method: "POST", body: JSON.stringify(body) });
  const add = async (body: unknown, more: object = {}) => addAs(await tokenOf({ purpose: "intake", ...more }), body);
  const added = async (body: unknown, device: string) => Schema.decodeUnknownSync(Added)(await (await add(body, { device })).json());
  const Task = Schema.Struct({ workflow: Schema.String, fields: Schema.Unknown, files: Schema.Array(Schema.Struct({ name: Schema.String })) });
  const lastTask = async () => {
    const { files, ...task } = Schema.decodeUnknownSync(Task)(Option.getOrThrow(Array.last(await reached("createTask"))));
    return { ...task, files: files.map(({ name }) => name) };
  };

  test("is added once: the same item and text again is the same task, and other content is refused", async () => {
    const item = "2026-11-30T10-00-00-first";
    const first = await added({ item, text: "some words" }, "device-g");
    expect(first.added).toBe(true);
    expect(await lastTask()).toEqual({ ...flow, fields: { item, machine: "testbox", earlierTries: false }, files: ["item.md"] });
    expect(await added({ item, text: "some words" }, "device-g")).toEqual({ task: first.task, added: false });
    expect((await add({ item, text: "other words" }, { device: "device-g" })).status).toBe(409);
    // Another machine's item of the same name is its own.
    expect((await added({ item, text: "other words" }, "device-h")).added).toBe(true);
  });

  test("that is imported keeps its earlier tries as a file of its own", async () => {
    const item = "2026-11-20T07-12-20-imported";
    expect((await added({ item, text: "some words", earlierTries: "after 2 drafts, no candidate wins" }, "device-i")).added).toBe(true);
    expect(await lastTask()).toEqual({ ...flow, fields: { item, machine: "testbox", earlierTries: true }, files: ["item.md", "earlier-tries.md"] });
  });

  test("is refused when it isn't well formed or too large, or its token is for something else", async () => {
    const good = { item: "2026-11-30T10-00-00-x", text: "x" };
    for (const wrong of [{ purpose: "work" }, { purpose: "reader" }, { aud: "jive-organization:other" }, { workflows: ["otherFlow"] }])
      expect((await add(good, wrong)).status).toBe(403);
    expect((await addAs(Option.none(), good)).status).toBe(403);
    expect((await add({ ...good, item: "../../x" })).status).toBe(403);
    for (const body of [{ text: "x" }, { item: good.item }, "not an object"]) expect((await add(body)).status).toBe(400);
    expect((await add({ ...good, text: "x".repeat(150_000) })).status).toBe(413);
  });
});

test("the functions a token can't reach stay internal", async () => {
  const maybeOwn = await tokenOf();
  for (const name of ["runAllowed", "fileAllowed", "recordFile", "recordFeedback", "forgetFile"]) {
    for (const kind of ["mutation", "query"] as const) await expect(ask(maybeOwn, { name, kind, args: {} })).rejects.toThrow("Could not find public function");
  }
});
