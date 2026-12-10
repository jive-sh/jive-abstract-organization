import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { Result } from "effect"
import { HttpPackageCatalog } from "../app/dependencies/package-catalog"
import { publishedConnector, versionDocumentOf } from "./connector-versions"

/**
 * The catalog against an npm registry on this machine, which answers `GET /<name>/latest` as npm does: with the document
 * of the version the `latest` tag names, every field of its published manifest included.
 */

let documents: Record<string, unknown> = {}
let requests: Array<string> = []

const registry = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname
    requests.push(path)
    const document = path.endsWith("/latest") ? documents[decodeURIComponent(path.slice(1, -"/latest".length))] : undefined
    return document === undefined ? Response.json({ error: "Not found" }, { status: 404 }) : Response.json(document)
  },
})
afterAll(() => registry.stop(true))

const catalog = () => new HttpPackageCatalog({ index: `${registry.url.origin}/package-index`, registry: registry.url.origin })

beforeEach(() => {
  documents = { "jive-connector-jira": versionDocumentOf("jive-connector-jira") }
  requests = []
})

describe("the latest version of a package", () => {
  test("is npm's document of that version, in one request, with its manifest's jive block", async () => {
    expect(await catalog().latest("jive-connector-jira")).toEqual(Result.succeed(publishedConnector("jive-connector-jira")))
    expect(requests).toEqual(["/jive-connector-jira/latest"])
  })

  test("of a version whose manifest has no jive block, no exports or no dependencies", async () => {
    documents["jive-agentic-workflow-plain"] = { name: "jive-agentic-workflow-plain", version: "1.2.3", license: "MIT" }
    expect(await catalog().latest("jive-agentic-workflow-plain")).toEqual(
      Result.succeed({ name: "jive-agentic-workflow-plain", version: "1.2.3", dependencies: {}, jive: undefined, exports: undefined }),
    )
  })

  test("with its manifest's exports, which say whether a workflow package publishes its workflows' names", async () => {
    const exports = { ".": "./dist/index.js", "./workflows": "./src/generated/workflows.ts", "./workflow-names": "./src/generated/workflow-names.ts" }
    documents["jive-agentic-workflow-named"] = { name: "jive-agentic-workflow-named", version: "0.2.0", exports }
    expect(await catalog().latest("jive-agentic-workflow-named")).toEqual(
      Result.succeed({ name: "jive-agentic-workflow-named", version: "0.2.0", dependencies: {}, jive: undefined, exports }),
    )
  })

  test.each([
    { name: "a package npm doesn't have", change: () => {}, package: "jive-connector-gone", reason: "npm has no package jive-connector-gone, or no latest version of it" },
    {
      name: "another package's document", change: () => { documents["jive-connector-impostor"] = versionDocumentOf("jive-connector-jira") }, package: "jive-connector-impostor",
      reason: "npm's latest version of jive-connector-impostor isn't a version document this server can read",
    },
    {
      name: "a document with no version", change: () => { documents["jive-connector-broken"] = { name: "jive-connector-broken" } }, package: "jive-connector-broken",
      reason: "npm's latest version of jive-connector-broken isn't a version document this server can read",
    },
  ])("refuses $name", async ({ change, package: name, reason }) => {
    change()
    expect(await catalog().latest(name)).toEqual(Result.fail(reason))
  })
})
