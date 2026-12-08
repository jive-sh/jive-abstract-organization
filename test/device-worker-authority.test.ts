import { expect, test } from "bun:test"
import { deviceWorkerAuthority } from "../app/worker-access/device-authority"
import { WORKER_ISSUER } from "../app/worker-access/claims"

test("authorizes the machine key in the trusted access identity for its bearer, organization, purpose and deadline", async () => {
  const now = 1_800_000_000_000
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const devicePublicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
  const access = {
    issuer: WORKER_ISSUER, organization: "jive-sh", subject: "account", role: "owner",
    device: "device", deviceName: "machine", devicePublicKey, deviceExpiresAt: now + 180_000,
  }
  const tokenHash = "fixture-bearer-hash"
  const sign = async (signedAt: number) => Buffer.from(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
    new TextEncoder().encode(["jive-organization-worker", "jive-sh", "work", signedAt, tokenHash].join("\n")),
  )).toString("base64url")
  const request = { organization: "jive-sh", purpose: "work" as const, proof: { signedAt: now, tokenHash, signature: await sign(now) } }
  const authorize = (identity: Record<string, unknown> | null) => deviceWorkerAuthority(async () => identity, () => now).authorize
  expect(await authorize(access)(request)).toMatchObject({
    account: access.subject, device: access.device, deviceKeyFingerprint: devicePublicKey, expiresAt: access.deviceExpiresAt,
  })
  expect(await authorize(null)(request)).toBeNull()
  expect(await authorize({ ...access, devicePublicKey: undefined })(request)).toBeNull()
  expect(await authorize({ ...access, issuer: "https://other.example" })(request)).toBeNull()
  expect(await authorize({ ...access, role: "member" })(request)).toBeNull()
  expect(await authorize({ ...access, deviceExpiresAt: now })(request)).toBeNull()
  expect(await authorize({ ...access, deviceExpiresAt: now + 180_001 })(request)).toBeNull()
  expect(await authorize(access)({ ...request, purpose: "intake" })).toBeNull()
  expect(await authorize(access)({ ...request, organization: "elsewhere" })).toBeNull()
  expect(await authorize(access)({ ...request, proof: { ...request.proof, tokenHash: "different-bearer" } })).toBeNull()
  const stale = now - 61_000
  expect(await authorize(access)({ ...request, proof: { signedAt: stale, tokenHash, signature: await sign(stale) } })).toBeNull()
  const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const otherKey = Buffer.from(await crypto.subtle.exportKey("raw", other.publicKey)).toString("base64url")
  expect(await authorize({ ...access, devicePublicKey: otherKey })(request)).toBeNull()
})
