import {
  internalQueryGeneric, makeFunctionReference, type GenericActionCtx, type GenericDataModel, type UserIdentity,
} from "convex/server"
import { Equal, Option, Result, Schema } from "effect"
import { gitHost, type GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { callerOf } from "../callers"
import type { InstalledConnector } from "../connectors/inventory"
import type { RepositoryAccounts } from "../connectors/repository-accounts"
import type { issuerMembership } from "../ssh/membership"
import { mountName, type ConnectorAccess, type ConnectorManagementAuthority } from "./connector-management-contract"
import { sha256 } from "./lock-preparation"
import { sourceRepositoryOf } from "./source-repository"
import type { ReplacingConnector } from "./writers"

type Context = GenericActionCtx<GenericDataModel>
type Writer = ConnectorAccess["writer"]
type WriterSnapshot = { writer: Writer; inventory: string }

export interface ConnectorOperator {
  readonly membership: ReturnType<typeof issuerMembership>
  /** Only the read capability. resolve() can seed a missing repository pin. */
  readonly accounts: Pick<RepositoryAccounts, "list">
  readonly removalEvidence?: ConnectorManagementAuthority["removalEvidence"]
}

export interface Deployment {
  readonly module: string
  readonly organization: string
  readonly components: Readonly<Record<string, object>>
  readonly connectors: readonly (ReplacingConnector & { readonly identity?: InstalledConnector["identity"] })[]
  readonly dependencies: Readonly<Record<string, string>>
  readonly operator: ConnectorOperator
}

const validMount = Schema.is(mountName)
const identifier = Schema.is(Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isPattern(/^[^\s:\p{Cc}\p{Cf}]+$/u)))
const proofOf = Schema.decodeUnknownOption(Schema.Struct({
  writable: Schema.Literal(true),
  head: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
}), { onExcessProperty: "error" })
// Proposal. A connector declares support in its deployed identity. A Convex reference proxy
// resolves even a nonexistent function, and the legacy writable boolean proves no write grant.
const implementsProof = Schema.is(Schema.Struct({ sourceWriteAccessVersion: Schema.Literal(1) }))

export function hasSourceProvider(input: Deployment) {
  return input.connectors.some(({ identity }) => implementsProof(identity))
}

export async function currentOwner(input: {
  readonly identity: UserIdentity | null
  readonly organization: string
  readonly organizationId: string
  readonly membership: ConnectorOperator["membership"]
}) {
  const { identity, organization, organizationId, membership } = input
  const who = callerOf(identity, { organization, githubOwnerId: undefined, pipelineIdentities: [], now: Date.now() })
  if (!identity || who.status !== "allowed" || who.caller.kind !== "person" || who.caller.role !== "owner" ||
      !/^[A-Za-z0-9_-]+$/.test(organizationId) || process.env["JIVE_ORGANIZATION_ID"] !== organizationId ||
      identity.organizationId !== organizationId || !identity.deployment || identity.deployment !== process.env["CONVEX_CLOUD_URL"]) return null
  const live = await membership.currentMember({ identity, organization, organizationId })
  if (!live || live.account !== who.caller.account || live.role !== "owner" || live.organization !== organization ||
      live.organizationId !== organizationId || live.expiresAt !== identity.membershipExpiresAt ||
      !Number.isSafeInteger(live.expiresAt) || live.expiresAt <= Date.now() ||
      process.env["JIVE_ORGANIZATION_ID"] !== organizationId || process.env["CONVEX_CLOUD_URL"] !== identity.deployment) return null
  return live
}

/** Read every installed component and the saved pins together. No one-account shortcut, refresh,
 * activation, fallback to a different mount, or grant mutation is allowed here. */
export const connectorWriter = (input: Deployment | undefined) => internalQueryGeneric({
  args: {},
  handler: async (ctx): Promise<WriterSnapshot | null> => {
    const source = sourceRepositoryOf(process.env)
    if (!input || Result.isFailure(source)) return null
    const { id, immutableId } = source.success
    const mounts = new Set<string>()
    const inventory = []
    const writers: Writer[] = []
    for (const { mount, identity, movesFrom } of input.connectors) {
      if (!validMount(mount) || Object.hasOwn(Object.prototype, mount) || mounts.has(mount) || !identity?.system) return null
      mounts.add(mount)
      const component = input.components[mount] as GitHostComponentApi | undefined
      if (!component?.connection) return null
      const types = await ctx.runQuery(component.connection.types, {})
      if (!Array.isArray(types) || !types.length || new Set(types.map(({ type }) => type)).size !== types.length ||
          types.some((one) => !identifier(one.type) || !identifier(one.provider) || !Array.isArray(one.permissions))) return null
      const saved = (await input.operator.accounts.list(ctx, mount)).filter((one) => one.id === immutableId)
      const [pin] = saved
      if (saved.length !== 1 || !pin || pin.name !== id) return null
      inventory.push({ mount, system: identity.system, types, movesFrom: movesFrom?.map((one) => one.mount), pin: pin.connectionId })
      const repository = types.find((one) => one.provider === gitHost.kind && one.type === "repository")
      if (!repository || pin.connectionId === null) continue
      const { sourceWriteAccess, commitSource } = gitHost.resourceTypes.repository.operations
      if (!implementsProof(identity) || !repository.permissions.includes(sourceWriteAccess.requires) ||
          !repository.permissions.includes(commitSource.requires)) return null
      const attached = await ctx.runQuery(component.connection.forOrganization, { organization: input.organization })
      const matches = attached.filter((one) => mount + ":" + one.connection === pin.connectionId)
      const [selected] = matches
      if (matches.length !== 1 || !selected || !identifier(selected.connection) || !identifier(selected.account?.id) ||
          (selected.expiresAt !== null && (!Number.isSafeInteger(selected.expiresAt) || selected.expiresAt <= Date.now())) ||
          !Array.isArray(selected.resources) ||
          selected.resources.filter((one) => one.provider === gitHost.kind && one.resourceType === "repository").length !== 1) return null
      writers.push({ mount, connection: selected.connection, providerAccountId: selected.account.id })
    }
    const [writer] = writers
    if (writers.length !== 1 || !writer) return null
    return { writer, inventory: JSON.stringify({ source: source.success, inventory, writer, dependencies: input.dependencies }) }
  },
})

export function providerAuthority(input: Deployment, ctx: Context, offers: ConnectorManagementAuthority["offers"]): ConnectorManagementAuthority {
  const { organization, components, operator } = input
  const snapshot = makeFunctionReference<"query", Record<string, never>, WriterSnapshot | null>(`${input.module}:connectorWriter`)
  return {
    offers,
    removalEvidence: operator.removalEvidence,
    async currentAccess({ identity, organization: tenant, organizationId, repository, holder }) {
      const check = () => currentOwner({ identity, organization, organizationId, membership: operator.membership })
      const owner = await check()
      const source = sourceRepositoryOf(process.env)
      if (!owner || tenant !== organization || Result.isFailure(source) || !Equal.equals(repository, source.success)) return null
      const before = await ctx.runQuery(snapshot, {})
      if (!before) return null
      const { writer, inventory } = before
      const host = components[writer.mount] as GitHostComponentApi | undefined
      if (!host?.repositories?.sourceWriteAccess) return null
      const request = {
        connection: writer.connection, caller: { holder, organization }, id: repository.id,
        repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
        verify: { branch: repository.branch, providerAccountId: writer.providerAccountId },
      }
      const proof = proofOf(await ctx.runAction(host.repositories.sourceWriteAccess, request))
      if (Option.isNone(proof) || !Equal.equals(before, await ctx.runQuery(snapshot, {}))) return null
      const revision = await sha256(JSON.stringify({ deployment: identity.deployment, inventory }))
      if (!Equal.equals(owner, await check())) return null
      return { ...owner, repository, writer, holder, revision, head: proof.value.head, read: true, writeSource: true }
    },
  }
}
