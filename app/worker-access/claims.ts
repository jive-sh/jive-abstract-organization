import { ConvexError } from "convex/values"

/**
 * WHO A WORKER IS: a token Jive's server signed for one machine of the organization's owner, for one purpose, which lasts
 * 10 minutes. The organization's server checks it (its `auth.config.ts` trusts only Jive's issuer and this organization's
 * audience), then `workerOf` checks what it says. Nothing here accepts a key, a session or another purpose's token.
 */

/** Jive's issuer: the only one a worker's token may have, and the one `organizationAuthConfig` trusts. */
export const WORKER_ISSUER = "https://api.jive.sh"

/** What a token for this organization is made for (a worker's, or a job's for the CI gate), so a token of one organization opens no other. */
export const organizationAudience = (organization: string): string => `jive-organization:${organization}`

/** What an access token for a person of this organization is made for: the app's token, signed by Jive's server with `typ` `jive-organization-access+jwt`. */
export const organizationAccessAudience = (organization: string): string => `jive-organization-access:${organization}`

/**
 * What a token may do. `work` takes tasks and reports on them; `intake` adds feedback items, nothing else. A token has
 * exactly one, and a purpose Jive adds later (such as a reader's) opens nothing here.
 */
export type WorkerPurpose = "work" | "intake"

export interface Worker {
  /** The machine: Jive's id of the device the token was issued to, never what a caller passes. */
  readonly device: string
  /** Its name as Jive knows it, for records. */
  readonly deviceName: string
  /** The workflows the purpose may touch, as Jive's server decided them. */
  readonly workflows: ReadonlyArray<string>
}

const strings = (value: unknown): ReadonlyArray<string> | null =>
  Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string" && entry.length > 0 && entry.length <= 200) ? value : null

/** What a caller is told it may not do: one answer, so a token of another organization or purpose learns nothing. */
export const REFUSED = "This worker's token doesn't allow this."

const refuse = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: REFUSED })
}

/**
 * The worker a token names, for one organization and purpose. The identity is Convex's, already checked against the
 * issuer's keys, the audience and the expiry: this checks what it claims, before anything is read or written.
 */
export const workerOf = (identity: Record<string, unknown> | null, expected: { readonly organization: string; readonly purpose: WorkerPurpose }): Worker => {
  if (identity === null) return refuse()
  const workflows = strings(identity["workflows"])
  if (identity["issuer"] !== WORKER_ISSUER) return refuse()
  if (identity["organization"] !== expected.organization) return refuse()
  if (identity["purpose"] !== expected.purpose) return refuse()
  const device = identity["device"]
  const deviceName = identity["deviceName"]
  if (typeof device !== "string" || device.length === 0 || device.length > 200) return refuse()
  if (typeof deviceName !== "string" || deviceName.length === 0 || deviceName.length > 200) return refuse()
  if (workflows === null || workflows.length === 0 || workflows.length > 20) return refuse()
  return { device, deviceName, workflows }
}

/** Refuses a workflow the token doesn't name; used for every workflow a call names, its own and any it reads or writes. */
export const refuseWorkflow = (worker: Worker, workflow: string): void => {
  if (!worker.workflows.includes(workflow)) refuse()
}
