import { internalMutationGeneric, type FunctionReference, type GenericDatabaseReader, type GenericDataModel, type GenericMutationCtx } from "convex/server"
import { v } from "convex/values"
import { activateComputeScheduler } from "@jive-sh/workflow-platform"
import { validComputeInstance } from "../../src/shared/compute-instance"
import type { ResourceDataModel } from "../workflows/resources"
import type { ConnectionApi } from "jive-abstract-connector"

interface Migration extends Pick<ConnectionApi<string>, "forOrganization" | "exportSealed"> {
  migrateFilesystems: FunctionReference<"mutation", "internal", { connection: string; organization: string }, { grants: number; resources: number }>
}

/** A failed deploy may still refresh old workers, but cannot start a machine with partially migrated permissions. */
export async function requireActiveCompute(db: GenericDatabaseReader<GenericDataModel>, organization: string, mount: string, workerScopedPool?: string) {
  const state = await db.query("computePreparation").unique()
  if (!state?.["active"] || state["organization"] !== organization || state["mount"] !== mount || state["workerScopedPool"] !== workerScopedPool) throw new Error("Compute deployment is not active")
}

/** Migrate metadata in one transaction. Sealed credentials never leave the mutation or reach deployment logs. */
export function prepareCompute(organization: string, mount: string, component: object, module: string, workerScopedPool?: string) {
  const { connection } = component as { connection: Migration }
  return internalMutationGeneric({
    args: {
      organization: v.string(), activate: v.optional(v.boolean()),
      provision: v.optional(v.array(v.object({ connection: v.string(), instance: v.string() }))),
    },
    returns: v.object({ grants: v.number(), resources: v.number() }),
    handler: async (ctx: GenericMutationCtx<ResourceDataModel>, args) => {
      if (args.organization !== organization) throw new Error("Compute deployment belongs to another organization")
      // Reject a mismatched provisioning request before deployment can make any paid call.
      for (const entry of args.provision ?? []) {
        if (!entry.connection.startsWith(mount + ":") || !validComputeInstance("filesystem", entry.instance) ||
            (workerScopedPool !== undefined && !entry.instance.startsWith(workerScopedPool + "/"))) {
          throw new Error("Filesystem provisioning is outside the compute installation")
        }
      }
      const state = await ctx.db.query("computePreparation").unique()
      if (state && (state.organization !== organization || state.mount !== mount)) throw new Error("Compute installation changed")
      const counts = { grants: 0, resources: 0 }
      if (args.activate) {
        if (!state || state.workerScopedPool !== workerScopedPool) throw new Error("Prepare compute before activation")
        await ctx.db.patch(state._id, { active: true })
        // Scheduling and enabling starts commit together, including on a repeated deployment.
        await activateComputeScheduler(ctx, { module })
        return counts
      }
      const attached = mount === "computeDigitalOcean" ? await ctx.runQuery(connection.forOrganization, { organization }) : []
      for (const { connection: id } of attached) {
        const stored = await ctx.runQuery(connection.exportSealed, { organization, connection: id })
        if (!stored || stored.system !== "digitalocean" ||
            (stored.organization !== organization && (!/^account:.+/.test(stored.organization) ||
              !stored.uses?.some((use) => use.organization === organization)))) throw new Error("Unexpected compute connection owner")
        const changed = await ctx.runMutation(connection.migrateFilesystems, { organization: stored.organization, connection: id })
        counts.grants += changed.grants
        counts.resources += changed.resources
      }
      // Preserve the binding ID as well as the connector's existing share ID.
      const owned = new Set(attached.map((one) => `${mount}:${one.connection}`))
      const legacy = ctx.db.query("resourceBindings").withIndex("by_provider_type", (q) =>
        q.eq("provider", "compute").eq("type", "volume"))
      for await (const row of legacy) {
        if (owned.has(row.connection)) {
          await ctx.db.patch(row._id, { type: "filesystem" })
        }
      }
      const prepared = { organization, mount, active: false, ...(workerScopedPool === undefined ? {} : { workerScopedPool }) }
      if (state) await ctx.db.replace(state._id, prepared)
      else await ctx.db.insert("computePreparation", prepared)
      return counts
    },
  })
}
