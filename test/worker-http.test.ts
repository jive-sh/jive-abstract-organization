import { expect, test } from "bun:test"
import { getFunctionName } from "convex/server"
import { workerFunctions, workerHttp, WORKER_ISSUER, type WorkerAccessInput } from "../src/worker-access/index"

const input: WorkerAccessInput = {
  organization: "org", module: "workers", workforce: {} as never,
  feedback: { workflow: "flow", textFile: "item.md", earlierTriesFile: "earlier-tries.md", fieldsOf: () => ({}) },
}
const routes = workerHttp(input, workerFunctions(input).references)

test("a JSON null feedback body is refused as malformed", async () => {
  const ctx = { auth: { getUserIdentity: async () => ({ issuer: WORKER_ISSUER, organization: "org", device: "d1", deviceName: "machine", purpose: "intake", workflows: ["flow"] }) } }
  const response = await (routes.addFeedback as any)._handler(ctx, new Request("https://example.test/worker/feedback", { method: "POST", body: "null" }))
  expect(response.status).toBe(400)
})

test.each([
  { name: "a file upload without an owned run", purpose: "work", workflows: ["flow"], route: "storeFile" as const, path: "/worker/files?run=unknown&name=draft.json", body: "draft" },
  { name: "feedback outside the token's workflows", purpose: "intake", workflows: ["other"], route: "addFeedback" as const, path: "/worker/feedback", body: JSON.stringify({ item: "feedback-1", text: "his words" }) },
])("$name is refused before reading the body or storing a file", async ({ purpose, workflows, route, path, body }) => {
  let reads = 0
  let stores = 0
  const ctx = {
    auth: { getUserIdentity: async () => ({ issuer: WORKER_ISSUER, organization: "org", device: "d1", deviceName: "machine", purpose, workflows }) },
    storage: { store: async () => { stores += 1; return "ref" } },
    runQuery: async () => { throw new Error("run not owned") },
    runMutation: async (reference: any) => { if (getFunctionName(reference) !== "workers:forgetFile") throw new Error("refused") },
  }
  const request = new Request("https://example.test" + path, { method: "POST", body })
  const read = request.arrayBuffer.bind(request)
  request.arrayBuffer = async () => { reads += 1; return read() }
  const response = await (routes[route] as any)._handler(ctx, request)
  expect(response.status).toBe(403)
  expect({ reads, stores }).toEqual({ reads: 0, stores: 0 })
})
