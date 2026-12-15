import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { Effect, Option, Result, Schema } from "effect"
import { gitHost, type GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { callerOf } from "../callers"
import type { ProvidedResource } from "../connectors/inventory"
import { connectorManifestOf } from "./connector-manifest"
import {
  changeOf, mountName, offersOf, packageName, queryOf, type ConnectorAccess, type ConnectorChange,
  type ConnectorCommit, type ConnectorIndex, type ConnectorManagementAuthority, type ConnectorQuery,
  type IConnectorManagement, type Refusal,
} from "./connector-management-contract"
import { connectorKind, type PublishedPackage } from "./kinds"
import { isLockDispatch, sha256 } from "./lock-preparation"
import type { PackageCatalog } from "./package-catalog"
import type { SourceRepository } from "./source-repository"
import type { ReplacingConnector } from "./writers"

export interface ConnectorManagementOptions {
  readonly organizationId: string
  readonly authority: ConnectorManagementAuthority
}

interface Tenant {
  readonly organization: string
  readonly connectors: ReadonlyArray<ReplacingConnector>
  readonly dependencies: Readonly<Record<string, string>>
  readonly components: Readonly<Record<string, object>>
  readonly management?: ConnectorManagementOptions
}

interface Repository {
  readonly ctx: Pick<GenericActionCtx<GenericDataModel>, "auth" | "runQuery" | "runAction">
  readonly holder: string
  readonly catalog: PackageCatalog
  installBlocked(): boolean
  source(): Result.Result<SourceRepository, string>
  commit(input: ConnectorCommit): Promise<boolean>
}

interface Candidate {
  readonly published: PublishedPackage
  readonly offers: ReadonlyArray<ProvidedResource>
}

interface Snapshot {
  readonly access: ConnectorAccess
  readonly index: ConnectorIndex
  readonly candidates: ReadonlyArray<Candidate>
}

const validMount = Schema.is(mountName)
const validPackage = Schema.is(packageName)
const identifier = Schema.is(Schema.NonEmptyString.check(Schema.isTrimmed()))
const commitId = Schema.is(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)))
const refused = Effect.fail("refused" as const)
const unavailable = Effect.fail("unavailable" as const)
// Neither the provider's errors nor the archive URL are safe to send to a CLI.
const external = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({ try: operation, catch: () => "unavailable" as const })

function validSelection(input: { offers: Candidate["offers"]; requested: Candidate["offers"] }) {
  let next = 0
  for (const offer of input.offers) {
    const asked = input.requested[next]
    if (asked?.provider === offer.provider && asked.resourceType === offer.resourceType) next++
  }
  return next === input.requested.length && next > 0
}

/** Proposal for a tenant-owned service. No actions are registered by constructing it. */
export class ConnectorManagement implements IConnectorManagement {
  constructor(private readonly tenant: Tenant, private readonly repository: Repository) {}

  private *access(): Effect.fn.Return<ConnectorAccess, Refusal> {
    const { organization, management, connectors } = this.tenant
    const { ctx, holder } = this.repository
    if (!management || !identifier(management.organizationId)) return yield* unavailable
    const { organizationId, authority } = management
    const identity = yield* external(() => ctx.auth.getUserIdentity())
    const who = callerOf(identity, { organization, githubOwnerId: undefined, now: Date.now(), pipelineIdentities: [] })
    if (!identity || who.status !== "allowed" || who.caller.kind !== "person" || who.caller.role !== "owner") return yield* refused
    const source = this.repository.source()
    if (Result.isFailure(source)) return yield* unavailable
    const repository = source.success
    const access = yield* external(() => authority.currentAccess({ identity, organization, organizationId, repository, holder }))
    if (!access || access.organization !== organization || access.organizationId !== organizationId ||
        access.account !== who.caller.account || access.role !== "owner" || access.holder !== holder ||
        access.read !== true || access.writeSource !== true || !identifier(access.revision) || !access.writer ||
        access.repository?.id !== repository.id || access.repository.immutableId !== repository.immutableId ||
        access.repository.ownerImmutableId !== repository.ownerImmutableId || access.repository.branch !== repository.branch ||
        !commitId(access.head) || !Number.isSafeInteger(access.expiresAt) || access.expiresAt <= Date.now()) return yield* refused

    const { mount, connection, providerAccountId } = access.writer
    if (!identifier(connection) || !identifier(providerAccountId) || !validMount(mount) ||
        connectors.filter((one) => one.mount === mount).length !== 1) return yield* refused
    return { ...access, repository: { ...repository }, writer: { mount, connection, providerAccountId } }
  }

  // Catalog and component reads can outlive a session, a role or a repository pin.
  private *stillCurrent(access: ConnectorAccess): Effect.fn.Return<ConnectorAccess, Refusal> {
    const current = yield* this.access()
    if (current.account !== access.account || current.revision !== access.revision || current.head !== access.head ||
        current.writer.mount !== access.writer.mount || current.writer.connection !== access.writer.connection ||
        current.writer.providerAccountId !== access.writer.providerAccountId || current.repository.id !== access.repository.id ||
        current.repository.immutableId !== access.repository.immutableId || current.repository.ownerImmutableId !== access.repository.ownerImmutableId ||
        current.repository.branch !== access.repository.branch) return yield* refused
    return current
  }

  private *probe(access: ConnectorAccess): Effect.fn.Return<void, Refusal> {
    const { ctx } = this.repository
    const { holder, organization, repository, writer: { mount, connection, providerAccountId } } = access
    const host = this.tenant.components[mount] as GitHostComponentApi | undefined
    if (!host?.connection || !host.repositories?.sourceWriteAccess) return yield* unavailable
    const types = yield* external(() => ctx.runQuery(host.connection.types, {}))
    if (!Array.isArray(types) || !types.some((one) => one?.provider === gitHost.kind && one.type === "repository")) return yield* refused
    const attached = yield* external(() => ctx.runQuery(host.connection.forOrganization, { organization }))
    if (!Array.isArray(attached)) return yield* unavailable
    const matches = attached.filter((one) => one?.connection === connection)
    const [selected] = matches
    if (matches.length !== 1 || selected?.account?.id !== providerAccountId || !Array.isArray(selected.resources) ||
        !selected.resources.some((one) => one?.provider === gitHost.kind && one.resourceType === "repository")) return yield* refused

    // This operation requires the holder's existing pinned read grant. It cannot prove write-source by itself.
    const probe = yield* external(() => ctx.runAction(host.repositories.sourceWriteAccess, {
      connection, caller: { holder, organization }, id: repository.id,
      repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
    }))
    if (!probe || typeof probe !== "object" || "status" in probe || probe.writable !== true || access.expiresAt <= Date.now()) return yield* refused
  }

  private *snapshot(query: ConnectorQuery): Effect.fn.Return<Snapshot, Refusal> {
    const { organization, management, connectors, dependencies } = this.tenant
    if (query.name !== organization) return yield* refused
    if (!management) return yield* unavailable
    const access = yield* this.access()
    yield* this.probe(access)
    const mounts = connectors.map(({ mount }) => mount)
    if (!mounts.every((mount) => validMount(mount) && !Object.hasOwn(Object.prototype, mount)) ||
        new Set(mounts).size !== mounts.length) return yield* refused
    const { organizationId, authority } = management
    const { account, head, writer, repository } = access
    const scope = { organization, operation: query._tag, organizationId, account, head, writer, repository, deployment: access.revision, mounts }
    if (query._tag === "Uninstall") {
      const revision = yield* external(() => sha256(JSON.stringify(scope)))
      return { access, index: { ...query, _tag: "Uninstall", revision, mounts }, candidates: [] }
    }

    if (this.repository.installBlocked()) return yield* refused
    const offered = offersOf(yield* external(() => authority.offers({ organization, organizationId })))
    if (Option.isNone(offered)) return yield* unavailable
    const candidates: Candidate[] = []
    const { catalog } = this.repository
    for (const { name, version, offers } of offered.value.packages) {
      if (Object.hasOwn(dependencies, name)) continue
      if (!isLockDispatch({ package: name, version, expectedHead: head })) return yield* refused
      const listed = yield* external(() => catalog.listed({ name, kind: connectorKind }))
      if (Result.isFailure(listed)) return yield* unavailable
      if (listed.success !== true) return yield* refused
      const latest = yield* external(() => catalog.latest(name))
      if (Result.isFailure(latest)) return yield* unavailable
      const published = latest.success
      if (published.name !== name || published.version !== version) return yield* refused
      const manifest = connectorManifestOf(published)
      if (Result.isFailure(manifest) || Object.hasOwn(Object.prototype, manifest.success.component) ||
          offers.some(({ provider }) => !Object.hasOwn(published.dependencies, "jive-abstract-resource-provider-" + provider))) return yield* refused
      if (!mounts.includes(manifest.success.component)) candidates.push({ published, offers })
    }
    const available = candidates.map(({ published, offers }) => ({ connector: published.name.slice(connectorKind.prefix.length), offers }))
    const revision = yield* external(() => sha256(JSON.stringify({ ...scope, offered: offered.value, candidates })))
    if (access.expiresAt <= Date.now()) return yield* refused
    return { access, index: { ...query, _tag: "Install", revision, available }, candidates }
  }

  *index(query: unknown): Effect.fn.Return<ConnectorIndex, Refusal> {
    const parsed = queryOf(query)
    if (Option.isNone(parsed)) return yield* refused
    const { access, index } = yield* this.snapshot(parsed.value)
    yield* this.stillCurrent(access)
    return index
  }

  private *unused(input: { access: ConnectorAccess; mount: string }): Effect.fn.Return<PublishedPackage, Refusal> {
    const { access, mount } = input
    const { organization, management, components, connectors, dependencies } = this.tenant
    if (!management?.authority.removalEvidence || access.writer.mount === mount) return yield* refused
    if (connectors.some((one) => (one.mount === mount && one.movesFrom?.length) ||
        one.movesFrom?.some((from) => from.mount === mount))) return yield* refused
    const { organizationId, revision, head } = access
    const proof = yield* external(() => management.authority.removalEvidence!({ organization, organizationId, mount, revision, head }))
    if (!proof?.published?.dependencies || proof.organization !== organization || proof.organizationId !== organizationId || proof.mount !== mount ||
        proof.revision !== revision || proof.head !== head || proof.protectedUntilDeployment !== true ||
        proof.bindings !== 0 || proof.connections !== 0 || proof.storedData !== 0 || proof.grants !== 0 ||
        proof.dependencies !== 0) return yield* refused

    const { published } = proof
    const manifest = connectorManifestOf(published)
    if (Result.isFailure(manifest) || manifest.success.component !== mount || !validPackage(published.name) ||
        !isLockDispatch({ package: published.name, version: published.version, expectedHead: head }) ||
        dependencies[published.name] !== published.version) return yield* refused
    const component = components[mount] as Pick<GitHostComponentApi, "connection"> | undefined
    if (!component?.connection) return yield* unavailable
    const connections = yield* external(() => this.repository.ctx.runQuery(component.connection.forOrganization, { organization }))
    if (!Array.isArray(connections) || connections.length !== 0 || access.expiresAt <= Date.now()) return yield* refused
    return published
  }

  private *authorize(change: ConnectorChange): Effect.fn.Return<{ access: ConnectorAccess; published: PublishedPackage }, Refusal> {
    const { access, candidates, index } = yield* this.snapshot({ _tag: change._tag, name: change.name })
    if (change.revision !== index.revision) return yield* refused
    let published: PublishedPackage
    if (change._tag === "Uninstall") {
      if (index._tag !== "Uninstall" || !index.mounts.includes(change.mount)) return yield* refused
      published = yield* this.unused({ access, mount: change.mount })
    } else {
      const selected = candidates.find(({ published }) => published.name === change.package)
      if (!selected || !validSelection({ offers: selected.offers, requested: change.requested })) return yield* refused
      published = selected.published
    }
    return { access: yield* this.stillCurrent(access), published }
  }

  *change(request: unknown): Effect.fn.Return<"accepted", Refusal> {
    const parsed = changeOf(request)
    if (Option.isNone(parsed)) return yield* refused
    const change = parsed.value
    const initial = yield* this.authorize(change)
    const release = JSON.stringify(initial.published)
    const recheck = Effect.map(Effect.result(Effect.gen(() => this.authorize(change))), (result) =>
      Result.isSuccess(result) && JSON.stringify(result.success.published) === release)
    const committed = yield* external(() => this.repository.commit({ ...initial, change, recheck }))
    if (committed !== true) return yield* refused
    return "accepted"
  }
}
