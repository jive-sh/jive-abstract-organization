import { afterAll, expect, test } from "bun:test"
import { Effect, Option, Result, pipe } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { GitHubActionsIdTokenRequester } from "../src/deploy/github-actions-id-token"
import { JiveServerOrganizationDirectory } from "../src/deploy/organization-directory"

const requests: Array<{ path: string; args: unknown; format?: string; authorization: string | null }> = []
const audiences: Array<string | null> = []
let refuse = false
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/oidc") {
      audiences.push(url.searchParams.get("audience"))
      expect(request.headers.get("authorization")).toBe("Bearer request-secret")
      return Response.json({ value: "job-secret" })
    }
    const body = await request.json() as { path: string; args: unknown; format?: string }
    requests.push({ ...body, authorization: request.headers.get("authorization") })
    return Response.json({ status: "success", value: refuse ? null : "https://configured.convex.cloud" })
  },
})
afterAll(() => server.stop(true))

const read = (signed: boolean) => Effect.runPromise(pipe(Effect.gen(function* () {
  const idTokens = new GitHubActionsIdTokenRequester({
    client: yield* HttpClient.HttpClient,
    maybeRequest: signed ? Option.some({ url: `${server.url.origin}/oidc`, token: "request-secret" }) : Option.none(),
  })
  const directory = new JiveServerOrganizationDirectory({ serverUrl: server.url.origin, idTokens })
  return yield* Effect.gen(() => directory.convexServerUrl("acme"))
}), Effect.result, Effect.provide(FetchHttpClient.layer)))

test("deploy-plan authenticates the read-only build-plan query with the job's token for Jive's API, without a token argument", async () => {
  expect(await read(true)).toEqual(Result.succeed("https://configured.convex.cloud"))
  expect(audiences).toEqual(["https://api.jive.sh"])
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

test("the job's ID token is asked for the audience the caller names", async () => {
  const token = await Effect.runPromise(pipe(Effect.gen(function* () {
    const idTokens = new GitHubActionsIdTokenRequester({ client: yield* HttpClient.HttpClient, maybeRequest: Option.some({ url: `${server.url.origin}/oidc`, token: "request-secret" }) })
    return yield* Effect.gen(() => idTokens.idToken("jive-organization:acme"))
  }), Effect.provide(FetchHttpClient.layer)))
  expect(audiences.at(-1)).toBe("jive-organization:acme")
  expect(String(token)).not.toContain("job-secret")
})
