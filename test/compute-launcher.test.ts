import { describe, expect, test } from "bun:test"
import { newWorkerSigningKey, signWorkerToken, workerJwksOf } from "../app/worker-access/organization-tokens"

describe("a worker's token", () => {
  test("is an ES256 JWT for the worker's one workflow, until its deadline, that the published key verifies", async () => {
    const signingKey = await newWorkerSigningKey()
    const now = 1_800_000_000_000
    const token = await signWorkerToken({ issuer: "https://org.convex.site", signingKey, organization: "org", worker: "pool/w1", workflow: "flow", expiresAt: now + 3_600_000, now })
    const [header, payload, signature] = token.split(".") as [string, string, string]
    const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString())
    expect(json(header)).toMatchObject({ alg: "ES256", typ: "JWT" })
    expect(json(payload)).toEqual({
      iss: "https://org.convex.site", aud: "jive-organization-worker:org", sub: "compute:pool/w1", iat: 1_800_000_000, exp: 1_800_003_600,
      organization: "org", purpose: "work", device: "compute:pool/w1", deviceName: "compute worker pool/w1", workflows: ["flow"],
    })
    const [published] = workerJwksOf(signingKey).keys
    expect(published).not.toHaveProperty("d")
    expect(published!["kid"]).toBe(json(header).kid)
    const key = await crypto.subtle.importKey("jwk", published as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    const verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${header}.${payload}`))
    expect(verified).toBe(true)
  })

  test("is never signed without the server's key, and the server with none publishes no key", async () => {
    await expect(signWorkerToken({ issuer: "https://org.convex.site", signingKey: undefined, organization: "org", worker: "pool/w1", workflow: "flow", expiresAt: 2, now: 1 })).rejects.toThrow("WORKER_SIGNING_KEY")
    expect(workerJwksOf(undefined)).toEqual({ keys: [] })
    expect(workerJwksOf("not json")).toEqual({ keys: [] })
  })
})
