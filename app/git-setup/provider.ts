import type { FunctionReference, GenericActionCtx, GenericDataModel } from "convex/server"
import { Effect, Option, Schema } from "effect"
import { gitHost, type GitHostComponentApi, type GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host"
import type { Caller } from "../callers"
import { callerArgument } from "../connectors/caller"
import type { InstalledConnector } from "../connectors/inventory"
import type { DeclaredRepository } from "./declarations"

export interface RepositorySelection {
  readonly repository: DeclaredRepository
  readonly connectionId: string
}

interface RepositoryConnection {
  readonly mount: string
  readonly connection: string
  readonly connectionId: string
  readonly providerAccountId: string
  readonly expiresAt: number | null
}

export interface ReadableRepository {
  readonly repository: DeclaredRepository
  readonly connections: readonly RepositoryConnection[]
}

type ReadHooks = Pick<GitHostConnectionHooks, "commitIdentity" | "checkoutTree">
type ProtectedHost = GitHostComponentApi & {
  readonly connection: {
    [Name in keyof ReadHooks]: FunctionReference<"action", "internal", Parameters<ReadHooks[Name]>[0],
      Awaited<ReturnType<ReadHooks[Name]>>, string | undefined>
  }
}

const printable = Schema.NonEmptyString.check(Schema.makeFilter((value) =>
  value.trim() === value && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)))
const identity = Schema.decodeUnknownOption(Schema.Struct({
  status: Schema.Literal("found"),
  gitIdentity: Schema.Struct({ name: printable, email: printable.check(Schema.isPattern(/^[^@\s]+@[^@\s]+$/)) }),
}), { onExcessProperty: "error" })
const commitId = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/))
const tree = Schema.decodeUnknownOption(Schema.Struct({
  status: Schema.Literal("complete"), commit: commitId,
  gitlinks: Schema.Array(Schema.Struct({ id: Schema.String, commit: commitId })),
}), { onExcessProperty: "error" })
const denied = Schema.decodeUnknownOption(Schema.Struct({
  status: Schema.Literal("refused"), code: Schema.Literal("accessDenied"), reason: Schema.String,
}), { onExcessProperty: "error" })
const identifier = /^[A-Za-z0-9_-]+$/
const offeredTypes = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({
  provider: Schema.NonEmptyString, type: Schema.NonEmptyString, permissions: Schema.Array(Schema.NonEmptyString),
})))
const attachedAccounts = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({
  connection: Schema.String.check(Schema.isPattern(identifier)),
  account: Schema.Struct({ id: Schema.NonEmptyString.check(Schema.isTrimmed()) }),
  expiresAt: Schema.NullOr(Schema.Int),
  resources: Schema.Array(Schema.Struct({ provider: Schema.NonEmptyString, resourceType: Schema.NonEmptyString })),
})))
const format = gitHost.resourceTypes.repository.id
const unavailable = Effect.fail("unavailable" as const)
// Neither connector diagnostics nor unexpected transport errors belong in a member response.
const componentRead = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: () => "unavailable" as const })

/** An incomplete inventory or a connector diagnostic must never become a successful empty answer. */
export class GitHostReads {
  constructor(private readonly input: {
    readonly ctx: GenericActionCtx<GenericDataModel>
    readonly organization: string
    readonly caller: Extract<Caller, { kind: "person" }>
    readonly installed: readonly InstalledConnector[]
    readonly components: Readonly<Record<string, object>>
  }) {}

  private *connections(maybeSelection: Option.Option<RepositorySelection>): Effect.fn.Return<RepositoryConnection[], "unavailable"> {
    const { ctx, organization, installed, components } = this.input
    const mounts = new Set<string>()
    const connections: RepositoryConnection[] = []
    for (const { mount } of installed) {
      if (typeof mount !== "string" || !identifier.test(mount) || mounts.has(mount)) return yield* unavailable
      mounts.add(mount)
      if (Option.isSome(maybeSelection) && !maybeSelection.value.connectionId.startsWith(mount + ":")) continue
      const component = components[mount] as GitHostComponentApi | undefined
      if (!component?.connection) return yield* unavailable
      const types = offeredTypes(yield* componentRead(() => ctx.runQuery(component.connection.types, {})))
      if (Option.isNone(types)) return yield* unavailable
      const repositories = types.value.filter((type) => type.type === "repository")
      if (!repositories.some((type) => type.provider === gitHost.kind)) continue
      if (repositories.length !== 1 || !repositories[0]!.permissions.includes(gitHost.resourceTypes.repository.requires.get)) {
        return yield* unavailable
      }
      const accounts = attachedAccounts(yield* componentRead(() => ctx.runQuery(component.connection.forOrganization, { organization })))
      if (Option.isNone(accounts)) return yield* unavailable
      const attached = new Set<string>()
      for (const { connection, account, resources, expiresAt } of accounts.value) {
        if (attached.has(connection)) return yield* unavailable
        attached.add(connection)
        const connectionId = mount + ":" + connection
        if (Option.isSome(maybeSelection) && connectionId !== maybeSelection.value.connectionId) continue
        const enabled = resources.filter((one) => one.provider === gitHost.kind && one.resourceType === "repository")
        if (enabled.length === 0) continue
        if (enabled.length !== 1) return yield* unavailable
        if (expiresAt !== null && expiresAt <= Date.now()) continue
        connections.push({ mount, connection, connectionId, providerAccountId: account.id, expiresAt })
      }
    }
    return connections.sort((a, b) => a.connectionId.localeCompare(b.connectionId))
  }

  *read(request: {
    readonly declarations: readonly DeclaredRepository[]
    readonly maybeSelection: Option.Option<RepositorySelection>
  }): Effect.fn.Return<ReadableRepository[], "unavailable"> {
    const { ctx, organization, components } = this.input
    const { declarations, maybeSelection } = request
    const caller = callerArgument(this.input.caller, organization)
    const rows: ReadableRepository[] = []
    if (!declarations.length) return rows
    const connections = yield* this.connections(maybeSelection)
    for (const repository of declarations) {
      const readable: RepositoryConnection[] = []
      for (const binding of connections) {
        const component = components[binding.mount] as GitHostComponentApi
        const result = yield* componentRead(() => ctx.runAction(component.repositories.get, {
          connection: binding.connection, caller, id: repository.id,
        }))
        if (Option.isSome(denied(result))) continue
        if (result.status !== "found") return yield* unavailable
        const repo = result.resource
        // The provider owns the name grammar. The host comes from the resource's canonical
        // HTTPS address, never a connector label, mount name or caller-provided remote.
        if (repo.id !== repository.id || format.ofParts({ organization: repo.organization, name: repo.name })?.id !== repo.id ||
            repo.immutableId !== repository.immutableId || repo.ownerImmutableId !== repository.ownerImmutableId ||
            !/^[\x21-\x7e]+$/.test(repo.url) ||
            repo.url.toLowerCase() !== "https://" + repository.host + "/" + repository.id) return yield* unavailable
        readable.push(binding)
      }
      if (readable.length) rows.push({ repository, connections: readable })
    }
    return rows
  }

  private *target({ repository, connections }: ReadableRepository) {
    const { components, organization, caller } = this.input
    const binding = connections[0]
    if (connections.length !== 1 || !binding) return yield* unavailable
    const { connection, mount } = binding
    const host = components[mount] as ProtectedHost
    const args: Parameters<ReadHooks["commitIdentity"]>[0] = {
      connection, caller: callerArgument(caller, organization), id: repository.id,
      pin: { repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId },
    }
    return { host, args }
  }

  *identity(row: ReadableRepository): Effect.fn.Return<{ gitIdentity: { name: string; email: string } }, "unavailable"> {
    const { host, args } = yield* this.target(row)
    const answer = identity(yield* componentRead(() => this.input.ctx.runAction(host.connection.commitIdentity, args)))
    if (Option.isNone(answer)) return yield* unavailable
    return { gitIdentity: answer.value.gitIdentity }
  }

  *tree(row: ReadableRepository, commit?: string): Effect.fn.Return<{
    commit: string
    gitlinks: Array<{ host: string; id: string; commit: string }>
  }, "unavailable"> {
    if (commit !== undefined && !Schema.is(commitId)(commit)) return yield* unavailable
    const { host, args } = yield* this.target(row)
    const request: Parameters<ReadHooks["checkoutTree"]>[0] = commit === undefined ? args : { ...args, commit }
    const answer = tree(yield* componentRead(() => this.input.ctx.runAction(host.connection.checkoutTree, request)))
    if (Option.isNone(answer) || (commit !== undefined && answer.value.commit !== commit) ||
        answer.value.gitlinks.some(({ id }) => format.parse(id)?.id !== id)) return yield* unavailable
    return {
      commit: answer.value.commit,
      gitlinks: answer.value.gitlinks.map(({ id, commit }) => ({ host: row.repository.host, id, commit })),
    }
  }
}
