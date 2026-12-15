import {
  createFunctionHandle, internalActionGeneric, makeFunctionReference,
  type FunctionReference, type GenericActionCtx, type GenericDataModel, type UserIdentity,
} from "convex/server"
import { v, type Infer } from "convex/values"
import type { ResourceTypeRef } from "jive-abstract-connector"
import { gitHost, type GitHostComponentApi, type GitHostConnectionHooks, type GitHostKeyAuthority } from "jive-abstract-resource-provider-git-host"
import { callerOf } from "../callers"
import type { OrganizationSshAuthority } from "../ssh/authority"
import { validPublicKey } from "../ssh/wire"
import { callerArgument } from "./caller"
import { approvalArgs, protectApproval, readApproval, registrationBinding, type Replacing } from "./git-host-approval"
import { organizationKeyLookup } from "./git-host-registration"
import { ConnectorInventory, type InstalledConnector } from "./inventory"

type Context = GenericActionCtx<GenericDataModel>
type Approval = Awaited<ReturnType<GitHostKeyAuthority["organizationSshKey"]>>
type Registration = Awaited<ReturnType<GitHostConnectionHooks["ensureOrganizationSshKey"]>>
type Check = Infer<typeof approvalArgs>
type Device = { owner: string; organization: string; requestId: string }
type Consent = { status: "ordinary" } | { status: "denied" } |
  { status: "requested"; attempt: string; binding: string; expiresAt: number; replacing?: Replacing }
type Host = GitHostComponentApi & {
  deviceSignIn: { registration: FunctionReference<"query", "internal", Device & { connection?: string }, Consent> }
  connection: { ensureOrganizationSshKey: FunctionReference<"action", "internal", Check & { authority: string }, Registration> }
}
export interface GitHostRegistration {
  readonly consent: string
  readonly registration: {
    readonly name: string
    readonly input: { readonly _tag: "Choice"; readonly options: readonly string[] }
  }
}
export interface GitHostSignInConfig {
  readonly module: string
  readonly authority: Pick<OrganizationSshAuthority, "currentMember">
}
interface Installation {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly gitHostSignIn?: GitHostSignInConfig
}
const denied = { status: "authorizationRequired" } as const
const repository = (one: ResourceTypeRef) =>
  one.provider === gitHost.kind && one.resourceType === gitHost.connectionHooks.ensureOrganizationSshKey.resourceType

/** Candidate transport for GitHostKeyAuthority. Only the installer can supply the callback and the caller. */
export class GitHostSignIn {
  constructor(private readonly input: Installation) {}

  choice(connector: InstalledConnector) {
    if (!this.input.gitHostSignIn || !connector.requestedResources || !connector.gitHost) return null
    const { name, input } = connector.gitHost.registration
    return { name, input: { _tag: input._tag, options: [...input.options] } }
  }

  selection({ connector, values }: { connector: InstalledConnector; values: Readonly<Record<string, string>> }) {
    const choice = this.choice(connector)
    if (!choice || !Object.hasOwn(values, choice.name)) return { inputs: values, register: false }
    const { [choice.name]: value, ...inputs } = values
    if (!value || !choice.input.options.includes(value)) return null
    return { inputs, register: value === connector.gitHost?.consent }
  }

  private host(mount: string) {
    const matches = this.input.installed.filter((one) => one.mount === mount)
    if (matches.length !== 1 || !this.choice(matches[0]!)) return null
    return this.input.components[mount] as Host | undefined
  }

  private async owner(input: { ctx: Context; identity: UserIdentity | null; mount: string; account: string; replacing?: Replacing }) {
    const { ctx, identity, mount, account } = input
    const { organization, gitHostSignIn } = this.input
    if (!identity || !gitHostSignIn || !this.host(mount)) return null
    const who = callerOf(identity, { organization, githubOwnerId: undefined, pipelineIdentities: [], now: Date.now() })
    if (who.status !== "allowed" || who.caller.kind !== "person" || who.caller.role !== "owner" ||
        who.caller.account !== account || !account.trim()) return null
    const key = await ctx.runQuery(organizationKeyLookup, {})
    if (!key || !key.organizationId || key.organizationId !== identity.organizationId || !validPublicKey(key.publicKey)) return null
    const { organizationId, publicKey } = key
    const current = await gitHostSignIn.authority.currentMember({ identity, organization, organizationId })
    if (!current || current.account !== account || current.role !== "owner" || current.organization !== organization ||
        current.organizationId !== organizationId || !Number.isSafeInteger(current.expiresAt) || current.expiresAt <= Date.now()) return null
    const binding = await registrationBinding({ organization, organizationId, mount, account, publicKey, replacing: input.replacing })
    return { identity, caller: callerArgument(who.caller, organization), binding, publicKey, expiresAt: current.expiresAt }
  }

  async start(input: { ctx: Context; mount: string; account: string; requested: ResourceTypeRef[]; expectedConnectionId?: string }) {
    if (!input.requested.some(repository)) return null
    const { ctx, mount, expectedConnectionId } = input
    let replacing: Replacing | undefined
    if (expectedConnectionId !== undefined) {
      const address = new ConnectorInventory(this.input).addressOf(expectedConnectionId)
      const host = this.host(mount)
      if (!host || !address || address.connector.mount !== mount) return null
      const connection = address.componentConnection
      const accountId = await this.attached({ ctx, host, connection })
      if (!accountId) return null
      replacing = { connection, accountId }
    }
    const owner = await this.owner({ ...input, replacing, identity: await ctx.auth.getUserIdentity() })
    return owner && { organizationSshKeyBinding: owner.binding, ...(replacing === undefined ? {} : { replacing }) }
  }

  async poll(input: { ctx: Context; mount: string; account: string; requestId: string }) {
    const { ctx, mount, account, requestId } = input
    const host = this.host(mount)
    if (!host) return null
    const consent = await ctx.runQuery(host.deviceSignIn.registration, { owner: account, organization: this.input.organization, requestId })
    if (consent.status === "ordinary") return consent
    if (consent.status !== "requested" || !consent.attempt || !Number.isSafeInteger(consent.expiresAt)) return null
    const { replacing } = consent
    if (replacing !== undefined && await this.attached({ ctx, host, connection: replacing.connection }) !== replacing.accountId) return null
    const owner = await this.owner({ ...input, replacing, identity: await ctx.auth.getUserIdentity() })
    if (!owner || consent.binding !== owner.binding || consent.expiresAt <= Date.now()) return null
    return consent
  }

  private async attached(input: { ctx: Context; host: Host; connection: string }) {
    const { ctx, host, connection } = input
    const attached = await ctx.runQuery(host.connection.forOrganization, { organization: this.input.organization })
    const selected = attached.filter((one) => one.connection === connection)
    const current = selected[0]
    if (selected.length !== 1 || !current?.account.id.trim() || !current.resources.some(repository) ||
        (current.expiresAt !== null && !(current.expiresAt > Date.now()))) return null
    return current.account.id
  }

  async complete(input: {
    ctx: Context; mount: string; account: string; requestId: string; connection: string
    consent: Extract<Consent, { status: "requested" }>
  }): Promise<Registration> {
    const { ctx, mount, account, connection, requestId, consent } = input
    const host = this.host(mount)
    const config = this.input.gitHostSignIn
    if (!host || !config) return denied
    const { replacing } = consent
    if (replacing !== undefined && replacing.connection !== connection) return { status: "accountMismatch" }
    const accountId = await this.attached({ ctx, host, connection })
    if (replacing !== undefined && replacing.accountId !== accountId) return { status: "accountMismatch" }
    const owner = await this.owner({ ctx, mount, account, replacing, identity: await ctx.auth.getUserIdentity() })
    if (!accountId || !owner || owner.binding !== consent.binding || consent.expiresAt <= Date.now()) return denied
    const target = { connection, caller: owner.caller, requestId, attempt: consent.attempt }
    const proof = await protectApproval({
      ctx, target, mount, accountId, identity: owner.identity, binding: owner.binding, reconnect: replacing !== undefined,
    })
    if (!proof) return denied
    const authority = await createFunctionHandle(makeFunctionReference<"action", Check, Approval>(`${config.module}:organizationSshKey`))
    const result = await ctx.runAction(host.connection.ensureOrganizationSshKey, { ...target, proof, authority })
    if (result.status !== "ready") return result
    return await this.attached({ ctx, host, connection }) === accountId && owner.expiresAt > Date.now() &&
      consent.expiresAt > Date.now() && (await this.owner({ ctx, mount, account, replacing, identity: await ctx.auth.getUserIdentity() }))?.binding === owner.binding
      ? result : denied
  }

  readonly organizationSshKey = internalActionGeneric({
    args: approvalArgs.fields,
    returns: v.union(
      v.object({ status: v.literal("authorized"), accountId: v.string(), publicKey: v.string() }),
      v.object({ status: v.literal("authorizationRequired") }),
    ),
    handler: async (ctx, target): Promise<Approval> => {
      try {
        const proof = await readApproval({ ctx, target })
        if (!proof) return denied
        const { identity, mount, accountId, binding } = proof
        const host = this.host(mount)
        if (!host || await this.attached({ ctx, host, connection: target.connection }) !== accountId) return denied
        const replacing = proof.reconnect ? { connection: target.connection, accountId } : undefined
        const current = await this.owner({ ctx, identity, mount, account: identity.subject, replacing })
        if (!current || current.binding !== binding || current.caller.holder !== target.caller.holder ||
            current.caller.organization !== target.caller.organization) return denied
        return { status: "authorized", publicKey: current.publicKey, accountId }
      } catch {
        return denied
      }
    },
  })
}
