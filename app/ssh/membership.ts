import { convexUrl } from "@jive-sh/server-client"
import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"
import { Option, Schema } from "effect"
import { WORKER_ISSUER } from "../worker-access/claims"
import type { OrganizationSshAuthority } from "./authority"

const Membership = Schema.Struct({
  organization: Schema.NonEmptyString,
  organizationId: Schema.NonEmptyString,
  deployment: Schema.String.check(Schema.isPattern(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/)),
  account: Schema.NonEmptyString,
  role: Schema.Literals(["owner", "member"]),
  expiresAt: Schema.Int,
  nonce: Schema.String,
})
const decodeMember = Schema.decodeUnknownOption(Membership, { onExcessProperty: "error" })
const managed = Schema.is(Membership.fields.deployment)
const check = makeFunctionReference<"mutation", typeof Membership.Type & { membershipCheck: string }, unknown>(
  "organizations:currentMember",
)

/** The signed reference lets the issuer recheck the original session without forwarding a bearer token. */
export function issuerMembership(input: {
  readonly readDeployment?: () => string | undefined
  readonly request?: (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>
} = {}): Pick<OrganizationSshAuthority, "currentMember"> {
  const readDeployment = input.readDeployment ?? (() => process.env["CONVEX_CLOUD_URL"])
  return {
    async currentMember({ identity, organization, organizationId }) {
      const deployment = readDeployment()
      const { subject: account, role, membershipCheck, membershipExpiresAt: expiresAt } = identity
      if (identity.issuer !== WORKER_ISSUER || identity.device !== undefined || identity.purpose !== undefined ||
          identity.organization !== organization || identity.organizationId !== organizationId || !organizationId ||
          !managed(deployment) || identity.deployment !== deployment ||
          !account || (role !== "owner" && role !== "member") ||
          typeof membershipCheck !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(membershipCheck) ||
          typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return null

      const request = input.request ?? fetch
      const client = new ConvexHttpClient(convexUrl, {
        logger: false,
        fetch: Object.assign(
          async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            const response = await request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(5_000) })
            // The Convex client also decodes function errors. No error body may confirm membership.
            return response.ok && !response.redirected ? response : Response.error()
          },
          { preconnect: fetch.preconnect },
        ),
      })
      const nonce = crypto.randomUUID()
      const answer = await client.mutation(check, {
        organization, organizationId, deployment, account, role, membershipCheck, expiresAt, nonce,
      }).catch(() => null)
      const maybeMember = decodeMember(answer)
      if (Option.isNone(maybeMember)) return null
      const member = maybeMember.value
      if (member.organization !== organization || member.organizationId !== organizationId ||
          member.deployment !== deployment || readDeployment() !== deployment || member.account !== account ||
          member.role !== role || member.expiresAt !== expiresAt || member.nonce !== nonce || expiresAt <= Date.now()) return null
      return { organization, organizationId, account, role, expiresAt }
    },
  }
}
