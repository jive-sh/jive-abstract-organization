import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Option, Record, Result } from "effect";
import { connectorKind } from "../app/dependencies/kinds";
import { HttpPackageCatalog } from "../app/dependencies/package-catalog";
import { publishedConnector, versionDocumentOf } from "./connector-versions";

/**
 * The catalog against an npm registry on this machine, which answers `GET /<name>/latest` as npm does: with the document
 * of the version the `latest` tag names, every field of its published manifest included.
 */

let documents: Record<string, unknown> = {};
let requests: Array<string> = [];
let listing: (asked: URLSearchParams) => Response = () => Response.json([]);

const registry = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path === "/package-index") return listing(new URL(request.url).searchParams);
    const maybeDocument = path.endsWith("/latest") ? Record.get(documents, decodeURIComponent(path.slice(1, -"/latest".length))) : Option.none();
    return Option.match(maybeDocument, {
      onNone: () => Response.json({ error: "Not found" }, { status: 404 }),
      onSome: (document) => (document instanceof Response ? document : Response.json(document)),
    });
  },
});
afterAll(() => registry.stop(true));

const catalog = () => new HttpPackageCatalog({ index: `${registry.url.origin}/package-index`, registry: registry.url.origin });

beforeEach(() => {
  documents = { "jive-connector-jira": versionDocumentOf("jive-connector-jira") };
  requests = [];
});

describe("the latest version of a package", () => {
  test("is npm's document of that version, in one request, with its manifest's jive block", async () => {
    expect(await catalog().latest("jive-connector-jira")).toEqual(Result.succeed(publishedConnector("jive-connector-jira")));
    expect(requests).toEqual(["/jive-connector-jira/latest"]);
  });

  test("of a version whose manifest has no jive block, no exports or no dependencies", async () => {
    documents["jive-agentic-workflow-plain"] = { name: "jive-agentic-workflow-plain", version: "1.2.3", license: "MIT" };
    expect(await catalog().latest("jive-agentic-workflow-plain")).toEqual(
      Result.succeed({ name: "jive-agentic-workflow-plain", version: "1.2.3", dependencies: {}, maybeJive: Option.none(), maybeExports: Option.none() }),
    );
  });

  test("with its manifest's exports, which say whether a workflow package publishes its workflows' names", async () => {
    const exports = { ".": "./dist/index.js", "./workflows": "./src/generated/workflows.ts", "./workflow-names": "./src/generated/workflow-names.ts" };
    documents["jive-agentic-workflow-named"] = { name: "jive-agentic-workflow-named", version: "0.2.0", exports };
    expect(await catalog().latest("jive-agentic-workflow-named")).toEqual(
      Result.succeed({ name: "jive-agentic-workflow-named", version: "0.2.0", dependencies: {}, maybeJive: Option.none(), maybeExports: Option.some(exports) }),
    );
  });

  test.each([
    {
      name: "a package npm doesn't have",
      change: () => {},
      package: "jive-connector-gone",
      reason: "npm has no package jive-connector-gone, or no latest version of it",
    },
    {
      name: "another package's document",
      change: () => {
        documents["jive-connector-impostor"] = versionDocumentOf("jive-connector-jira");
      },
      package: "jive-connector-impostor",
      reason: "npm's latest version of jive-connector-impostor isn't a version document this server can read",
    },
    {
      name: "a document with no version",
      change: () => {
        documents["jive-connector-broken"] = { name: "jive-connector-broken" };
      },
      package: "jive-connector-broken",
      reason: "npm's latest version of jive-connector-broken isn't a version document this server can read",
    },
  ])("refuses $name", async ({ change, package: name, reason }) => {
    change();
    expect(await catalog().latest(name)).toEqual(Result.fail(reason));
  });
});

test("npm that fails or doesn't answer is told apart from a package it doesn't have", async () => {
  documents = { "jive-connector-jira": new Response("busy", { status: 503 }), "jive-connector-npm": new Response("{") };
  expect(await catalog().latest("jive-connector-jira")).toEqual(Result.fail("npm answered HTTP 503 for jive-connector-jira"));
  expect(await catalog().latest("jive-connector-npm")).toEqual(
    Result.fail("npm's latest version of jive-connector-npm isn't a version document this server can read"),
  );
  // Assigned, not spied on: once any convex-test handler has run in this process, `fetch` is its accessor, which `spyOn` can't wrap.
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(() => Promise.reject(new Error("no answer")), { preconnect: realFetch.preconnect });
  expect(await catalog().latest("jive-connector-jira")).toEqual(Result.fail("npm didn't answer"));
  expect(await catalog().listed({ name: "jive-connector-jira", kind: connectorKind })).toEqual(Result.fail("Jive's package index didn't answer"));
  globalThis.fetch = realFetch;
});

describe("Jive's public index", () => {
  const listed = (name = "jive-connector-jira") => catalog().listed({ name, kind: connectorKind });

  test("is asked for one kind, and lists a package by its name and that kind", async () => {
    const asked: Array<string> = [];
    listing = (parameters) => {
      asked.push(parameters.toString());
      return Response.json([{ name: "jive-connector-jira", kind: "connector", more: 1 }, { name: "jive-connector-npm", kind: "workflow" }, "x", {}]);
    };
    expect(await listed()).toEqual(Result.succeed(true));
    expect(await listed("jive-connector-npm")).toEqual(Result.succeed(false));
    expect(await listed("jive-connector-gone")).toEqual(Result.succeed(false));
    expect(asked).toEqual(["kind=connector", "kind=connector", "kind=connector"]);
  });

  test.each([
    { name: "fails", answer: () => new Response("busy", { status: 503 }), reason: "Jive's package index answered HTTP 503" },
    { name: "is no list", answer: () => Response.json({}), reason: "Jive's package index answered something other than a list" },
    { name: "is no JSON", answer: () => new Response("["), reason: "Jive's package index answered something other than a list" },
    { name: "answers from elsewhere", answer: () => Response.redirect(`${registry.url.origin}/other`), reason: "Jive's package index didn't answer" },
  ])("lists nothing where it $name", async ({ answer, reason }) => {
    listing = answer;
    expect(await listed()).toEqual(Result.fail(reason));
  });
});
