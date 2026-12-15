import type { GenericActionCtx, GenericDataModel, UserIdentity } from "convex/server"
import { v, type Infer } from "convex/values"
import { Option, Schema } from "effect"
import { open, seal } from "jive-abstract-connector"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { WORKER_ISSUER } from "../worker-access/claims"

type Context = GenericActionCtx<GenericDataModel>
const target = {
  ...gitHost.connectionHooks.ensureOrganizationSshKey.args.fields,
  requestId: v.string(), attempt: v.string(),
}
export const approvalArgs = v.object({
  ...target, proof: v.object({ sealed: v.string(), keyVersion: v.number() }),
})
type Target = Omit<Infer<typeof approvalArgs>, "proof">

// Component calls do not inherit ctx.auth. Carry only verified membership claims inside this poll,
// bound to Convex's request ID. The callback must still ask the issuer about the original session.
const Owner = Schema.Struct({
  tokenIdentifier: Schema.NonEmptyString, issuer: Schema.Literal(WORKER_ISSUER), subject: Schema.NonEmptyString,
  role: Schema.Literal("owner"), organization: Schema.NonEmptyString, organizationId: Schema.NonEmptyString,
  deployment: Schema.NonEmptyString, membershipCheck: Schema.NonEmptyString, membershipExpiresAt: Schema.Int,
})
const Approval = Schema.fromJsonString(Schema.Struct({
  identity: Owner, mount: Schema.NonEmptyString, accountId: Schema.NonEmptyString, binding: Schema.NonEmptyString,
  reconnect: Schema.Boolean,
}))
const decodeOwner = Schema.decodeUnknownOption(Owner)
const decodeApproval = Schema.decodeUnknownOption(Approval, { onExcessProperty: "error" })

async function context(input: { ctx: Context; target: Target }) {
  const { requestId } = await input.ctx.meta.getRequestMetadata()
  const { caller, connection, requestId: deviceRequest, attempt } = input.target
  if (!requestId) return null
  return JSON.stringify({
    purpose: "git-host-registration", requestId, organization: caller.organization,
    holder: caller.holder, connection, deviceRequest, attempt,
  })
}

export async function protectApproval(input: {
  ctx: Context; target: Target; identity: UserIdentity; mount: string; accountId: string; binding: string; reconnect: boolean
}) {
  const maybeOwner = decodeOwner(input.identity)
  const aad = await context(input)
  if (!aad || Option.isNone(maybeOwner)) return null
  const { mount, accountId, binding } = input
  const encrypted = await seal(process.env["CONNECTION_KEY"], JSON.stringify({
    identity: maybeOwner.value, mount, accountId, binding, reconnect: input.reconnect,
  }), aad)
  return typeof encrypted === "string" ? null : encrypted
}

export async function readApproval(input: { ctx: Context; target: Infer<typeof approvalArgs> }) {
  const aad = await context(input)
  if (!aad) return null
  const result = await open(process.env["CONNECTION_KEY"], input.target.proof, aad)
  if (typeof result === "string") return null
  return Option.getOrNull(decodeApproval(result.plaintext))
}

export type Replacing = { connection: string; accountId: string }

export async function registrationBinding(input: {
  organization: string; organizationId: string; mount: string; account: string; publicKey: string; replacing?: Replacing
}) {
  const { organization, organizationId, mount, account, publicKey, replacing } = input
  // Convex may reorder object fields. Always serialize both IDs in the same order.
  const bytes = new TextEncoder().encode(JSON.stringify({
    organization, organizationId, mount, account, publicKey,
    replacing: replacing && { connection: replacing.connection, accountId: replacing.accountId },
  }))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
}
