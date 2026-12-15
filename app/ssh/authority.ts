import type { GenericActionCtx, GenericDataModel, UserIdentity } from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { Bytes } from "effect"
import { gitHost, type GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { callerOf, type Caller } from "../callers"
import { callerArgument } from "../connectors/caller"
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory"
import { validSshMessage } from "./wire"

const repositoryUse = v.object({
  operation: v.union(v.literal("sign"), v.literal("fetch"), v.literal("push")),
  connectionId: v.string(),
  repository: v.object({ id: v.string(), immutableId: v.string(), ownerImmutableId: v.string() }),
})
const hostUse = v.object({ operation: v.literal("ssh"), user: v.string() })
const fileUse = v.object({ operation: v.literal("file"), namespace: v.string() })
export const signRequest = v.object({
  publicKey: v.string(),
  data: v.bytes(),
  use: v.union(repositoryUse, hostUse, fileUse),
})
export type SignRequest = Infer<typeof signRequest>
type Context = GenericActionCtx<GenericDataModel>
type Person = Extract<Caller, { kind: "person" }>

interface Organization {
  readonly organization: string
  readonly organizationId: string
}
interface Member extends Organization {
  readonly account: string
  readonly role: Person["role"]
}
interface Message extends Member {
  readonly publicKey: string
  readonly data: ArrayBuffer
}
type Authorization<T> = (T & { readonly expiresAt: number }) | null
type Authorize<Use, Evidence = Use> = (input: {
  readonly identity: UserIdentity
  readonly use: Message & Use
}) => Promise<Authorization<Message & Evidence>>

/**
 * Proposal for the missing server-side checks. A token's role alone says nothing about revocation
 * since issuance. A key path, a client observation and repositories.get cannot establish an SSH grant.
 */
export interface OrganizationSshAuthority {
  /** Resolve the verified identity's live session and membership, including the stable organization ID. */
  currentMember(input: { readonly identity: UserIdentity } & Organization): Promise<Authorization<Member>>
  /**
   * Independently verify the current registration and Git host provider grant for these exact bytes.
   * For transport the authority must also bind the actual Git command and destination to the repository.
   */
  readonly authorizeRepositoryUse?: Authorize<Infer<typeof repositoryUse> & { readonly providerAccountId: string }>
  /**
   * Prove the SSH session belongs to an independently authorized server and user. The userauth
   * packet alone cannot identify a host. Refuse a session that could bypass a Git host restriction.
   */
  readonly authorizeHostUse?: Authorize<Infer<typeof hostUse>, Infer<typeof hostUse> & { readonly hostKeyFingerprint: string }>
  /** Check an independent file-signing grant for the exact namespace and message. */
  readonly authorizeFileUse?: Authorize<Infer<typeof fileUse>>
}

export interface OrganizationSshInput extends Organization {
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly authority?: OrganizationSshAuthority
}

export function refuse(): never {
  throw new ConvexError("Organization SSH access is unavailable.")
}

const live = (expiresAt: number) => Number.isSafeInteger(expiresAt) && expiresAt > Date.now()

export class OrganizationSshAccess {
  private readonly inventory: ConnectorInventory
  constructor(private readonly input: OrganizationSshInput) {
    this.inventory = new ConnectorInventory(input)
  }

  async member(ctx: Context) {
    const { organization, organizationId, authority } = this.input
    const identity = await ctx.auth.getUserIdentity()
    if (!authority || !identity) return refuse()
    const who = callerOf(identity, { organization, githubOwnerId: undefined, now: Date.now(), pipelineIdentities: [] })
    if (who.status !== "allowed" || who.caller.kind !== "person") return refuse()
    const member = await authority.currentMember({ identity, organization, organizationId })
    if (!member || member.organizationId !== organizationId || member.organization !== organization ||
        member.account !== who.caller.account || member.role !== who.caller.role || !live(member.expiresAt)) return refuse()
    return { identity, caller: who.caller, expiresAt: member.expiresAt }
  }

  async authorize(input: { readonly ctx: Context; readonly request: SignRequest }) {
    const { ctx, request } = input
    const { organization, organizationId, authority } = this.input
    if (!authority || !validSshMessage(request)) return refuse()
    const { identity, caller, expiresAt } = await this.member(ctx)
    const { account, role } = caller
    const { use, publicKey, data } = request
    const message = { organization, organizationId, account, role, publicKey, data: data.slice(0) }
    const check = ({ grant, target }: { grant: Message & { expiresAt: number }; target: string }) => {
      if (!live(expiresAt) || !live(grant.expiresAt) || grant.organizationId !== organizationId ||
          grant.organization !== organization || grant.account !== account || grant.role !== role ||
          grant.publicKey !== publicKey || !Bytes.Equivalence(new Uint8Array(grant.data), new Uint8Array(data))) return refuse()
      return { account, role, target, expiresAt: Math.min(expiresAt, grant.expiresAt) }
    }

    if (use.operation === "ssh") {
      const grant = await authority.authorizeHostUse?.({ identity, use: { ...message, ...use } })
      if (grant?.operation !== "ssh" || grant.user !== use.user || !grant.hostKeyFingerprint.trim()) return refuse()
      return check({ grant, target: grant.hostKeyFingerprint })
    }
    if (use.operation === "file") {
      const grant = await authority.authorizeFileUse?.({ identity, use: { ...message, ...use } })
      if (grant?.operation !== "file" || grant.namespace !== use.namespace) return refuse()
      return check({ grant, target: grant.namespace })
    }
    if (!authority.authorizeRepositoryUse) return refuse()
    const providerAccountId = await this.repositoryAccount({ ctx, caller, use })
    const { repository } = use
    const grant = await authority.authorizeRepositoryUse({
      identity, use: { ...message, ...use, repository: { ...repository }, providerAccountId },
    })
    if (!grant || grant.providerAccountId !== providerAccountId || grant.connectionId !== use.connectionId ||
        grant.operation !== use.operation || grant.repository.id !== repository.id ||
        grant.repository.immutableId !== repository.immutableId || grant.repository.ownerImmutableId !== repository.ownerImmutableId) return refuse()
    return check({ grant, target: providerAccountId })
  }

  private async repositoryAccount(input: { ctx: Context; caller: Person; use: Infer<typeof repositoryUse> }) {
    const { ctx, caller, use: { connectionId, repository } } = input
    const { organization, components } = this.input
    const format = gitHost.resourceTypes.repository.id
    const address = this.inventory.addressOf(connectionId)
    if (!address || format.parse(repository.id)?.id !== repository.id ||
        !repository.immutableId.trim() || !repository.ownerImmutableId.trim()) return refuse()

    const host = components[address.connector.mount] as GitHostComponentApi | undefined
    if (!host?.connection) return refuse()
    const types = await ctx.runQuery(host.connection.types, {})
    if (!types.some(({ provider, type }) => provider === gitHost.kind && type === "repository")) return refuse()
    const connection = address.componentConnection
    const attached = await ctx.runQuery(host.connection.forOrganization, { organization })
    const selected = attached.filter((one) => one.connection === connection)
    const account = selected[0]
    if (!account || selected.length !== 1 || !account.account.id.trim() ||
        !account.resources.some(({ provider, resourceType }) => provider === gitHost.kind && resourceType === "repository")) return refuse()

    const result = await ctx.runAction(host.repositories.get, { connection, caller: callerArgument(caller, organization), id: repository.id })
    if (result.status !== "found") return refuse()
    const repo = result.resource
    if (repo.id !== repository.id || format.ofParts({ organization: repo.organization, name: repo.name })?.id !== repo.id ||
        repo.immutableId !== repository.immutableId || repo.ownerImmutableId !== repository.ownerImmutableId) return refuse()
    return account.account.id
  }
}
