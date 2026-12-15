import { actionGeneric, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { ConvexError, v } from "convex/values"
import { Effect, Equal, Option } from "effect"
import type { InstalledConnector } from "../connectors/inventory"
import { OrganizationSshAccess, type OrganizationSshAuthority } from "../ssh/authority"
import { declaredRepositories } from "./declarations"
import { GitHostReads, type ReadableRepository, type RepositorySelection } from "./provider"

const repository = v.object({
  host: v.string(), id: v.string(), immutableId: v.string(), ownerImmutableId: v.string(),
})
const selection = { repository, connectionId: v.string() }
const scope = { organization: v.string(), organizationId: v.string(), accountId: v.string(), expiresAt: v.number() }
const access = { ...scope, ...selection }
type Context = GenericActionCtx<GenericDataModel>
type Details<A> = (provider: GitHostReads, row: ReadableRepository) => Effect.fn.Return<A, "unavailable">
const unavailable = Effect.fail("unavailable" as const)
function refuse(): never {
  throw new ConvexError({ tag: "GitSetupUnavailable" })
}

export interface GitSetupInput {
  readonly configuration: { readonly name: string; readonly repositories?: unknown }
  readonly installed: readonly InstalledConnector[]
  readonly components: Readonly<Record<string, object>>
  readonly authority: Pick<OrganizationSshAuthority, "currentMember">
  readonly environment?: Readonly<Record<string, string | undefined>>
}

/** Proposed member reads. Neither a declaration nor a repository read is authority to sign or transport Git data. */
export function gitSetupFunctions(input: GitSetupInput) {
  const { configuration, installed, components, authority } = input
  const read = <A>(
    ctx: Context,
    maybeSelection: Option.Option<RepositorySelection>,
    resolve: (provider: GitHostReads, rows: ReadableRepository[]) => Effect.fn.Return<A, "unavailable">,
  ) =>
    Effect.runPromise(Effect.gen(function* () {
      const environment = input.environment ?? process.env
      const organization = configuration.name
      const organizationId = environment["JIVE_ORGANIZATION_ID"]
      if (!organizationId || !/^[A-Za-z0-9_-]+$/.test(organizationId) || !organization || organization.trim() !== organization) {
        return yield* unavailable
      }
      const tenant = { organization, organizationId, installed, components, authority }
      const access = new OrganizationSshAccess(tenant)
      const member = () => Effect.tryPromise({ try: () => access.member(ctx), catch: () => "unavailable" as const })
      const before = yield* member()
      const maybeList = declaredRepositories({ configuration, environment })
      if (Option.isNone(maybeList)) return yield* unavailable
      const declarations = Option.isSome(maybeSelection)
        ? maybeList.value.filter((one) => Equal.equals(one, maybeSelection.value.repository))
        : maybeList.value
      if (Option.isSome(maybeSelection) && declarations.length !== 1) return yield* unavailable

      const provider = new GitHostReads({ ctx, organization, installed, components, caller: before.caller })
      const request = { declarations, maybeSelection }
      const rows = yield* provider.read(request)
      const value = yield* resolve(provider, rows)
      // A grant or provider account can change while a different repository is being read.
      // The connector checks the holder on get, never on its account listing.
      if (!Equal.equals(rows, yield* provider.read(request))) return yield* unavailable
      const after = yield* member()
      let expiresAt = Math.min(before.expiresAt, after.expiresAt)
      for (const row of rows) {
        for (const connection of row.connections) {
          if (connection.expiresAt !== null) expiresAt = Math.min(expiresAt, connection.expiresAt)
        }
      }
      if (!Equal.equals(before.caller, after.caller) || organizationId !== environment["JIVE_ORGANIZATION_ID"] ||
          configuration.name !== organization || !Equal.equals(maybeList, declaredRepositories({ configuration, environment })) ||
          expiresAt <= Date.now()) return yield* unavailable
      return { organization, organizationId, accountId: before.caller.account, expiresAt, ...value }
    })).catch(refuse)

  const selected = <A>(ctx: Context, args: RepositorySelection, details: Details<A>) =>
    read(ctx, Option.some(args), function* (provider, rows) {
      const row = rows[0]
      if (rows.length !== 1 || !row || row.connections.length !== 1) return yield* unavailable
      const value = yield* details(provider, row)
      return { repository: row.repository, connectionId: row.connections[0]!.connectionId, ...value }
    })

  return {
    repositories: actionGeneric({
      args: {},
      returns: v.object({
        ...scope, complete: v.literal(true),
        repositories: v.array(v.object({ ...repository.fields, connections: v.array(v.string()) })),
      }),
      handler: (ctx) => read(ctx, Option.none(), function* (_provider, rows) {
        return {
          complete: true as const,
          repositories: rows.map(({ repository, connections }) => ({
            ...repository, connections: connections.map(({ connectionId }) => connectionId),
          })),
        }
      }),
    }),
    access: actionGeneric({
      args: selection,
      returns: v.object(access),
      handler: (ctx, args) => selected(ctx, args, function* () { return {} }),
    }),
    identity: actionGeneric({
      args: selection,
      returns: v.object({ ...access, gitIdentity: v.object({ name: v.string(), email: v.string() }) }),
      handler: (ctx, args) => selected(ctx, args, (provider, row) => provider.identity(row)),
    }),
    tree: actionGeneric({
      args: { ...selection, commit: v.optional(v.string()) },
      returns: v.object({
        ...access, commit: v.string(),
        gitlinks: v.array(v.object({ host: v.string(), id: v.string(), commit: v.string() })),
      }),
      handler: (ctx, { commit, ...args }) => selected(ctx, args, (provider, row) => provider.tree(row, commit)),
    }),
  }
}
