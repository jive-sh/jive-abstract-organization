import { defineSchema, defineTable, internalMutationGeneric, makeFunctionReference, mutationGeneric, type DataModelFromSchemaDefinition, type GenericDatabaseReader, type GenericDatabaseWriter, type GenericActionCtx, type GenericDataModel, type GenericMutationCtx, type GenericQueryCtx } from "convex/server"
import { v } from "convex/values"
import { Result } from "effect"
import { pipelineIdentitiesOf, type PipelineJob } from "../ci-gate/claims"
import { sourceRepositoryOf } from "../dependencies/source-repository"
import { callerOfCall } from "./caller"
import type { InstalledConnector } from "./inventory"

const repository = { id: v.string(), name: v.string() }
const connectorAccount = { mount: v.string(), repositoryId: v.string(), connection: v.string() }
export const repositoryAccountTables = {
  automationRepositories: defineTable(repository).index("by_repository_id", ["id"]),
  repositoryConnectorAccounts: defineTable(connectorAccount)
    .index("by_repository_and_mount", ["repositoryId", "mount"])
    .index("by_mount_and_connection", ["mount", "connection"]),
}

const schema = defineSchema(repositoryAccountTables)
type AccountModel = DataModelFromSchemaDefinition<typeof schema>
const readDb = (ctx: Reader) => ctx.db as unknown as GenericDatabaseReader<AccountModel>
const writeDb = (ctx: Writer) => ctx.db as unknown as GenericDatabaseWriter<AccountModel>

export interface RepositoryAccount {
  readonly id: string
  readonly name: string
  readonly connectionId: string | null
}
type Repository = Pick<RepositoryAccount, "id" | "name">
type Reader = Pick<GenericQueryCtx<GenericDataModel>, "db" | "runQuery">
type Writer = Pick<GenericMutationCtx<GenericDataModel>, "db" | "runQuery" | "runMutation">
type Action = Pick<GenericActionCtx<GenericDataModel>, "runMutation">

function source(): Repository | undefined {
  const result = sourceRepositoryOf(process.env)
  return Result.isSuccess(result) ? { id: result.success.immutableId, name: result.success.id } : undefined
}

/** Only the source deploy, signed CI jobs and org owners participate in changing this registry. */
export function repositoryAccountFunctions(input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly module: string
  readonly additionalAccountMounts: readonly string[]
}) {
  const { organization } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const findRepository = (ctx: Reader, id: string) =>
    readDb(ctx).query("automationRepositories").withIndex("by_repository_id", (q) => q.eq("id", id)).unique()
  const pin = (ctx: Reader, mount: string, repositoryId: string) =>
    readDb(ctx).query("repositoryConnectorAccounts").withIndex("by_repository_and_mount", (q) => q.eq("repositoryId", repositoryId).eq("mount", mount)).unique()
  const remember = async (ctx: Writer, repo: Repository) => {
    const previous = await findRepository(ctx, repo.id)
    if (previous === null) await writeDb(ctx).insert("automationRepositories", repo)
    else if (previous.name !== repo.name) await writeDb(ctx).patch(previous._id, { name: repo.name })
  }
  const repositories = async (ctx: Reader): Promise<Repository[]> => {
    const known = (await readDb(ctx).query("automationRepositories").collect()).map(({ id, name }) => ({ id, name }))
    const own = source()
    if (own === undefined) return known
    return [own, ...known.filter(({ id }) => id !== own.id)]
  }
  const component = (mount: string) => input.installed.some((connector) => connector.mount === mount)
    ? (input.components[mount] as { connection?: { forOrganization: any; activateAdditionalAccounts?: any } } | undefined)?.connection
    : undefined
  const attached = async (ctx: Reader, mount: string): Promise<ReadonlyArray<{ readonly connection: string }>> => {
    const installed = component(mount)
    return installed === undefined ? [] : await ctx.runQuery(installed.forOrganization, { organization })
  }
  const seed = async (ctx: Writer, mount: string, repositoryId: string, connection?: string): Promise<string | null> => {
    const previous = await pin(ctx, mount, repositoryId)
    if (previous !== null) return previous.connection
    if (connection === undefined) return null
    await writeDb(ctx).insert("repositoryConnectorAccounts", { mount, repositoryId, connection })
    return connection
  }

  const ensureRef = makeFunctionReference<"mutation", Repository & { mount: string }, string | null>(`${input.module}:ensure`)
  const observeRef = makeFunctionReference<"mutation", Repository, null>(`${input.module}:observe`)
  const reconcileRef = makeFunctionReference<"mutation", { mount: string; activate: boolean }, null>(`${input.module}:reconcile`)

  return {
    /** Copies an explicit repository choice to the imported connection while its old mount remains installed. */
    async movePins(ctx: Writer, input: { readonly from: string; readonly to: string }) {
      const [oldMount, oldConnection] = input.from.split(":")
      const [mount, connection] = input.to.split(":")
      if (!oldMount || !oldConnection || !mount || !connection) throw new Error("A repository account move needs two mounted connection IDs.")
      const pins = await readDb(ctx).query("repositoryConnectorAccounts")
        .withIndex("by_mount_and_connection", (q) => q.eq("mount", oldMount).eq("connection", oldConnection)).collect()
      for (const { repositoryId } of pins) {
        const existing = await pin(ctx, mount, repositoryId)
        if (existing === null) {
          await writeDb(ctx).insert("repositoryConnectorAccounts", { mount, connection, repositoryId })
        } else if (existing.connection !== connection) {
          throw new Error(`Repository ${repositoryId} has a different account saved for ${mount}.`)
        }
      }
    },
    ensure: internalMutationGeneric({
      args: { ...repository, mount: v.string() },
      returns: v.union(v.string(), v.null()),
      handler: async (ctx, { mount, ...repo }) => {
        if (component(mount) === undefined) return null
        await remember(ctx, repo)
        const connections = await attached(ctx, mount)
        const selected = await seed(ctx, mount, repo.id, connections.length === 1 ? connections[0]!.connection : undefined)
        return connections.some(({ connection }) => connection === selected) ? selected : null
      },
    }),
    observe: internalMutationGeneric({
      args: repository,
      returns: v.null(),
      handler: async (ctx, repo) => {
        await remember(ctx, repo)
        for (const { mount } of input.installed) {
          const connections = await attached(ctx, mount)
          if (connections.length === 1) await seed(ctx, mount, repo.id, connections[0]!.connection)
        }
        return null
      },
    }),
    reconcile: internalMutationGeneric({
      args: { mount: v.string(), activate: v.boolean() },
      returns: v.null(),
      handler: async (ctx, { mount, activate }) => {
        const connections = await attached(ctx, mount)
        if (connections.length === 1) {
          const first = connections[0]!.connection
          for (const { id } of await repositories(ctx)) await seed(ctx, mount, id, first)
          const enable = activate && input.additionalAccountMounts.includes(mount) ? component(mount)?.activateAdditionalAccounts : undefined
          if (enable !== undefined) await ctx.runMutation(enable, { organization })
        }
        return null
      },
    }),
    reassign: mutationGeneric({
      args: { mount: v.string(), repositoryId: v.string(), connectionId: v.string() },
      returns: v.boolean(),
      handler: async (ctx, { mount, repositoryId, connectionId }) => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed" || who.caller.kind !== "person" || who.caller.role !== "owner") return false
        if (repositoryId !== source()?.id && await findRepository(ctx, repositoryId) === null) return false
        const connection = (await attached(ctx, mount)).find((candidate) => `${mount}:${candidate.connection}` === connectionId)?.connection
        if (connection === undefined) return false
        const previous = await pin(ctx, mount, repositoryId)
        if (previous === null) await writeDb(ctx).insert("repositoryConnectorAccounts", { repositoryId, mount, connection })
        else if (previous.connection !== connection) await writeDb(ctx).patch(previous._id, { connection })
        return true
      },
    }),
    async list(ctx: Reader, mount: string): Promise<RepositoryAccount[]> {
      return await Promise.all((await repositories(ctx)).map(async (repo) => {
        const current = await pin(ctx, mount, repo.id)
        return { ...repo, connectionId: current === null ? null : `${mount}:${current.connection}` }
      }))
    },
    resolve: (ctx: Action, mount: string, repo: Repository) => ctx.runMutation(ensureRef, { mount, ...repo }),
    observeJob: (ctx: Action, { repository: { id, owner, name } }: PipelineJob) => ctx.runMutation(observeRef, { id, name: `${owner}/${name}` }),
    reconcileSignIn: (ctx: Action, mount: string, activate: boolean) => ctx.runMutation(reconcileRef, { mount, activate }),
  }
}

type AccountFunctions = ReturnType<typeof repositoryAccountFunctions>
export type RepositoryAccounts = Pick<AccountFunctions, "list" | "resolve" | "observeJob" | "reconcileSignIn">
  & Partial<Pick<AccountFunctions, "movePins">>
