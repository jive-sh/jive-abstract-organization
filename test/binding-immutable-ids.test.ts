import { describe, expect, test } from "bun:test";
import { RESOURCES, SERVER, start, type Server } from "./workflow-server";
import { ORGANIZATION } from "./callers";

/** What `workflows:bindingImmutableIds` answers the deploy for each binding the manifest makes, and what it asks connectors. */
const code = { workflow: "review", resource: "code", connection: "github:g1", instance: "acme/app" };
const found = { status: "found", resource: { id: "acme/app", immutableId: "1515672628", ownerImmutableId: "5025138" } };
const ask = async (server: Server, bindings: ReadonlyArray<object>) => {
  const { act, asked } = await start(server);
  return { answers: await act("bindingImmutableIds", { bindings }), asked };
};
const answering = (answer: object): Server => ({ ...SERVER, answers: { "repositories.get": answer } });

describe("the immutable id a binding is pinned to", () => {
  test("is read from the repository's connector directly with { connection, organization, id } and zero connector grants or caller", async () => {
    const { answers, asked } = await ask(answering(found), [code]);
    expect(answers).toEqual([{ workflow: "review", resource: "code", status: "read", provider: "git-host", immutableId: "1515672628" }]);
    expect(asked("allow")).toEqual([]);
    expect(asked("repositories.get")).toEqual([{ connection: "g1", organization: ORGANIZATION, id: "acme/app" }]);
  });

  test("resolves the immutable id for non-pinned requiresImmutableId bindings (e.g. read-only repository) via resolve and get fallback", async () => {
    const readerGet: Server = { ...answering(found), resources: { ...RESOURCES, code: { provider: "git-host", type: "repository", permissions: ["read"] } } };
    const fromGet = await ask(readerGet, [code]);
    expect(fromGet.answers).toEqual([{ workflow: "review", resource: "code", status: "read", provider: "git-host", immutableId: "1515672628" }]);
    expect(fromGet.asked("allow")).toEqual([]);
    expect(fromGet.asked("repositories.get")).toEqual([{ connection: "g1", organization: ORGANIZATION, id: "acme/app" }]);

    const readerResolve: Server = {
      ...SERVER,
      resources: { ...RESOURCES, code: { provider: "git-host", type: "repository", permissions: ["read"] } },
      answers: { "repositories.resolve": { status: "resolved", immutableId: "1515672628" } },
    };
    const fromResolve = await ask(readerResolve, [code]);
    expect(fromResolve.answers).toEqual([{ workflow: "review", resource: "code", status: "read", provider: "git-host", immutableId: "1515672628" }]);
    expect(fromResolve.asked("allow")).toEqual([]);
    expect(fromResolve.asked("repositories.resolve")).toEqual([{ connection: "g1", organization: ORGANIZATION, name: "acme/app" }]);
    expect(fromResolve.asked("repositories.get")).toEqual([]);
  });

  test("is what the manifest says for a resource whose type has no immutable id to read", async () => {
    const others = [
      { workflow: "review", resource: "data", connection: "compute:c1", instance: "pool/data", immutableId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
      { workflow: "review", resource: "machines", connection: "compute:c1", instance: "pool" },
      { workflow: "review", resource: "opus", connection: "models:a1", instance: "one" },
      { workflow: "review", resource: "gone", connection: "github:g1", instance: "acme/app" },
    ];
    const { answers, asked } = await ask(answering(found), others);
    expect(answers).toEqual([
      { workflow: "review", resource: "data", status: "given", provider: "compute" },
      { workflow: "review", resource: "machines", status: "given", provider: "compute" },
      { workflow: "review", resource: "opus", status: "given", provider: "agentic" },
      { workflow: "review", resource: "gone", status: "undeclared" },
    ]);
    expect([asked("allow"), asked("filesystems.get"), asked("repositories.get")]).toEqual([[], [], []]);
  });

  test.each([
    {
      name: "its connection isn't the organization's",
      binding: { ...code, connection: "github:g9" },
      answer: found,
      reason: "its connection github:g9 is not one of the organization's connections",
    },
    { name: "the repository is missing", binding: code, answer: { status: "missing" }, reason: "github has no repository acme/app" },
    {
      name: "the connection doesn't reach it",
      binding: code,
      answer: { status: "refused", reason: `the connection doesn't reach "acme"` },
      reason: `github refused to read acme/app: the connection doesn't reach "acme"`,
    },
    {
      name: "the connector answers no id",
      binding: code,
      answer: { status: "found", resource: { id: "acme/app" } },
      reason: "github answered no immutable id for acme/app",
    },
    {
      name: "the manifest pins another",
      binding: { ...code, immutableId: "12" },
      answer: found,
      reason: "the manifest pins it to 12, and its connector answers 1515672628",
    },
  ])("is refused where $name", async ({ binding, answer, reason }) => {
    expect((await ask(answering(answer), [binding])).answers).toEqual([{ workflow: "review", resource: "code", status: "refused", reason }]);
  });

  test("prefers repositories.resolve({ connection, organization, name }) when exposed and falls back to get when absent", async () => {
    const resolvedServer: Server = {
      ...SERVER,
      answers: { "repositories.resolve": { status: "resolved", immutableId: "1515672628" } },
    };
    const { answers, asked } = await ask(resolvedServer, [code]);
    expect(answers).toEqual([{ workflow: "review", resource: "code", status: "read", provider: "git-host", immutableId: "1515672628" }]);
    expect(asked("repositories.resolve")).toEqual([{ connection: "g1", organization: ORGANIZATION, name: "acme/app" }]);
    expect(asked("repositories.get")).toEqual([]);
  });

  test.each([
    {
      name: "resolve returns not_found",
      resolveAnswer: { status: "not_found" },
      binding: code,
      reason: "github has no repository acme/app",
    },
    {
      name: "resolve returns refused",
      resolveAnswer: { status: "refused", reason: "Repository not visible." },
      binding: code,
      reason: "github refused to resolve acme/app: Repository not visible.",
    },
    {
      name: "resolve returns an immutableId disagreeing with the manifest",
      resolveAnswer: { status: "resolved", immutableId: "1515672628" },
      binding: { ...code, immutableId: "12" },
      reason: "the manifest pins it to 12, and its connector answers 1515672628",
    },
  ])("fails closed without calling get when $name", async ({ resolveAnswer, binding, reason }) => {
    const resolvedServer: Server = { ...SERVER, answers: { "repositories.resolve": resolveAnswer } };
    const { answers, asked } = await ask(resolvedServer, [binding]);
    expect(answers).toEqual([{ workflow: "review", resource: "code", status: "refused", reason }]);
    expect(asked("repositories.get")).toEqual([]);
  });
});
