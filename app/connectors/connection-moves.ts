import { defineTable, internalMutationGeneric, internalQueryGeneric } from "convex/server"
import { v, type Infer } from "convex/values"
import type { InstalledConnector } from "./inventory"
import type { RepositoryAccounts } from "./repository-accounts"

const providedResource = v.object({ provider: v.string(), resourceType: v.string() })

/**
 * How a connection of a connector the organization is replacing ended up: `moved` to the replacing connector with every
 * resource type its old connector offered; `needsSignIn` when it moved but the new connection lacks some of those
 * (`lacks`), which a new sign-in on the connector's page adds; `refused` when the replacing connector refused it
 * (`reason`), so it stays where it was and the next deploy tries again.
 */
export const connectionMoveValidator = v.object({
  from: v.string(),
  to: v.union(v.string(), v.null()),
  status: v.union(v.literal("moved"), v.literal("needsSignIn"), v.literal("refused")),
  lacks: v.array(providedResource),
  reason: v.optional(v.string()),
})
export type ConnectionMove = Infer<typeof connectionMoveValidator>

/**
 * The organization's record of its moved connections, which its `schema.ts` spreads in beside `resourceTables`. A
 * connection is named `<mount>:<the component's connection id>` on both sides, as bindings name it.
 */
export const connectionMoveTables = {
  connectionMoves: defineTable({ ...connectionMoveValidator.fields, at: v.number() }).index("by_from", ["from"]),
}

/** One connector being replaced by another: what the deploy reads off the old one and imports into the new one. */
export const connectionMoveStepValidator = v.object({
  from: v.object({ mount: v.string(), system: v.string(), offered: v.array(providedResource) }),
  to: v.object({ mount: v.string(), system: v.string() }),
  covers: v.array(providedResource),
  /** The old component's connection ids already moved, which the deploy leaves alone. A refused one is tried again. */
  done: v.array(v.object({ from: v.string(), to: v.string() })),
})
export type ConnectionMoveStep = Infer<typeof connectionMoveStepValidator>

/** What the functions here call on a connector component: its public `connection.types`. */
interface TypesModule {
  readonly connection: { readonly types: any }
}

/**
 * Checks that every connector a connector replaces is installed, and is neither itself nor replaced twice, so a plan
 * never names a mount `installConnectors` didn't mount.
 */
export const checkConnectionMoveSources = (installed: ReadonlyArray<InstalledConnector>): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const replaced = new Set<string>()
  for (const connector of installed) {
    for (const source of connector.movesFrom ?? []) {
      if (source.mount === connector.mount) problems.push(`${connector.mount} replaces itself`)
      else if (!installed.some(({ mount }) => mount === source.mount)) problems.push(`${connector.mount} replaces ${source.mount}, which installed.ts doesn't install`)
      if (replaced.has(source.mount)) problems.push(`${source.mount} is replaced by more than one connector`)
      replaced.add(source.mount)
    }
  }
  return problems
}

/**
 * The functions that move the connections of connectors the organization is replacing (`movesFrom` in `installed.ts`).
 * The organization's deploy runs the move with the deployment's key, because the sealed credential and the grants are a
 * component's internal data, which no app function can read: `connectionMovePlan` says what to move, the deploy imports
 * each connection with the replacing connector's `connection:importSealed`, copies its grants, and records each result
 * with `recordConnectionMove`. Bindings follow with `workflows:moveBindings`.
 */
export const connectionMoveFunctions = (input: {
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly repositoryAccounts?: RepositoryAccounts
}) => {
  const typesOf = (mount: string) => (input.components[mount] as TypesModule).connection.types

  return {
    /** What the deploy moves now: each replaced connector with what it offered, the replacing one, and what's already moved. */
    connectionMovePlan: internalQueryGeneric({
      args: {},
      returns: v.array(connectionMoveStepValidator),
      handler: async (ctx) => {
        const steps: Array<ConnectionMoveStep> = []
        const recorded = await ctx.db.query("connectionMoves").collect()
        for (const connector of input.installed) {
          for (const source of connector.movesFrom ?? []) {
            const old = input.installed.find(({ mount }) => mount === source.mount)
            if (old === undefined) throw new Error(`${connector.mount} replaces ${source.mount}, which installed.ts doesn't install`)
            const offered: ReadonlyArray<{ readonly provider: string; readonly type: string }> = await ctx.runQuery(typesOf(source.mount), {})
            const prefix = `${source.mount}:`
            steps.push({
              from: { mount: source.mount, system: old.identity.system, offered: offered.map(({ provider, type }) => ({ provider, resourceType: type })) },
              to: { mount: connector.mount, system: connector.identity.system },
              covers: source.covers.map(({ provider, resourceType }) => ({ provider, resourceType })),
              done: recorded.flatMap((one) => one.to !== null && one.from.startsWith(prefix) && one.status !== "refused"
                ? [{ from: one.from, to: one.to }]
                : []),
            })
          }
        }
        return steps
      },
    }),
    /** Records all source connections represented by one import before the deploy rewrites any workflow bindings. */
    recordConnectionMove: internalMutationGeneric({
      args: { moves: v.array(connectionMoveValidator) },
      returns: v.null(),
      handler: async (ctx, { moves }) => {
        for (const move of moves) {
          const existing = await ctx.db.query("connectionMoves").withIndex("by_from", (q) => q.eq("from", move.from)).unique()
          if (move.to !== null && existing?.to !== move.to) {
            await input.repositoryAccounts?.movePins?.(ctx, { from: move.from, to: move.to })
          }
          const row = { ...move, at: Date.now() }
          if (existing === null) await ctx.db.insert("connectionMoves", row)
          else await ctx.db.replace(existing._id, row)
        }
        return null
      },
    }),
    /** Every recorded move, for the deploy's report and the connectors page. Internal: it names connections, never a credential. */
    connectionMoves: internalQueryGeneric({
      args: {},
      returns: v.array(connectionMoveValidator),
      handler: async (ctx) => (await ctx.db.query("connectionMoves").collect()).map(({ from, to, status, lacks, reason }) => ({
        from, to, status, lacks, ...(reason === undefined ? {} : { reason }),
      })),
    }),
  }
}
