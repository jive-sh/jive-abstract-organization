import { WORKER_ISSUER } from "../worker-access/claims"

/**
 * A person calling the organization's server with the token Jive's server signed for them: their account and their role
 * in this organization, as Jive read it when it signed the token. A worker's token has the same issuer and no role, so it
 * is no person.
 */
export interface Person {
  readonly account: string
  readonly role: "owner" | "member"
}

/** The person an identity is, for this organization, or null. */
export const personOf = (identity: Record<string, unknown> | null, organization: string): Person | null => {
  if (identity === null || identity["issuer"] !== WORKER_ISSUER || identity["organization"] !== organization) return null
  const account = identity["subject"]
  const role = identity["role"]
  if (typeof account !== "string" || account.length === 0 || account.length > 200) return null
  if (role !== "owner" && role !== "member") return null
  return { account, role }
}
