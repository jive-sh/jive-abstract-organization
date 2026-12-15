import {
  actionGeneric, defineSchema, defineTable, internalActionGeneric, internalMutationGeneric, internalQueryGeneric,
  makeFunctionReference, type DataModelFromSchemaDefinition, type GenericQueryCtx, type MutationBuilder, type QueryBuilder,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { Effect } from "effect"
import { OrganizationSshAccess, refuse, signRequest, type OrganizationSshInput } from "./authority"
import { OrganizationSshKey } from "./key"
import { validPublicKey } from "./wire"

const encrypted = v.object({ publicKey: v.string(), sealed: v.string(), keyVersion: v.number() })
const candidate = v.object({ organizationId: v.string(), ...encrypted.fields })
const published = v.object({ organizationId: v.string(), publicKey: v.string() })
export const organizationSshTables = {
  organizationSshKeys: defineTable(candidate.fields)
    .index("by_organization", ["organizationId"]),
}

const schema = defineSchema(organizationSshTables)
type Model = DataModelFromSchemaDefinition<typeof schema>
const internalQuery: QueryBuilder<Model, "internal"> = internalQueryGeneric
const internalMutation: MutationBuilder<Model, "internal"> = internalMutationGeneric

/** Only internal provisioning creates a key. Login and signing must never replace a missing key. */
export function organizationSshFunctions(input: Omit<OrganizationSshInput, "organizationId"> & {
  readonly organizationId?: string
  readonly module: string
  readonly readConnectionKey?: () => string | undefined
}) {
  const { organization } = input
  // A legacy deployment may load this module before provisioning. Refuse only the SSH operation.
  const configuredId = () => {
    const id = input.organizationId ?? process.env["JIVE_ORGANIZATION_ID"]
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || !organization || organization.trim() !== organization) return refuse()
    return id
  }
  const readConnectionKey = input.readConnectionKey ?? (() => process.env["CONNECTION_KEY"])
  const row = (ctx: Pick<GenericQueryCtx<Model>, "db">) => {
    const organizationId = configuredId()
    return ctx.db.query("organizationSshKeys").withIndex("by_organization", (q) => q.eq("organizationId", organizationId)).unique()
  }
  const publish = ({ organizationId, publicKey }: Infer<typeof published>) => {
    if (organizationId !== configuredId() || !validPublicKey(publicKey)) return refuse()
    return { organizationId, publicKey }
  }
  const lookup = makeFunctionReference<"query", {}, Infer<typeof published> | null>(`${input.module}:lookup`)
  const sealedKey = makeFunctionReference<"query", {}, Infer<typeof encrypted> | null>(`${input.module}:sealedKey`)
  const store = makeFunctionReference<"mutation", Infer<typeof candidate>, Infer<typeof published>>(`${input.module}:store`)

  return {
    lookup: internalQuery({
      args: {},
      returns: v.union(published, v.null()),
      handler: async (ctx) => {
        const key = await row(ctx)
        return key === null ? null : publish(key)
      },
    }),
    sealedKey: internalQuery({
      args: {},
      returns: v.union(encrypted, v.null()),
      handler: async (ctx) => {
        const key = await row(ctx)
        return key === null ? null : { publicKey: key.publicKey, sealed: key.sealed, keyVersion: key.keyVersion }
      },
    }),
    store: internalMutation({
      args: candidate.fields,
      returns: published,
      handler: async (ctx, key) => {
        if (key.organizationId !== configuredId()) return refuse()
        // Generation needs action randomness. Decide the winner inside the indexed read/insert transaction.
        const winner = await row(ctx)
        if (winner !== null) return publish(winner)
        const result = publish(key)
        await ctx.db.insert("organizationSshKeys", key)
        return result
      },
    }),
    ensure: internalActionGeneric({
      args: {},
      returns: published,
      handler: async (ctx) => {
        const organizationId = configuredId()
        const existing = await ctx.runQuery(lookup, {})
        if (existing !== null) return existing.organizationId === organizationId ? existing : refuse()
        const connectionKey = readConnectionKey()
        const keys = new OrganizationSshKey({ organizationId, connectionKey })
        const generated = await Effect.runPromise(Effect.gen(() => keys.generate())).catch(refuse)
        if (connectionKey !== readConnectionKey()) return refuse()
        return await ctx.runMutation(store, { organizationId, ...generated })
      },
    }),
    publicKey: actionGeneric({
      args: {},
      returns: v.union(v.object({ organization: v.string(), ...published.fields }), v.null()),
      handler: async (ctx) => {
        const organizationId = configuredId()
        const access = new OrganizationSshAccess({ ...input, organizationId })
        const before = await access.member(ctx).catch(refuse)
        const result = await ctx.runQuery(lookup, {}).catch(refuse)
        const after = await access.member(ctx).catch(refuse)
        if (configuredId() !== organizationId || before.caller.account !== after.caller.account || before.caller.role !== after.caller.role ||
            before.expiresAt <= Date.now() || (result !== null && result.organizationId !== organizationId)) return refuse()
        return result === null ? null : { organization, ...result }
      },
    }),
    sign: actionGeneric({
      args: signRequest.fields,
      returns: v.object({ signature: v.bytes() }),
      handler: async (ctx, request) => {
        const organizationId = configuredId()
        const access = new OrganizationSshAccess({ ...input, organizationId })
        const before = await access.authorize({ ctx, request }).catch(refuse)
        const key = await ctx.runQuery(sealedKey, {}).catch(refuse)
        if (!key || key.publicKey !== request.publicKey || before.expiresAt <= Date.now()) return refuse()
        const connectionKey = readConnectionKey()
        const keys = new OrganizationSshKey({ organizationId, connectionKey })
        const signature = await Effect.runPromise(Effect.gen(() => keys.sign({ key, data: request.data }))).catch(refuse)

        const current = await ctx.runQuery(sealedKey, {}).catch(refuse)
        const after = await access.authorize({ ctx, request }).catch(refuse)
        if (!current || configuredId() !== organizationId || current.publicKey !== key.publicKey || current.sealed !== key.sealed ||
            current.keyVersion !== key.keyVersion || readConnectionKey() !== connectionKey ||
            before.account !== after.account || before.role !== after.role || before.target !== after.target ||
            before.expiresAt <= Date.now() || after.expiresAt <= Date.now()) return refuse()
        return { signature }
      },
    }),
  }
}
