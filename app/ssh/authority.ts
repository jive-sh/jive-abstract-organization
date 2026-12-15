import type { GenericActionCtx, GenericDataModel, UserIdentity } from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { Effect } from "effect"
import { callerOf, type Caller } from "../callers"
import type { InstalledConnector } from "../connectors/inventory"
import { GitAuthorization } from "../git-authorization/authorization"
import type { GitSetupInput } from "../git-setup/functions"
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
type RepositoryMessage = Message & Infer<typeof repositoryUse> & {
  readonly providerAccountId: string
  readonly host: string
  readonly gitIdentity?: { readonly name: string; readonly email: string }
}

export interface OrganizationSshAuthority {
  /** Resolve the verified identity's live session and membership, including the stable organization ID. */
  currentMember(input: { readonly identity: UserIdentity } & Organization): Promise<Authorization<Member>>
  /**
   * Proposal for a trusted operation verifier. Return an independent, current authorization for the exact bytes.
   * Transport requires control of the destination, session and sole Git command. For signing, check the
   * original Git object, digest and provider identity against an authorized repository operation.
   * Neither the request nor the provider's read grant establishes those facts. Absence denies Git use.
   */
  authorizeRepositoryUse?(input: {
    readonly identity: UserIdentity
    readonly use: RepositoryMessage
  }): Promise<Authorization<RepositoryMessage>>
}

export interface OrganizationSshInput extends Organization {
  readonly configuration?: GitSetupInput["configuration"]
  readonly environment?: GitSetupInput["environment"]
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly authority?: OrganizationSshAuthority
}

export function refuse(): never {
  throw new ConvexError("Organization SSH access is unavailable.")
}

const live = (expiresAt: number) => Number.isSafeInteger(expiresAt) && expiresAt > Date.now()

export class OrganizationSshAccess {
  constructor(private readonly input: OrganizationSshInput) {}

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
    const { configuration, authority } = this.input
    if (!authority || !validSshMessage(request)) return refuse()
    const { identity, caller, expiresAt } = await this.member(ctx)
    const { account, role } = caller
    const { use, publicKey, data } = request
    // These two protocols use the owner's current role directly. Neither consults a repository.
    if (use.operation === "ssh" || use.operation === "file") {
      if (role !== "owner") return refuse()
      return { account, role, expiresAt, target: use.operation === "ssh" ? use.user : use.namespace }
    }

    if (!configuration) return refuse()
    const git = new GitAuthorization({ ...this.input, ctx, configuration, environment: this.input.environment ?? process.env })
    const grant = await Effect.runPromise(Effect.gen(() =>
      git.authorize({ identity, caller, expiresAt, use, publicKey, data })
    )).catch(refuse)
    const current = await this.member(ctx)
    const deadline = Math.min(expiresAt, current.expiresAt, grant.expiresAt)
    if (current.caller.account !== account || current.caller.role !== role || !live(deadline)) return refuse()
    return { account, role, target: grant.target, expiresAt: deadline }
  }
}
