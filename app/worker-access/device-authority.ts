import { httpActionGeneric } from "convex/server"
import { Option } from "effect"
import { WORKER_ISSUER, type WorkerPurpose } from "./claims"
import { managedWorkerIssuer, type ManagedWorkerAuthority } from "./managed-issuer"
import { ownIssuerOfServer } from "./organization-tokens"

const ACCESS_TOKEN_MS = 180_000
const SIGNATURE_WINDOW_MS = 60_000
interface Proof {
  readonly tokenHash: string
  readonly signedAt: number
  readonly signature: string
}

const decode = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0))

export const deviceWorkerAuthority = (
  identityOf: () => Promise<Record<string, unknown> | null>,
  now: () => number = Date.now,
): ManagedWorkerAuthority<Proof> => ({
  async authorize({ organization, purpose, proof }) {
    const identity = await identityOf()
    if (identity === null || identity["issuer"] !== WORKER_ISSUER || identity["organization"] !== organization) return null
    const { subject, role, device, deviceName, devicePublicKey, deviceExpiresAt } = identity
    const time = now()
    if (typeof subject !== "string" || role !== "owner" || typeof device !== "string" || typeof deviceName !== "string"
      || typeof devicePublicKey !== "string" || !/^B[A-Za-z0-9_-]{86}$/.test(devicePublicKey)
      || typeof deviceExpiresAt !== "number" || deviceExpiresAt <= time || deviceExpiresAt > time + ACCESS_TOKEN_MS
      || !Number.isSafeInteger(proof.signedAt) || Math.abs(time - proof.signedAt) > SIGNATURE_WINDOW_MS
      || !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) return null
    try {
      const key = await crypto.subtle.importKey("raw", decode(devicePublicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
      const message = ["jive-organization-worker", organization, purpose, proof.signedAt, proof.tokenHash].join("\n")
      if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, decode(proof.signature), new TextEncoder().encode(message))) return null
      return { organization, account: subject, role, device, deviceName, deviceKeyFingerprint: devicePublicKey, expiresAt: deviceExpiresAt }
    } catch {
      return null
    }
  },
})

export const managedWorkerTokenHttp = (input: {
  readonly organization: string
  readonly workflows: Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>
}) => httpActionGeneric(async (ctx, request) => {
  const refuse = () => Response.json({ error: "Worker grant is unavailable." }, { status: 403, headers: { "cache-control": "no-store" } })
  const maybeIssuer = ownIssuerOfServer()
  const bearer = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]
  if (Option.isNone(maybeIssuer) || maybeIssuer.value === "" || !bearer || bearer.length > 8192) return refuse()
  const { purpose, signedAt, signature } = await request.json().catch(() => null) ?? {}
  if ((purpose !== "work" && purpose !== "intake") || typeof signedAt !== "number" || typeof signature !== "string") return refuse()
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bearer))
  const tokenHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
  const issue = managedWorkerIssuer({ ...input, issuer: maybeIssuer.value, authority: deviceWorkerAuthority(() => ctx.auth.getUserIdentity()) })
  return issue(purpose, { tokenHash, signedAt, signature }).then(
    (grant) => Response.json(grant, { headers: { "cache-control": "no-store" } }),
    refuse,
  )
})
