import { internalActionGeneric } from "convex/server"
import { v } from "convex/values"
import { Option, Result } from "effect"
import { sourceRepositoryOf } from "../../src/shared/source-repository"
import { validComputeInstance } from "../../src/shared/compute-instance"
import type { ConnectorInventory } from "../connectors/inventory"
import { compute, type ComputeComponentApi } from "jive-resource-provider-compute"

/** Deploy can use only the source repository's existing grants. Provisioning never replaces a grant or resizes a share. */
export function provisionResource(organization: string, inventory: ConnectorInventory, components: Readonly<Record<string, object>>) {
  return internalActionGeneric({
    args: { organization: v.string(), repository: v.string(), connection: v.string(), instance: v.string(), sizeGib: v.number(), region: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
      const source = sourceRepositoryOf(process.env)
      const maybeAddress = inventory.findAddress(args.connection)
      if (args.organization !== organization || Result.isFailure(source) || source.success.immutableId !== args.repository ||
          Option.isNone(maybeAddress) || !validComputeInstance("filesystem", args.instance) ||
          !Number.isSafeInteger(args.sizeGib) || args.sizeGib <= 0 || !args.region.trim()) throw new Error("Invalid organization filesystem binding")
      const maybeAccount = await inventory.findComputeConnection(ctx, args.connection, "filesystem")
      if (Option.isNone(maybeAccount)) throw new Error("Filesystem unavailable on this connection")
      const account = maybeAccount.value
      const { filesystems } = components[account.mount] as ComputeComponentApi
      const access = { connection: maybeAddress.value.componentConnection, caller: { organization, holder: `repository:${source.success.immutableId}` } }
      const type = compute.resourceTypes.filesystem
      if (!account.permissions.includes(type.requires.get)) throw new Error("The connector cannot look up this filesystem")
      const current = await ctx.runAction(filesystems.get, { ...access, id: args.instance })
      const create = () => {
        const { parts } = Option.getOrThrow(type.id.parseId(args.instance))
        const spec = { pool: parts["pool"]!, name: parts["name"]!, sizeGib: args.sizeGib, region: args.region }
        if (!account.permissions.includes(type.requires.create) || type.createdIn.id !== type.id ||
            !Option.exists(type.createdIn.readId(spec), ({ id }) => id === args.instance)) {
          throw new Error("The connector does not support creating this filesystem")
        }
        return ctx.runAction(filesystems.create, { ...access, spec })
      }
      const result = current.status === "missing" ? await create() : current
      if (!("resource" in result) || result.resource.id !== args.instance ||
          result.resource.region !== args.region || result.resource.sizeGib !== args.sizeGib) {
        throw new Error("The connector did not confirm the declared filesystem and its size and region")
      }
      if (result.resource.state !== "ready") throw new Error("The filesystem is still being created. Retry deployment once it is ready.")
      return null
    },
  })
}
