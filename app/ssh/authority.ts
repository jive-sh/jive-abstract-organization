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
type RepositoryMessage = Message & Infer<typeof repositoryUse> & { readonly providerAccountId: string }

export interface OrganizationSshAuthority {
  /** Resolve the verified identity's live session and membership, including the stable organization ID. */
  currentMember(input: { readonly identity: UserIdentity } & Organization): Promise<Authorization<Member>>
  /**
   * Independently verify the current registration and Git host provider grant for these exact bytes.
   * For transport the authority must also bind the actual Git command and destination to the repository.
   */
  authorizeRepositoryUse?(input: {
    readonly identity: UserIdentity
    readonly use: RepositoryMessage
  }): Promise<Authorization<RepositoryMessage>>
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
    // These two protocols use the owner's current role directly. Neither consults a repository.
    if (use.operation === "ssh" || use.operation === "file") {
      if (role !== "owner") return refuse()
      return { account, role, expiresAt, target: use.operation === "ssh" ? use.user : use.namespace }
    }

    // A provider read cannot prove which command follows SSH authentication or what a Git digest covers.
    if (!authority.authorizeRepositoryUse) return refuse()
    const { providerAccountId, connectionExpiresAt } = await this.repositoryAccount({ ctx, caller, use })
    const { repository } = use
    const grant = await authority.authorizeRepositoryUse({
      identity, use: { organization, organizationId, account, role, publicKey, data: data.slice(0),
        ...use, repository: { ...repository }, providerAccountId },
    })
    if (!grant || !live(expiresAt) || !live(grant.expiresAt) || grant.organizationId !== organizationId ||
        grant.organization !== organization || grant.account !== account || grant.role !== role ||
        grant.publicKey !== publicKey || !Bytes.Equivalence(new Uint8Array(grant.data), new Uint8Array(data)) ||
        grant.providerAccountId !== providerAccountId || grant.connectionId !== use.connectionId ||
        grant.operation !== use.operation || grant.repository.id !== repository.id ||
        grant.repository.immutableId !== repository.immutableId || grant.repository.ownerImmutableId !== repository.ownerImmutableId) return refuse()
    const current = await this.member(ctx)
    const deadline = Math.min(expiresAt, current.expiresAt, grant.expiresAt, connectionExpiresAt ?? Infinity)
    if (current.caller.account !== account || current.caller.role !== role || !live(deadline)) return refuse()
    return { account, role, target: providerAccountId, expiresAt: deadline }
  }

  private async repositoryAccount(input: { ctx: Context; caller: Person; use: Infer<typeof repositoryUse> }) {
    const { ctx, caller, use: { connectionId, repository } } = input
    const { organization, components } = this.input
    const format = gitHost.resourceTypes.repository.id
    const address = this.inventory.addressOf(connectionId)
    if (!address || this.input.installed.filter(({ mount }) => mount === address.connector.mount).length !== 1 ||
        format.parse(repository.id)?.id !== repository.id ||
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
        (account.expiresAt !== null && !live(account.expiresAt)) ||
        !account.resources.some(({ provider, resourceType }) => provider === gitHost.kind && resourceType === "repository")) return refuse()

    const result = await ctx.runAction(host.repositories.get, { connection, caller: callerArgument(caller, organization), id: repository.id })
    if (result.status !== "found") return refuse()
    const repo = result.resource
    if (repo.id !== repository.id || format.ofParts({ organization: repo.organization, name: repo.name })?.id !== repo.id ||
        repo.immutableId !== repository.immutableId || repo.ownerImmutableId !== repository.ownerImmutableId) return refuse()
    return { providerAccountId: account.account.id, connectionExpiresAt: account.expiresAt }
  }
}
