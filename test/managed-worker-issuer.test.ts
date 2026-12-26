import { expect, test } from "bun:test"
import { Option } from "effect"
import { workerOf, type WorkerPurpose } from "../app/worker-access/claims"
import { managedWorkerIssuer, type ManagedWorkerAuthorization } from "../app/worker-access/managed-issuer"
import { newWorkerSigningKey, workerJwksOf } from "../app/worker-access/organization-tokens"

const now = 1_800_000_000_000
const organization = "jive-sh"
const issuer = "https://org.convex.site"
const workflows = {
  work: ["skillRefinement", "skillRefinementRetries"],
  intake: ["skillRefinement"],
}
const authorization: ManagedWorkerAuthorization = {
  organization, account: "account", role: "owner", device: "device", deviceName: "Long-lived worker",
  deviceKeyFingerprint: "registered-key", expiresAt: now + 120_999,
}
const proof = { signature: "fixture-proof" }

for (const purpose of ["work", "intake"] as const) {
  test(`signs a purpose-bound ${purpose} grant that expires with the authority and verifies through the organization JWKS`, async () => {
    const key = await newWorkerSigningKey()
    const calls: unknown[] = []
    const issue = managedWorkerIssuer({
      organization, issuer, workflows, readSigningKey: () => key, now: () => now,
      authority: { async authorize(request) { calls.push(request); return authorization } },
    })
    const { token, expiresAt } = await issue(purpose, proof)
    expect(calls).toEqual([{ organization, purpose, proof }, { organization, purpose, proof }])
    expect(expiresAt).toBe(now + 120_000)
    const [header, payload, signature] = token.split(".") as [string, string, string]
    const decodedHeader = JSON.parse(Buffer.from(header, "base64url").toString())
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString())
    expect(claims).toEqual({
      iss: issuer, aud: "jive-organization-worker:jive-sh", sub: "account", iat: now / 1000, exp: expiresAt / 1000,
      organization, purpose, device: "device", deviceName: "Long-lived worker", workerKind: "managed", workflows: workflows[purpose],
    })
    const [published] = workerJwksOf(key).keys
    expect(published).not.toHaveProperty("d")
    expect(decodedHeader).toEqual({ alg: "ES256", typ: "JWT", kid: published!.kid })
    const publicKey = await crypto.subtle.importKey("jwk", published as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${header}.${payload}`))).toBe(true)
    expect(workerOf(Option.some({ ...claims, issuer }), { organization, purpose, maybeOwnIssuer: Option.some(issuer) })).toEqual({
      issuedBy: "organization", device: "device", deviceName: "Long-lived worker", workflows: workflows[purpose],
    })
    expect(() => workerOf(Option.some({ ...claims, issuer }), { organization, purpose: purpose === "work" ? "intake" : "work", maybeOwnIssuer: Option.some(issuer) })).toThrow()
  })
}

test("caps grants at ten minutes and refuses other purposes before authorizing", async () => {
  const key = await newWorkerSigningKey()
  let calls = 0
  const issue = managedWorkerIssuer({
    organization, issuer, workflows, readSigningKey: () => key, now: () => now,
    authority: { async authorize() { calls++; return { ...authorization, expiresAt: now + 900_000 } } },
  })
  await expect(issue("admin" as WorkerPurpose, proof)).rejects.toThrow("Worker grant is unavailable.")
  expect(calls).toBe(0)
  expect((await issue("work", proof)).expiresAt).toBe(now + 600_000)
})

const refusalCases: ReadonlyArray<{
  name: string
  before: ManagedWorkerAuthorization | null
  after: ManagedWorkerAuthorization | null
  calls: number
}> = [
  { name: "missing membership or invalid device proof", before: null, after: null, calls: 1 },
  { name: "another organization", before: { ...authorization, organization: "other" }, after: null, calls: 1 },
  { name: "member without owner permission", before: { ...authorization, role: "member" }, after: null, calls: 1 },
  { name: "missing device key", before: { ...authorization, deviceKeyFingerprint: "" }, after: null, calls: 1 },
  { name: "a compute device", before: { ...authorization, device: "compute:pool/worker" }, after: null, calls: 1 },
  { name: "expired proof", before: { ...authorization, expiresAt: now }, after: null, calls: 1 },
  { name: "membership removed after signing", before: authorization, after: null, calls: 2 },
  { name: "membership changed after signing", before: authorization, after: { ...authorization, role: "member" }, calls: 2 },
  { name: "device replaced after signing", before: authorization, after: { ...authorization, device: "other" }, calls: 2 },
  { name: "device key replaced after signing", before: authorization, after: { ...authorization, deviceKeyFingerprint: "replacement" }, calls: 2 },
  { name: "shorter authority after signing", before: authorization, after: { ...authorization, expiresAt: now + 60_000 }, calls: 2 },
]

test.each(refusalCases)("refuses $name", async ({ before, after, calls: expectedCalls }) => {
  const key = await newWorkerSigningKey()
  let calls = 0
  const issue = managedWorkerIssuer({
    organization, issuer, workflows, readSigningKey: () => key, now: () => now,
    authority: { async authorize() { return calls++ === 0 ? before : after } },
  })
  await expect(issue("work", proof)).rejects.toThrow("Worker grant is unavailable.")
  expect(calls).toBe(expectedCalls)
})

test("refuses when the deployment key is missing or replaced between signing and delivery", async () => {
  const key = await newWorkerSigningKey()
  const replacement = await newWorkerSigningKey()
  let current = key
  let calls = 0
  const issue = managedWorkerIssuer({
    organization, issuer, workflows, now: () => now, readSigningKey: () => current,
    authority: { async authorize() { if (++calls === 2) current = replacement; return authorization } },
  })
  await expect(issue("work", proof)).rejects.toThrow("Worker grant is unavailable.")
  expect(calls).toBe(2)
  current = ""
  await expect(issue("work", proof)).rejects.toThrow("Worker grant is unavailable.")
  expect(calls).toBe(3)
})
