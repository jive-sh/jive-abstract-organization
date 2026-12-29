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
  test("is read from the repository's connector, as a holder granted only read on it for that one call", async () => {
    const { answers, asked } = await ask(answering(found), [code]);
    expect(answers).toEqual([{ workflow: "review", resource: "code", status: "read", provider: "git-host", immutableId: "1515672628" }]);
    const [granted, revoked] = asked("allow");
    expect(granted).toMatchObject({
      connection: "g1",
      organization: ORGANIZATION,
      grants: [{ resourceType: "repository", instance: "acme/app", permission: "read" }],
    });
    expect(revoked).toMatchObject({ connection: "g1", grants: [] });
    expect(asked("repositories.get")).toEqual([
      { connection: "g1", caller: { organization: ORGANIZATION, holder: expect.stringMatching(/^organization:binding-pin-lookup:/) }, id: "acme/app" },
    ]);
  });

  test("is what the manifest says for a resource whose provider pins none of what it declares, or that has no immutable id", async () => {
    const reader: Server = { ...answering(found), resources: { ...RESOURCES, code: { provider: "git-host", type: "repository", permissions: ["read"] } } };
    expect((await ask(reader, [code])).answers).toEqual([{ workflow: "review", resource: "code", status: "given", provider: "git-host" }]);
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
});
