import { expect, test } from "bun:test"
import { getFunctionName, httpRouter } from "convex/server"
import { Option } from "effect"
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims"
import { GITHUB_ACTIONS_ISSUER, WITH_GITHUB } from "./github-pipeline"
import { CI_CALLER_PATH, CI_HTTP_DEFAULTS, installCiHttp } from "../app/ci-gate/http"
import { lockCallback } from "../app/dependencies/lock-callback"
import { dependencyFunctions } from "../app/dependencies/functions"
import { isLockDispatch, isLockResult, matchesLockRun, PREPARATION_CALLBACK, PREPARATION_WORKFLOW, type LockRun } from "../app/dependencies/lock-preparation"

const fixture = () => {
  const expectedHead = "a".repeat(40)
  const dispatch = { package: "jive-connector-task-board-jira", version: "0.2.1", expectedHead }
  const result = { ...dispatch, manifest: "pinned", config: { "src/convex/installed.ts": "installed", "src/convex/convex.config.ts": "config" }, manifestSha256: "a".repeat(64), baseLockSha256: "b".repeat(64), lockfile: "{}" }
  const run: LockRun = { source: { id: "acme/org", immutableId: "101", ownerImmutableId: "201", branch: "main" },
    dispatch, runId: "321" }
  const claims = { run_id: "321", run_attempt: "1", repository: "Acme/org", repository_id: "101", repository_owner_id: "201",
    workflow_ref: "Acme/org/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: PREPARATION_WORKFLOW,
    ref: "refs/heads/main", event_name: "workflow_dispatch", runner_environment: "github-hosted", sha: expectedHead }
  return { run, claims, result, dispatch }
}

test("only the GitHub-signed identity of the bound preparation run can return the exact inputs", () => {
  const { run, claims, result, dispatch } = fixture()
  expect(matchesLockRun(run, claims, result)).toBe(true)
  expect(matchesLockRun({ ...run, runId: null }, claims, result)).toBe(false)
  for (const change of [{ run_id: "322" }, { run_attempt: "2" }, { repository_id: "102" },
    { repository_owner_id: "202" }, { job_workflow_ref: PREPARATION_WORKFLOW.replace("/main", "/test") },
    { sha: "b".repeat(40) }, { workflow_ref: claims.workflow_ref.replace("pipeline", "custom") }, { event_name: "push" }]) {
    expect(matchesLockRun(run, { ...claims, ...change }, result)).toBe(false)
  }
  expect(matchesLockRun(run, claims, { ...result, version: "0.2.2" })).toBe(false)
  expect(isLockDispatch({ ...dispatch, version: "latest" })).toBe(false)
})

test("an answer has the edited files or leaves them out, and nothing it shouldn't", () => {
  const { result } = fixture()
  const { config, ...bare } = result
  const jiveSha256 = "c".repeat(64)
  for (const answer of [result, bare, { ...bare, jiveSha256 }, { ...result, jiveSha256 }]) expect(isLockResult(answer)).toBe(true)
  const wrong: ReadonlyArray<Record<string, unknown>> = [
    { ...bare, jiveSha256: "c".repeat(63) },
    { ...bare, jiveSha256: 1 },
    { ...bare, jive: {} },
    { ...result, extra: "" },
    { ...result, config: {} },
    { ...result, config: { ...config, "src/other.ts": "x" } },
    { ...result, config: { "src/convex/installed.ts": "x", "src/other.ts": "x" } },
    { ...result, config: { ...config, "src/convex/installed.ts": "" } },
    { ...result, config: { ...config, "src/convex/installed.ts": 1 } },
    { ...result, config: ["x", "x"] },
    { ...result, config: { ...config, "src/convex/installed.ts": "é".repeat(50_000) } },
    { ...bare, manifest: "" },
    { ...bare, manifest: "x".repeat(100_001) },
    { ...bare, manifest: "é".repeat(50_001) },
    { ...bare, lockfile: "" },
    { ...bare, lockfile: "x".repeat(700_001) },
    { ...bare, lockfile: "é".repeat(350_001) },
    { ...bare, manifest: "x".repeat(50_000), lockfile: "x".repeat(690_001) },
    { ...bare, manifestSha256: "" },
    { ...bare, baseLockSha256: "B".repeat(64) },
    { ...bare, package: "left-pad" },
    { ...bare, version: "latest" },
    { ...bare, expectedHead: "main" },
    ...Object.keys(bare).map((left) => Object.fromEntries(Object.entries(bare).filter(([name]) => name !== left))),
  ]
  for (const answer of wrong) expect(isLockResult(answer), JSON.stringify(answer).slice(0, 300)).toBe(false)
})

test("an early or replayed callback cannot store a result", async () => {
  const { run, claims, result } = fixture()
  const handlers = dependencyFunctions({ organization: "acme", connectors: [], components: {}, dependencies: {}, module: "dependencies" })
  const accept = (handlers.acceptLockResult as any)._handler
  const bound = { ...run, _id: "bound", expiresAt: Date.now() + 60_000, result: undefined as typeof result | undefined }
  let row: typeof bound | null = null
  let writes = 0
  const ctx = { db: {
    query: () => ({ withIndex: () => ({ unique: async () => row }) }),
    patch: async (_id: string, value: { result: typeof result }) => { writes++; bound.result = value.result },
  } }
  expect(await accept(ctx, { claims, result })).toEqual({ status: "unbound" })
  expect(writes).toBe(0)
  row = bound
  expect(await accept(ctx, { claims: { ...claims, run_id: "wrong" }, result })).toEqual({ status: "refused" })
  expect(await accept(ctx, { claims, result })).toEqual({ status: "accepted" })
  expect(await accept(ctx, { claims, result })).toEqual({ status: "refused" })
  expect(writes).toBe(1)
})

test.each(["with", "without"] as const)("a signed dispatch without a deploy environment reaches only the bound lock callback, %s the edited files", async (form) => {
  const { run, claims, result: today } = fixture()
  const { config, ...bare } = today
  const result = form === "with" ? { ...bare, config } : { ...bare, jiveSha256: "c".repeat(64) }
  const keys = await crypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
  }, true, ["sign", "verify"])
  const publicKey = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "fixture", alg: "RS256" }
  const jwks = `data:application/json,${encodeURIComponent(JSON.stringify({ keys: [publicKey] }))}`
  const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
  const segment = (json: object) => b64url(new TextEncoder().encode(JSON.stringify(json)))
  const now = Math.floor(Date.now() / 1000)
  const token = async (changes: Record<string, unknown> = {}) => {
    const unsigned = segment({ alg: "RS256", kid: "fixture" }) + "." + segment({
      ...claims, sub: "fixture dispatch", iss: GITHUB_ACTIONS_ISSUER, aud: "jive-organization:acme", iat: now, exp: now + 60, ...changes,
    })
    return unsigned + "." + b64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(unsigned))))
  }
  const http = httpRouter()
  installCiHttp(http, { ...CI_HTTP_DEFAULTS, organization: "acme", installed: WITH_GITHUB, operations: {}, maybePipelineJwks: Option.some(jwks), maybeLockPreparation: Option.some(lockCallback("dependencies")) })
  const handlers = dependencyFunctions({ organization: "acme", connectors: [], components: {}, dependencies: {}, module: "dependencies" })
  const row = { ...run, _id: "bound", expiresAt: Date.now() + 60_000, result: undefined as typeof result | undefined }
  let writes = 0
  let callbacks = 0
  const mutationCtx = { db: {
    query: () => ({ withIndex: () => ({ unique: async () => row }) }),
    patch: async (_id: string, { result }: { result: typeof row.result }) => { row.result = result; writes++ },
  } }
  const request = (path: string, bearer: string, body: unknown): Promise<Response> => {
    const handler = http.lookup(path, "POST")?.[0] as any
    return handler._handler({
      auth: { getUserIdentity: async () => { throw new Error("Use the verified bearer") } },
      runMutation: (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
        expect(getFunctionName(reference)).toBe("dependencies:acceptLockResult")
        callbacks++
        return (handlers.acceptLockResult as any)._handler(mutationCtx, args)
      },
    }, new Request("https://example.test" + path, {
      method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: JSON.stringify(body),
    }))
  }
  const previousOwner = process.env[GITHUB_OWNER_ID_VARIABLE]
  process.env[GITHUB_OWNER_ID_VARIABLE] = "201"
  try {
    const signed = await token()
    const badSignature = signed.slice(0, signed.lastIndexOf(".") + 1) + "tampered"
    expect((await request(PREPARATION_CALLBACK, badSignature, result)).status).toBe(401)
    expect((await request(PREPARATION_CALLBACK, await token({ aud: "jive-organization:other" }), result)).status).toBe(401)
    for (const change of [{ repository_owner_id: "202" }, { event_name: "push" }, { ref: "refs/heads/another" }, { runner_environment: "self-hosted" }]) {
      expect((await request(PREPARATION_CALLBACK, await token(change), result)).status).toBe(403)
    }
    const caller = await request(CI_CALLER_PATH, signed, {})
    expect(caller.status).toBe(403)
    expect(await caller.text()).toContain("no GitHub Actions environment")
    expect(callbacks).toBe(0)

    const wrongRun = await request(PREPARATION_CALLBACK, await token({ run_id: "322" }), result)
    expect(await wrongRun.json()).toEqual({ status: "refused" })
    expect(writes).toBe(0)
    const prepared = await request(PREPARATION_CALLBACK, signed, result)
    expect(prepared.status).toBe(200)
    expect(await prepared.json()).toEqual({ status: "accepted" })
    expect(row.result).toEqual(result)
    expect(writes).toBe(1)
  } finally {
    if (previousOwner === undefined) delete process.env[GITHUB_OWNER_ID_VARIABLE]
    else process.env[GITHUB_OWNER_ID_VARIABLE] = previousOwner
  }
})
