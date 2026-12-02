import { afterAll, expect, test } from "bun:test"
import { Effect, Option, Result, pipe } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { JiveServerOrganizationDirectory } from "../src/deploy/organization-directory"

const requests: Array<{ path: string; args: unknown; format?: string; authorization: string | null }> = []
let refuse = false
const catalog = {
  url: "https://configured.convex.cloud",
  connections: [{ connection: "gitHostGithub:one", system: "github", types: [{ provider: "git-host", type: "repository" }] }],
}
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/oidc") {
      expect(url.searchParams.get("audience")).toBe("https://api.jive.sh")
      expect(request.headers.get("authorization")).toBe("Bearer request-secret")
      return Response.json({ value: "job-secret" })
    }
    const body = await request.json() as { path: string; args: unknown; format?: string }
    requests.push({ ...body, authorization: request.headers.get("authorization") })
    const answer = body.path === "organizationBuildPlan:authenticatedConnections" ? catalog : catalog.url
    return Response.json({ status: "success", value: refuse ? null : answer })
  },
})
afterAll(() => server.stop(true))

const read = (signed: boolean, connections = false) => Effect.runPromise(pipe(Effect.gen(function* () {
  const directory = new JiveServerOrganizationDirectory({
    serverUrl: server.url.origin, client: yield* HttpClient.HttpClient,
    maybeIdTokenRequest: signed ? Option.some({ url: `${server.url.origin}/oidc`, token: "request-secret" }) : Option.none(),
  })
  if (connections) return yield* directory.workflowConnections("acme")
  return yield* directory.convexServerUrl("acme")
}), Effect.result, Effect.provide(FetchHttpClient.layer)))

test("deploy-plan authenticates the read-only build-plan query without a token argument", async () => {
  expect(await read(true)).toEqual(Result.succeed("https://configured.convex.cloud"))
  expect(requests).toEqual([{ path: "organizationBuildPlan:authenticatedUrl", args: [{ name: "acme" }], format: "convex_encoded_json", authorization: "Bearer job-secret" }])
})

test("no identity or a refused read fails closed, without an anonymous fallback or secrets in errors", async () => {
  const before = requests.length
  const unsigned = await read(false)
  expect(Result.isFailure(unsigned)).toBe(true)
  expect(requests).toHaveLength(before)
  refuse = true
  const rejected = await read(true)
  expect(Result.isFailure(rejected)).toBe(true)
  for (const result of [unsigned, rejected]) {
    expect(JSON.stringify(result)).not.toContain("job-secret")
    expect(JSON.stringify(result)).not.toContain("request-secret")
  }
  expect(requests.every(({ path }) => path === "organizationBuildPlan:authenticatedUrl")).toBe(true)
})

test("deployment reads its connection catalog using bearer authentication", async () => {
  refuse = false
  expect(await read(true, true)).toEqual(Result.succeed(catalog))
  expect(requests.at(-1)).toEqual({
    path: "organizationBuildPlan:authenticatedConnections",
    args: [{ name: "acme" }],
    format: "convex_encoded_json",
    authorization: "Bearer job-secret",
  })
})
