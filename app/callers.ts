import { jobHolder, pipelineJobOf, type PipelineIdentity, type PipelineJob } from "./ci-gate/claims"
import { WORKER_ISSUER } from "./worker-access/claims"

/**
 * WHO IS CALLING the organization's connectors, from the identity Convex verified (`organizationAuthConfig`), and the
 * holder its grants name. Two callers may: a job the CI gate lets in (`pipelineJobOf`), acting as its repository, and a
 * person whose token Jive's server signed for this organization, acting as their account. Nothing else is a caller:
 * a worker's token (it has no role) opens none of these functions.
 */
export type Caller =
  | { readonly kind: "job"; readonly holder: string; readonly job: PipelineJob }
  | { readonly kind: "person"; readonly holder: string; readonly account: string; readonly role: "owner" | "member" }

export type CallerAnswer = { readonly status: "allowed"; readonly caller: Caller } | { readonly status: "refused"; readonly reason: string }

const NOT_ALLOWED = "This caller may not use this organization's connectors."

/**
 * A person's access token from Jive's server (the app's, audience `jive-organization-access:<organization>`, at most ten
 * minutes): Jive's issuer, this organization, their account (`sub`, which Convex gives as `subject`) and their role in
 * the organization as Jive read it when it signed the token. A worker's token, under its own audience, has no role.
 */
const personOf = (identity: Record<string, unknown>, organization: string): CallerAnswer => {
  const account = identity["subject"]
  const role = identity["role"]
  if (identity["organization"] !== organization || typeof account !== "string" || account.length === 0 || account.length > 200) return { status: "refused", reason: NOT_ALLOWED }
  // A worker's token (under the workers' own audience) names a device and a purpose; it is never a person's, whatever else it claims.
  if (identity["purpose"] !== undefined || identity["device"] !== undefined) return { status: "refused", reason: NOT_ALLOWED }
  if (role !== "owner" && role !== "member") return { status: "refused", reason: NOT_ALLOWED }
  return { status: "allowed", caller: { kind: "person", holder: `account:${account}`, account, role } }
}

/**
 * The caller an identity is, for this organization, or why it is none. `githubOwnerId` is this organization's GitHub
 * owner; `pipelineIdentities` are its installed git host connectors' (`pipelineIdentitiesOf`), the only pipelines a job
 * may come from.
 */
export const callerOf = (identity: Record<string, unknown> | null, expected: {
  readonly organization: string
  readonly githubOwnerId: string | undefined
  readonly now: number
  readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>
}): CallerAnswer => {
  if (identity === null) return { status: "refused", reason: "the call carries no token for this organization" }
  if (identity["issuer"] === WORKER_ISSUER) return personOf(identity, expected.organization)
  const gate = pipelineJobOf(identity, expected)
  return gate.status === "refused" ? gate : { status: "allowed", caller: { kind: "job", holder: jobHolder(gate.job), job: gate.job } }
}
