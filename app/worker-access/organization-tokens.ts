import { httpActionGeneric } from "convex/server"

/**
 * TOKENS THE ORGANIZATION'S OWN SERVER SIGNS, for the compute workers its launcher starts (`compute/launcher.ts`). A
 * machine the organization starts is no signed-in machine of a person, so Jive's server has nothing to sign for it: the
 * organization's server signs a token naming that one worker and the one workflow it serves, lasting until the worker's
 * deadline, and refuses it once the worker is gone (`workerOf`'s caller checks the launcher's record).
 *
 * - Issuer: the server's own HTTP address, `CONVEX_SITE_URL` (`https://<deployment>.convex.site`).
 * - Audience: `jive-organization-worker:<organization>`, apart from every audience Jive's server signs for.
 * - Key: ES256, the private JWK in the server's `WORKER_SIGNING_KEY`, which the deploy makes once, piped in and never
 *   printed; its public half is served at `ORGANIZATION_WORKER_JWKS_PATH`, which `organizationAuthConfig` trusts.
 */

export const WORKER_SIGNING_KEY_VARIABLE = "WORKER_SIGNING_KEY"

/** Where the server publishes the public key of its worker tokens. */
export const ORGANIZATION_WORKER_JWKS_PATH = "/.well-known/organization-worker-jwks.json"

export const organizationWorkerAudience = (organization: string): string => `jive-organization-worker:${organization}`

/** The device a launcher-started worker's token names: `compute:<the compute connector's worker id>`. */
export const computeDevice = (worker: string): string => `compute:${worker}`

/** The server's own issuer, `CONVEX_SITE_URL`, which Convex sets on every deployment; undefined outside one. */
export const organizationIssuer = (): string | undefined => process.env["CONVEX_SITE_URL"]

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
const base64urlJson = (value: unknown): string => base64url(new TextEncoder().encode(JSON.stringify(value)))

interface SigningJwk {
  readonly kty: "EC"
  readonly crv: "P-256"
  readonly x: string
  readonly y: string
  readonly d: string
}

/** The signing key in `WORKER_SIGNING_KEY`, or null when the server has none or it isn't an ES256 private JWK. */
const signingJwkOf = (text: string | undefined): SigningJwk | null => {
  if (text === undefined || text.length === 0) return null
  try {
    const jwk = JSON.parse(text) as Record<string, unknown>
    if (jwk["kty"] !== "EC" || jwk["crv"] !== "P-256") return null
    if (typeof jwk["x"] !== "string" || typeof jwk["y"] !== "string" || typeof jwk["d"] !== "string") return null
    return { kty: "EC", crv: "P-256", x: jwk["x"], y: jwk["y"], d: jwk["d"] }
  } catch {
    return null
  }
}

/** The key id: the public key's coordinates, shortened, so a new key gets a new id. */
const keyIdOf = (jwk: SigningJwk): string => `worker-${jwk.x.slice(0, 16)}`

/** The public half of the signing key, as a JWKS, or an empty set when the server has no key. */
export const workerJwksOf = (text: string | undefined): { readonly keys: ReadonlyArray<Record<string, string>> } => {
  const jwk = signingJwkOf(text)
  if (jwk === null) return { keys: [] }
  return { keys: [{ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, kid: keyIdOf(jwk), alg: "ES256", use: "sig" }] }
}

/** A new ES256 private JWK for `WORKER_SIGNING_KEY`, as one line of JSON. */
export const newWorkerSigningKey = async (): Promise<string> => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d })
}

/** What a launcher-started worker's token says. */
export interface WorkerTokenClaims {
  readonly organization: string
  /** The compute connector's worker id, `<pool>/<name>`. */
  readonly worker: string
  /** The one workflow it serves. */
  readonly workflow: string
  /** Milliseconds since the epoch: the worker's deadline, past which the token is no good. */
  readonly expiresAt: number
  readonly now: number
}

/**
 * Signs a worker's token with `signingKey` (`WORKER_SIGNING_KEY`) as `issuer`. It names the worker as its device, purpose
 * `work`, and only its workflow, and expires at the worker's deadline. Throws when the key is missing or malformed: a
 * worker started without a token could do nothing, so none is started.
 */
export const signWorkerToken = async (input: WorkerTokenClaims & { readonly issuer: string; readonly signingKey: string | undefined }): Promise<string> => {
  const jwk = signingJwkOf(input.signingKey)
  if (jwk === null) throw new Error(`the server has no ${WORKER_SIGNING_KEY_VARIABLE}; its deploy makes one`)
  const key = await crypto.subtle.importKey("jwk", { ...jwk, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
  const device = computeDevice(input.worker)
  const header = base64urlJson({ alg: "ES256", typ: "JWT", kid: keyIdOf(jwk) })
  const payload = base64urlJson({
    iss: input.issuer,
    aud: organizationWorkerAudience(input.organization),
    sub: device,
    iat: Math.floor(input.now / 1000),
    exp: Math.floor(input.expiresAt / 1000),
    organization: input.organization,
    purpose: "work",
    device,
    deviceName: `compute worker ${input.worker}`,
    workflows: [input.workflow],
  })
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`${header}.${payload}`))
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`
}

/** `GET ORGANIZATION_WORKER_JWKS_PATH`, which the app's `http.ts` routes here: the public key Convex checks worker tokens with. */
export const organizationWorkerJwks = httpActionGeneric(async () =>
  new Response(JSON.stringify(workerJwksOf(process.env[WORKER_SIGNING_KEY_VARIABLE])), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
  }),
)
