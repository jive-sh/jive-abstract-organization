import type { UserIdentity } from "convex/server"
import { Schema, type Effect } from "effect"
import type { ProvidedResource } from "../connectors/inventory"
import { connectorKind, type PublishedPackage } from "./kinds"
import type { SourceRepository } from "./source-repository"
import type { RepositoryWriter } from "./writers"

const name = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u))
const revision = Schema.NonEmptyString.check(Schema.isPattern(/^[^\s\p{Cc}\p{Cf}]+$/u))
const word = Schema.NonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/))
export const connectorResources = Schema.Array(Schema.Struct({ provider: word, resourceType: word })).check(
  Schema.isNonEmpty(), Schema.isUnique(),
  Schema.makeFilter((pairs) => new Set(pairs.map((pair) => pair.resourceType)).size === pairs.length),
)
export const mountName = Schema.NonEmptyString.check(Schema.isPattern(/^[A-Za-z_$][\w$]*$/))
export const packageName = Schema.NonEmptyString.check(
  Schema.isMaxLength(214), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  Schema.makeFilter((value) => value.startsWith(connectorKind.prefix) &&
    !value.slice(connectorKind.prefix.length).startsWith(connectorKind.prefix)),
)

const strict = { onExcessProperty: "error" } as const
export const queryOf = Schema.decodeUnknownOption(Schema.Struct({
  _tag: Schema.Literals(["Install", "Uninstall"]), name,
}), strict)
const Change = Schema.Union([
  Schema.TaggedStruct("Install", { name, revision, package: packageName, requested: connectorResources }),
  Schema.TaggedStruct("Uninstall", { name, revision, mount: mountName }),
])
export const changeOf = Schema.decodeUnknownOption(Change, strict)
export type ConnectorChange = typeof Change.Type

const Offers = Schema.Struct({
  revision,
  packages: Schema.Array(Schema.Struct({
    name: packageName, version: Schema.NonEmptyString, offers: connectorResources,
  })).check(Schema.makeFilter((packages) => new Set(packages.map((entry) => entry.name)).size === packages.length)),
})
export const offersOf = Schema.decodeUnknownOption(Offers, strict)

export type ConnectorQuery = Pick<ConnectorChange, "_tag" | "name">
export type ConnectorIndex = { readonly name: string; readonly revision: string } & (
  | { readonly _tag: "Install"; readonly available: ReadonlyArray<{
    readonly connector: string; readonly offers: ReadonlyArray<ProvidedResource>
  }> }
  | { readonly _tag: "Uninstall"; readonly mounts: ReadonlyArray<string> }
)
export type Refusal = "refused" | "unavailable"

export interface IConnectorManagement {
  index(query: ConnectorQuery): Effect.fn.Return<ConnectorIndex, Refusal>
  change(request: ConnectorChange): Effect.fn.Return<"accepted", Refusal>
}

interface Tenant {
  readonly organization: string
  readonly organizationId: string
}
interface Source extends Tenant {
  readonly repository: SourceRepository
  readonly holder: string
}
export interface ConnectorAccess extends Source {
  readonly account: string
  readonly role: "owner" | "member"
  readonly expiresAt: number
  readonly writer: RepositoryWriter & { readonly providerAccountId: string }
  readonly read: boolean
  readonly writeSource: boolean
  readonly head: string
  readonly revision: string
}

export interface RemovalTarget extends Tenant {
  readonly revision: string
  readonly head: string
  readonly mount: string
}

/**
 * Proposal. Only the tenant supplies these authorities. Missing evidence, including a partial
 * inventory or an unprotected gap between checking usage and deployment, must refuse the change.
 */
export interface ConnectorManagementAuthority {
  /** Verify the session, current role, deployment, unique saved writer and both existing pinned grants.
   * Read the live branch head. The revision covers the deployment, mount identities and account pins.
   * Never seed a pin, activate an account or grant access, even temporarily. */
  currentAccess(input: Source & { readonly identity: UserIdentity }): Promise<ConnectorAccess | null>
  /** Provider/type pairs in the signed release's offer order, including unselected types. */
  offers(input: Tenant): Promise<typeof Offers.Type | null>
  /** The installed release and complete usage at this head. Include pending sign-ins, repository pins,
   * moves, source references and component-private state. Only an existing exclusion through deployment
   * can establish that a new connection or binding cannot race removal. */
  removalEvidence?(input: RemovalTarget): Promise<(RemovalTarget & {
    readonly published: PublishedPackage
    readonly bindings: number
    readonly connections: number
    readonly storedData: number
    readonly grants: number
    readonly dependencies: number
    readonly protectedUntilDeployment: boolean
  }) | null>
}

export interface ConnectorCommit {
  readonly access: ConnectorAccess
  readonly change: ConnectorChange
  readonly published: PublishedPackage
  /** Run immediately before each external write, including lock preparation. */
  readonly recheck: Effect.Effect<boolean>
}
