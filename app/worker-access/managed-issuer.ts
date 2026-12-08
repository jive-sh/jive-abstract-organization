import type { WorkerPurpose } from "./claims"
import { organizationWorkerAudience, signOrganizationWorkerJwt, WORKER_SIGNING_KEY_VARIABLE } from "./organization-tokens"

/** The verified membership and current computer key behind a worker request. */
export interface ManagedWorkerAuthorization {
  readonly organization: string
  readonly account: string
  readonly role: "owner" | "member"
  readonly device: string
  readonly deviceName: string
  /** Fingerprint of the registered key that verified the machine's proof. */
  readonly deviceKeyFingerprint: string
  /** The authorization's deadline in Unix milliseconds, including the session and proof limits. */
  readonly expiresAt: number
}

/** Each call verifies the proof for this organization and purpose against the authority's current state. */
export interface ManagedWorkerAuthority<Proof> {
  authorize(request: { readonly organization: string; readonly purpose: WorkerPurpose; readonly proof: Proof }): Promise<ManagedWorkerAuthorization | null>
}

const MAX_TOKEN_SECONDS = 600
const refused = () => new Error("Worker grant is unavailable.")

/**
 * Issues a token with the organization's own ES256 key. The caller supplies the authority and the
 * workflow allowlists from server configuration. No route calls this until a device authority is installed.
 */
export const managedWorkerIssuer = <Proof>(input: {
  readonly organization: string
  readonly issuer: string
  readonly workflows: Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>
  readonly authority: ManagedWorkerAuthority<Proof>
  readonly readSigningKey?: () => string | undefined
  readonly now?: () => number
}) => async (purpose: WorkerPurpose, proof: Proof): Promise<{ readonly token: string; readonly expiresAt: number }> => {
  if (purpose !== "work" && purpose !== "intake") throw refused()
  const workflows = [...input.workflows[purpose]]
  if (workflows.length === 0 || workflows.length > 20 || workflows.some((name) => name.length === 0 || name.length > 200)) throw refused()
  const now = input.now ?? Date.now
  const request = { organization: input.organization, purpose, proof }
  const verified = await input.authority.authorize(request).catch(() => null)
  if (verified === null || verified.organization !== input.organization || verified.role !== "owner"
    || !verified.account || !verified.device || verified.device.length > 200 || verified.device.startsWith("compute:")
    || !verified.deviceName || verified.deviceName.length > 200 || !verified.deviceKeyFingerprint
    || !Number.isSafeInteger(verified.expiresAt)) throw refused()
  const authorization = { ...verified }

  const iat = Math.floor(now() / 1000)
  const exp = Math.min(iat + MAX_TOKEN_SECONDS, Math.floor(authorization.expiresAt / 1000))
  if (exp <= iat) throw refused()
  const expiresAt = exp * 1000
  const readSigningKey = input.readSigningKey ?? (() => process.env[WORKER_SIGNING_KEY_VARIABLE])
  const signingKey = readSigningKey()
  const token = await signOrganizationWorkerJwt(signingKey, {
    iss: input.issuer,
    aud: organizationWorkerAudience(input.organization),
    sub: authorization.account,
    iat,
    exp,
    organization: input.organization,
    purpose,
    device: authorization.device,
    deviceName: authorization.deviceName,
    workerKind: "managed",
    workflows,
  }).catch(() => { throw refused() })

  const latest = await input.authority.authorize(request).catch(() => null)
  if (latest === null || latest.organization !== authorization.organization || latest.account !== authorization.account
    || latest.role !== authorization.role || latest.device !== authorization.device || latest.deviceName !== authorization.deviceName
    || latest.deviceKeyFingerprint !== authorization.deviceKeyFingerprint || !Number.isSafeInteger(latest.expiresAt)
    || latest.expiresAt < expiresAt || expiresAt <= now() || readSigningKey() !== signingKey) throw refused()
  return { token, expiresAt }
}
