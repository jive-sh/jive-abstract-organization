import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Option, Record } from "effect";
import type { GetObjectResult } from "jive-resource-provider-object-store";
import { ORGANIZATION } from "./callers";
import { BOUND, CODE_ID, SERVER, start, type Server } from "./workflow-server";

/** What a run may do with the resources its step lists: which it reaches, and the connector's function it calls on one. */
const running = { run: "r1", status: "running", workflow: "review", step: "write" };
const RUNNING: Server = { ...SERVER, runs: { r1: running } };
const CHOICE = { resource: "opus", model: "big", connector: "The claude" };
const GROUPS = {
  writer: {
    kind: "agent",
    choices: [
      { resource: "opus", model: "big" },
      { resource: "spare", model: "small" },
    ],
  },
  judging: { kind: "decision", choices: [{ resource: "judge", model: "jev" }] },
};
/** A run that took the first model of its step's group, and one of a step that names its models without a group. */
const TAKEN: Server = {
  ...SERVER,
  maybeGroup: Option.some("writer"),
  groups: GROUPS,
  runs: { r1: { ...running, modelChoice: CHOICE } },
  claims: [{ model: "big" }],
};
const LEGACY: Server = { ...RUNNING, isAgent: true, claims: [{}] };
const org = { organization: ORGANIZATION };

const call = async (server: Server, args: object) => {
  const { act, calls } = await start(server);
  return { answer: await act("callResource", { workflow: "review", step: "write", run: "r1", ...args }), calls };
};
const no = (reason: string) => ({ status: "refused", reason: expect.stringContaining(reason) });
const get = { resource: "code", module: "repositories", function: "get" };
const generate = { resource: "opus", module: "inference", function: "generate", args: { model: "big", prompt: "hello" } };
const classify = { resource: "judge", module: "classifiers", function: "classify", args: { state: { text: "turn" } } };

describe("a run's call", () => {
  test("runs the connector's function on what is bound with { connection, organization, ... } and zero caller", async () => {
    for (const args of [{}, { args: { id: "acme/app" } }, { args: { id: "Acme/App" } }]) {
      expect(await call(RUNNING, { ...get, ...args })).toEqual({
        answer: { status: "found" },
        calls: [{ name: "repositories.get", args: { id: CODE_ID, connection: "g1", ...org } }],
      });
    }
    const mixed = { ...RUNNING, bindings: [{ ...BOUND.code, instance: "Acme/App" }] };
    expect((await call(mixed, { ...get, args: { id: "acme/APP" } })).calls).toMatchObject([{ args: { id: CODE_ID } }]);
    expect((await call(RUNNING, classify)).calls).toEqual([{ name: "classifiers.classify", args: { ...classify.args, id: "jev", connection: "a1", ...org } }]);
  });

  test("refuses mixed-version connector calls: outgoing calls carry { connection, organization, id } and legacy caller connectors reject", async () => {
    const legacyConnector: Server = {
      ...RUNNING,
      maybeConnectorArgs: Option.some({
        connection: v.string(),
        caller: v.object({ organization: v.string(), holder: v.string() }),
        id: v.string(),
      }),
    };
    const { act, calls } = await start(legacyConnector);
    await expect(act("callResource", { workflow: "review", step: "write", run: "r1", ...get })).rejects.toThrow(/ArgumentValidationError|Validator error/);
    expect(calls).toEqual([]);
  });

  test("asks the model the run took, by its own instance", async () => {
    expect(await call(TAKEN, generate)).toEqual({
      answer: { status: "found" },
      calls: [{ name: "inference.generate", args: { ...generate.args, id: "one", connection: "a1", ...org } }],
    });
    const { calls } = await call(LEGACY, { ...generate, args: { prompt: "hello", id: "two" } });
    expect(calls).toEqual([{ name: "inference.generate", args: { prompt: "hello", id: "one", connection: "a1", ...org } }]);
  });

  test("asks the classifier the run took only as that model", async () => {
    const judged: Server = {
      ...TAKEN,
      maybeGroup: Option.some("judging"),
      lists: ["judge"],
      runs: { r1: { ...running, modelChoice: { resource: "judge", model: "jev", connector: "The claude" } } },
      claims: [
        { resource: "judge", instance: "jev", model: "jev", binding: { connection: "models:a1", provider: "classifier", type: "classifier", instance: "jev" } },
      ],
    };
    expect((await call(judged, classify)).calls).toEqual([{ name: "classifiers.classify", args: { ...classify.args, id: "jev", connection: "a1", ...org } }]);
    expect(await call({ ...judged, claims: [] }, classify)).toEqual({ answer: no("the run did not take this inference resource"), calls: [] });
  });

  test("reads the filesystem its step is bound to, and does nothing else on a compute connector", async () => {
    const files = { resource: "data", module: "filesystems", function: "get" };
    for (const args of [{}, { args: { id: "pool/data" } }])
      expect((await call(RUNNING, { ...files, ...args })).calls).toEqual([{ name: "filesystems.get", args: { id: "pool/data", connection: "c1", ...org } }]);
    for (const other of [{ args: { id: "pool/other" } }, { function: "remove", args: { id: "pool/data" } }, { module: "repositories" }]) {
      expect(await call(RUNNING, { ...files, ...other })).toEqual({
        answer: { status: "refused", reason: "A step can read only its bound filesystem." },
        calls: [],
      });
    }
  });

  const ready: GetObjectResult = {
    status: "ready",
    url: "https://storage.example/report.json?signed",
    expiresAt: 1_900_000_000_000,
    headers: { "if-match": '"etag-1"', "X-Signed": " kept as it is " },
    version: "etag-1",
  };
  const answers: ReadonlyArray<{ readonly name: string; readonly answer: GetObjectResult }> = [
    { name: "a download with the headers to send with it", answer: ready },
    { name: "a download that needs no headers", answer: { ...ready, headers: {} } },
    { name: "that there is no such object", answer: { status: "missing" } },
  ];
  test.each([...answers])("answers what the bucket's connector does, unchanged: $name", async ({ answer }) => {
    const bucket = {
      workflow: "review",
      resource: "inputs",
      provider: "object-store",
      type: "bucket",
      connection: "compute:c1",
      instance: "account-1/default/reports",
    };
    const server: Server = {
      ...RUNNING,
      resources: { inputs: { provider: "object-store", type: "bucket", permissions: ["read"] } },
      lists: ["inputs"],
      bindings: [bucket],
      answers: { "buckets.getObject": answer },
    };
    expect(await call(server, { resource: "inputs", module: "buckets", function: "getObject", args: { key: "report.json" } })).toStrictEqual({
      answer,
      calls: [{ name: "buckets.getObject", args: { key: "report.json", id: bucket.instance, connection: "c1", ...org } }],
    });
  });

  const notCallable = "is not a resource function a caller may call";
  const names = "a call's arguments are an object, and never name the connection, organization, or caller: this server does";
  const outside = "The requested operation is outside this resource binding.";
  test.each([
    { name: "a connection's own function", args: { module: "connection", function: "allow" }, reason: `connection.allow ${notCallable}` },
    { name: "the sign-in's", args: { module: "deviceSignIn", function: "start" }, reason: `deviceSignIn.start ${notCallable}` },
    { name: "a resource's setup", args: { function: "setup" }, reason: "setup runs only through organization deploy setup." },
    { name: "arguments that name the caller", args: { args: { caller: { holder: "account:owner" } } }, reason: names },
    { name: "arguments that name the organization", args: { args: { organization: "other" } }, reason: names },
    { name: "arguments that name the connection", args: { args: { connection: "g2" } }, reason: names },
    { name: "another repository", args: { args: { id: "acme/other" } }, reason: outside },
    { name: "what the workflow doesn't declare to do", args: { function: "remove" }, reason: outside },
    { name: "every repository", args: { function: "list" }, reason: outside },
    { name: "another type of the same connector", args: { module: "organizations" }, reason: outside },
    { name: "a resource its step doesn't list", args: { resource: "judge" }, reason: "does not list the resource judge in its access" },
    { name: "a step the workflow doesn't have", args: { step: "gone" }, reason: "review has no step gone on this organization's server" },
    { name: "a run that has ended", args: { run: "r2" }, reason: "the resource call does not belong to the current run" },
    { name: "a run nobody knows", args: { run: "gone" }, reason: "the resource call does not belong to the current run" },
  ])("is refused for $name, and reaches no connector", async ({ args, reason }) => {
    const server = { ...RUNNING, lists: ["code"], runs: { r1: running, r2: { ...running, status: "ended" } } };
    expect(await call(server, { ...get, ...args })).toEqual({ answer: { status: "refused", reason: expect.stringContaining(reason) }, calls: [] });
  });

  test("generates with nothing but a model", async () => {
    expect(await call(RUNNING, { ...get, module: "inference", function: "generate" })).toEqual({
      answer: no("inference requires the run's selected model resource"),
      calls: [],
    });
  });

  test("is refused without a run", async () => {
    const { act, calls } = await start({ ...RUNNING, isAgent: true });
    const asked = { workflow: "review", step: "write" };
    expect(await act("callResource", { ...asked, ...get })).toEqual(no("resource calls require a running step"));
    expect(await act("callResource", { ...asked, ...generate })).toEqual(no("requires a running step's model selection"));
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "another model than the run took", server: TAKEN, args: { model: "small" }, reason: outside },
    { name: "no model by name", server: TAKEN, args: {}, reason: outside },
    { name: "another instance of it", server: TAKEN, args: { model: "big", id: "one" }, reason: outside },
    {
      name: "a model without room",
      server: { ...TAKEN, capacity: () => ({ available: false }) },
      args: { model: "big" },
      reason: "the claimed model is no longer authorized or available",
    },
    { name: "a model it never took", server: { ...LEGACY, claims: [] }, args: {}, reason: "the run did not take this inference resource" },
    {
      name: "a model of a run that has ended",
      server: { ...LEGACY, runs: { r1: { ...running, status: "ended" } } },
      args: {},
      reason: "the inference resource requires a live run of this step",
    },
    { name: "a model from a step that is no agent's", server: RUNNING, args: {}, reason: "inference requires the run's selected model resource" },
  ])("generates nothing for $name", async ({ server, args, reason }) => {
    expect(await call(server, { ...generate, args })).toEqual({ answer: { status: "refused", reason }, calls: [] });
  });
});

describe("what a run reaches", () => {
  const ofRun = async (server: Server, args: object) => (await start(server)).read("resourceOfRun", { workflow: "review", step: "write", run: "r1", ...args });
  const { workflow: _workflow, resource: _resource, ...code } = BOUND.code;
  const { workflow: _other, resource: _named, ...jev } = BOUND.judge;
  const opus = { connection: "models:a1", provider: "agentic", type: "generative-inference", instance: "one" };

  test("is what its step's resource is bound to, with the model it took", async () => {
    expect(await ofRun(RUNNING, { resource: "code" })).toEqual({ status: "bound", bound: code });
    expect(await ofRun(TAKEN, { resource: "opus" })).toEqual({ status: "bound", bound: opus, model: "big", modelInstance: "one" });
    expect(await ofRun(LEGACY, { resource: "opus" })).toEqual({ status: "bound", bound: opus, modelInstance: "one" });
    expect(await ofRun(RUNNING, { resource: "judge" })).toEqual({ status: "bound", bound: jev });
  });

  test("is no resource to generate with but the model it took", async () => {
    expect(await ofRun(RUNNING, { resource: "code", generation: true })).toEqual(no("inference requires the run's selected model resource"));
    expect(await ofRun(RUNNING, { resource: "opus" })).toEqual(no("inference requires the run's selected model resource"));
    expect(await ofRun(TAKEN, { resource: "spare" })).toEqual(no("the run did not take this inference resource"));
  });

  test.each([
    { name: "of another workflow", run: { ...running, workflow: "tally" } },
    { name: "of another step", run: { ...running, step: "check" } },
    { name: "that has ended", run: { ...running, status: "ended" } },
  ])("is nothing for a run $name", async ({ run }) => {
    expect(await ofRun({ ...RUNNING, runs: { r1: run } }, { resource: "code" })).toEqual(no("the resource call does not belong to the current run"));
  });

  test("is no classifier beside the model a run chose, unless its step names it", async () => {
    const chose = { ...RUNNING, runs: { r1: { ...running, modelChoice: CHOICE } } };
    expect(await ofRun(chose, { resource: "judge" })).toEqual(no("the resource call does not belong to the current run"));
    expect(await ofRun(chose, { resource: "code" })).toEqual({ status: "bound", bound: code });
    expect(await ofRun(TAKEN, { resource: "judge" })).toEqual(no("the run did not take this inference resource"));
  });

  const claim = (more: object) => [{ model: "big", binding: { ...opus, ...more } }];
  test.each([
    { name: "connection", claims: claim({ connection: "models:a2" }) },
    { name: "instance", claims: claim({ instance: "two" }) },
    { name: "provider", claims: claim({ provider: "classifier" }) },
    { name: "type", claims: claim({ type: "classifier" }) },
    { name: "pin", claims: claim({ immutableId: "x" }) },
  ])("is no model whose $name changed after the run took it", async ({ claims }) => {
    expect(await ofRun({ ...TAKEN, claims }, { resource: "opus" })).toEqual(no("the inference resource binding changed after the run took it"));
  });

  test.each([
    { name: "the run chose another resource's", server: { ...TAKEN, runs: { r1: { ...running, modelChoice: { ...CHOICE, resource: "spare" } } } } },
    {
      name: "the run chose the same of another resource's",
      server: {
        ...TAKEN,
        groups: {
          writer: {
            kind: "agent",
            choices: [
              { resource: "opus", model: "big" },
              { resource: "spare", model: "big" },
            ],
          },
        },
        runs: { r1: { ...running, modelChoice: { ...CHOICE, resource: "spare" } } },
      },
    },
    { name: "neither the run nor the claim names one", server: { ...TAKEN, runs: { r1: running }, claims: [{}] } },
    { name: "the run chose none of a step without a group", server: { ...LEGACY, claims: [{ model: "big" }] } },
    { name: "the run chose another", server: { ...TAKEN, runs: { r1: { ...running, modelChoice: { ...CHOICE, model: "small" } } } } },
    { name: "the run chose none", server: { ...TAKEN, runs: { r1: running } } },
    { name: "the claim names none", server: { ...TAKEN, claims: [{}] } },
    { name: "the run is another workflow's", server: { ...TAKEN, runs: { r1: { ...running, workflow: "tally", modelChoice: CHOICE } } } },
    { name: "its step names no group any more", server: { ...TAKEN, maybeGroup: Option.none(), isAgent: true } },
    { name: "its group is gone", server: { ...TAKEN, groups: Record.remove(GROUPS, "writer") } },
  ])("is no model where $name", async ({ server }) => {
    expect(await ofRun(server, { resource: "opus" })).toEqual(no("the claimed model is no longer authorized or available"));
  });

  test("is no model of a run of another step", async () => {
    expect(await ofRun({ ...TAKEN, runs: { r1: { ...running, step: "check", modelChoice: CHOICE } } }, { resource: "opus" })).toEqual(
      no("the inference resource requires a live run of this step"),
    );
  });
});
