import { describe, expect, test } from "bun:test";
import { Array, Option } from "effect";
import { canonicalBindingId, findBoundArguments, type BoundCall } from "../app/workflows/resource-call";

/** What a run's call reaches: only the instance its workflow is bound to, by the operations the workflow declared a permission for. */
const call =
  (provider: string, type: string, instance: string, permissions: ReadonlyArray<string>, module: string) =>
  (operation: string, args: Readonly<Record<string, unknown>> = {}, more: Taken = NONE): Option.Option<unknown> =>
    findBoundArguments({ binding: { provider, type, connection: "c:1", instance }, permissions, module, operation, args, ...more });
type Taken = Pick<BoundCall, "maybeModel" | "maybeModelInstance">;
const NONE: Taken = { maybeModel: Option.none(), maybeModelInstance: Option.none() };

describe("a call on a bound repository", () => {
  const repository = call("git-host", "repository", "acme/app", ["read", "write-source", "administer"], "repositories");

  test("is on that repository, named or not, in any case", () => {
    expect(repository("get")).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("get", { id: "Acme/App" })).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("update", { changes: { description: "New." } })).toEqual(Option.some({ id: "acme/app", changes: { description: "New." } }));
  });

  test.each([
    { name: "names another", operation: "get", args: { id: "acme/other" } },
    { name: "names none that can be one", operation: "get", args: { id: 1 } },
    { name: "sends more than an id", operation: "get", args: { id: "acme/app", ref: "main" } },
    { name: "lists", operation: "list", args: {} },
    { name: "renames it", operation: "update", args: { changes: { name: "other" } } },
    { name: "changes nothing it says", operation: "update", args: {} },
    { name: "creates another", operation: "create", args: { spec: { organization: "acme", name: "other" } } },
    { name: "creates nothing it says", operation: "create", args: { spec: "acme/app" } },
    { name: "is no operation of a repository", operation: "paint", args: {} },
    { name: "is a word of the language", operation: "constructor", args: {} },
  ])("is refused when it $name", ({ operation, args }) => {
    expect(repository(operation, args)).toEqual(Option.none());
  });

  test("is refused without the permission the operation needs", () => {
    const reader = call("git-host", "repository", "acme/app", ["read"], "repositories");
    expect(Option.isSome(reader("get"))).toBe(true);
    expect(reader("update", { changes: { description: "New." } })).toEqual(Option.none());
    expect(call("git-host", "repository", "acme/app", ["root"], "repositories")("get")).toEqual(Option.none());
  });

  test.each([{ instance: "*" }, { instance: "" }, { instance: "acme" }])(
    'is refused when it is bound to "$instance", which is no one repository',
    ({ instance }) => {
      expect(call("git-host", "repository", instance, ["read"], "repositories")("get")).toEqual(Option.none());
    },
  );

  test("reads the default branch's head and commits, deletions included, by their own permissions", () => {
    const pin = { repositoryImmutableId: "11", ownerImmutableId: "22" };
    const commit = {
      ...pin,
      branch: "main",
      expectedHead: "a".repeat(40),
      title: "Install a change",
      files: [{ path: "one/SKILL.md", contents: "text" }],
      deletions: [{ path: "two/SKILL.md" }],
    };
    expect(repository("defaultBranchHead")).toEqual(Option.some({ id: "acme/app" }));
    expect(repository("defaultBranchHead", { pin })).toEqual(Option.some({ pin, id: "acme/app" }));
    expect(repository("archiveLink", { ref: "a".repeat(40) })).toEqual(Option.some({ ref: "a".repeat(40), id: "acme/app" }));
    expect(repository("commitSource", commit)).toEqual(Option.some({ ...commit, id: "acme/app" }));
    const reader = call("git-host", "repository", "acme/app", ["read"], "repositories");
    expect(Option.isSome(reader("defaultBranchHead"))).toBe(true);
    expect(reader("commitSource", commit)).toEqual(Option.none());
    expect(repository("commitSource", { ...commit, renames: [] })).toEqual(Option.none());
  });

  test("is refused in another module, and of a provider or type nobody knows", () => {
    expect(call("git-host", "repository", "acme/app", ["read"], "organizations")("get")).toEqual(Option.none());
    expect(call("git-host", "wiki", "acme/app", ["read"], "wikis")("get")).toEqual(Option.none());
    expect(call("gone", "repository", "acme/app", ["read"], "repositories")("get")).toEqual(Option.none());
  });
});

test("a call creates the very filesystem it is bound to", () => {
  const filesystem = call("compute", "filesystem", "pool/data", ["administer"], "filesystems");
  const spec = { pool: "pool", name: "data", sizeGib: 1, region: "nyc3" };
  expect(filesystem("create", { spec })).toEqual(Option.some({ spec }));
  for (const other of [{ ...spec, name: "other" }, { ...spec, pool: "other" }, {}]) expect(filesystem("create", { spec: other })).toEqual(Option.none());
});

describe("a call to generate", () => {
  const taken = { maybeModel: Option.some("opus"), maybeModelInstance: Option.some("one") };
  const generation = call("agentic", "generative-inference", "one", ["generate"], "inference");

  test("is with the model the run took, on the account it took it on", () => {
    expect(generation("generate", { model: "opus", prompt: "x" }, taken)).toEqual(Option.some({ model: "opus", prompt: "x", id: "one" }));
    expect(generation("generate", { prompt: "x" }, { ...taken, maybeModel: Option.none() })).toEqual(Option.some({ prompt: "x", id: "one" }));
  });

  test("is refused with another model or account, or for anything but generating", () => {
    for (const args of [{ model: "haiku" }, {}, { model: "opus", id: "one" }]) expect(generation("generate", args, taken)).toEqual(Option.none());
    expect(generation("generate", { model: "opus" }, { ...taken, maybeModelInstance: Option.some("two") })).toEqual(Option.none());
    expect(
      call(
        "agentic",
        "generative-inference",
        "*",
        ["generate"],
        "inference",
      )("generate", { model: "opus" }, { ...taken, maybeModelInstance: Option.some("*") }),
    ).toEqual(Option.none());
    expect(generation("capacity", { model: "opus" }, taken)).toEqual(Option.none());
    expect(call("agentic", "generative-inference", "one", ["generate"], "models")("generate", { model: "opus" }, taken)).toEqual(Option.none());
    expect(call("agentic", "generative-inference", "one", [], "inference")("generate", { model: "opus" }, taken)).toEqual(Option.none());
    expect(call("agentic", "embedding", "one", ["generate"], "inference")("generate", { model: "opus" }, taken)).toEqual(Option.none());
  });
});

describe("a call to classify", () => {
  const classification = (instance: string) => call("classifier", "classifier", instance, ["classify"], "classifiers");
  const data = { state: {}, questions: {} };

  test("is by the classifier the run took, which the call never names", () => {
    const taken = { maybeModel: Option.some("jev"), maybeModelInstance: Option.none() };
    expect(classification("jev")("classify", data, taken)).toEqual(Option.some({ ...data, id: "jev" }));
    expect(classification("jev")("classify", { ...data, id: "jev" }, taken)).toEqual(Option.none());
    expect(classification("other")("classify", data, taken)).toEqual(Option.none());
    expect(classification("jev")("get", {}, taken)).toEqual(Option.none());
    expect(classification("jev")("classify", { ...data, more: 1 })).toEqual(Option.none());
  });
});

describe("a call on a bound bucket", () => {
  const BUCKET = "account-1/default/reports";
  const bucket = (...permissions: ReadonlyArray<string>) => call("object-store", "bucket", BUCKET, permissions, "buckets");
  const written = { key: "report.json", bytesBase64: "e30=", ifVersion: "v1" };
  const removed = { key: "report.json", ifVersion: "v1" };

  test("reads and writes the objects of that bucket, each by its own permission", () => {
    expect(bucket("read")("getObject", { key: "report.json" })).toEqual(Option.some({ key: "report.json", id: BUCKET }));
    expect(bucket("write")("putObject", written)).toEqual(Option.some({ ...written, id: BUCKET }));
    expect(bucket("write")("removeObject", removed)).toEqual(Option.some({ ...removed, id: BUCKET }));
  });

  test("is refused where the step may only read, only write, or names more than the operation takes", () => {
    expect(bucket("read")("putObject", written)).toEqual(Option.none());
    expect(bucket("read")("removeObject", removed)).toEqual(Option.none());
    expect(bucket("write")("getObject", { key: "report.json" })).toEqual(Option.none());
    for (const more of [{ id: BUCKET }, { id: "account-1/default/other" }, { bucket: "other" }, { connection: "c:2" }])
      expect(bucket("read", "write")("putObject", { ...written, ...more })).toEqual(Option.none());
  });

  test("makes, changes and removes the bucket itself by the permission to write, never by read alone", () => {
    const spec = { account: "account-1", location: "default", name: "reports" };
    const calls = [
      { operation: "create", args: { spec }, sent: { spec } },
      { operation: "update", args: { changes: {} }, sent: { id: BUCKET, changes: {} } },
      { operation: "remove", args: {}, sent: { id: BUCKET } },
    ];
    for (const { operation, args, sent } of calls) {
      expect(bucket("write")(operation, args)).toEqual(Option.some(sent));
      expect(bucket("read")(operation, args)).toEqual(Option.none());
    }
  });
});

test("a call on a service that takes data only never names an id", () => {
  const services = [
    ["object-store", "bucket", "account-1/default/reports", "buckets"],
    ["skill-files", "library", "one", "libraries"],
  ] as const;
  expect(
    Array.map(services, ([provider, type, instance, module]) => call(provider, type, instance, ["read", "write"], module)("get", { id: instance })),
  ).toEqual([Option.none(), Option.none()]);
});

test("a repository is kept by the one spelling its host answers to, and anything else as it was typed", () => {
  expect(canonicalBindingId({ provider: "git-host", type: "repository" }, "Acme/App")).toBe("acme/app");
  expect(canonicalBindingId({ provider: "git-host", type: "repository" }, "not one")).toBe("not one");
  expect(canonicalBindingId({ provider: "git-host", type: "wiki" }, "Acme/App")).toBe("Acme/App");
  expect(canonicalBindingId({ provider: "compute", type: "filesystem" }, "Pool/Data")).toBe("Pool/Data");
});
