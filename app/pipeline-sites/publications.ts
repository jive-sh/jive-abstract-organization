import {
  defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, makeFunctionReference,
  type DataModelFromSchemaDefinition, type GenericQueryCtx, type MutationBuilder, type QueryBuilder,
} from "convex/server"
import { v, type GenericId, type Infer } from "convex/values"

const publicationAgeMs = 24 * 60 * 60_000
const fields = { ownerId: v.string(), repositoryId: v.string(), connection: v.string(), revision: v.string() }
const validator = v.object(fields)
type PublishedSite = Infer<typeof validator>

export const pipelinePublicationTables = {
  pipelinePublications: defineTable({ ...fields, expiresAt: v.number() })
    .index("by_site_and_revision", ["ownerId", "repositoryId", "connection", "revision"]),
}

const schema = defineSchema(pipelinePublicationTables)
type PublicationModel = DataModelFromSchemaDefinition<typeof schema>
const internalMutation: MutationBuilder<PublicationModel, "internal"> = internalMutationGeneric
const internalQuery: QueryBuilder<PublicationModel, "internal"> = internalQueryGeneric

const findPublication = (ctx: Pick<GenericQueryCtx<PublicationModel>, "db">, site: PublishedSite) =>
  ctx.db.query("pipelinePublications").withIndex("by_site_and_revision", (q) =>
    q.eq("ownerId", site.ownerId).eq("repositoryId", site.repositoryId).eq("connection", site.connection).eq("revision", site.revision)).unique()

export function pipelinePublications(module: string) {
  const record = makeFunctionReference<"mutation", PublishedSite, null>(`${module}:recordPublication`)
  const contains = makeFunctionReference<"query", PublishedSite, boolean>(`${module}:hasPublication`)
  const expire = makeFunctionReference<"mutation", { receipt: GenericId<"pipelinePublications"> }, null>(`${module}:expirePublication`)

  return {
    record,
    contains,
    functions: {
      recordPublication: internalMutation({
        args: fields,
        handler: async (ctx, site) => {
          const current = await findPublication(ctx, site)
          const expiresAt = Date.now() + publicationAgeMs
          if (current === null) {
            const receipt = await ctx.db.insert("pipelinePublications", { ...site, expiresAt })
            await ctx.scheduler.runAt(expiresAt, expire, { receipt })
          } else {
            await ctx.db.patch(current._id, { expiresAt })
          }
        },
      }),
      hasPublication: internalQuery({
        args: fields,
        handler: async (ctx, site) => {
          const current = await findPublication(ctx, site)
          return current !== null && current.expiresAt > Date.now()
        },
      }),
      expirePublication: internalMutation({
        args: { receipt: v.id("pipelinePublications") },
        handler: async (ctx, { receipt }) => {
          const current = await ctx.db.get(receipt)
          if (current === null) return
          if (current.expiresAt > Date.now()) await ctx.scheduler.runAt(current.expiresAt, expire, { receipt })
          else await ctx.db.delete(receipt)
        },
      }),
    },
  }
}
