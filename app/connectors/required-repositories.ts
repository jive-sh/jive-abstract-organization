import { actionGeneric } from "convex/server"
import { v } from "convex/values"
import type { GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { DEFAULT_BRANCH_REF, pipelineIdentitiesOf } from "../ci-gate/claims"
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources"
import { callerOfCall } from "./caller"
import { ConnectorInventory, type InstalledConnector } from "./inventory"

const refused = (reason: string) => ({ status: "refused" as const, reason })

/** Lists repository choices through an organization's own connection for its owner. */
export const requiredRepositoryChoices = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
}) => {
  const { organization } = input
  const inventory = new ConnectorInventory(input)
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  return actionGeneric({
    args: { resource: v.string(), connection: v.string() },
    returns: v.union(
      v.object({ status: v.literal("listed"), repositories: v.array(v.object({ id: v.string(), name: v.string(), defaultBranch: v.string() })) }),
      v.object({ status: v.literal("refused"), reason: v.string() }),
    ),
    handler: async (ctx, args) => {
      const who = await callerOfCall(ctx, { organization, pipelineIdentities })
      if (who.status !== "allowed" || who.caller.kind !== "person" || who.caller.role !== "owner") {
        return refused("Only an owner of this organization may choose a repository.")
      }
      const resource = ORGANIZATION_REQUIRED_RESOURCES.find(({ name }) => name === args.resource)
      const address = inventory.addressOf(args.connection)
      if (resource?.provider !== "git-host" || resource.type !== "repository" || address === null) {
        return refused("That connection cannot provide the required repository.")
      }
      const component = input.components[address.connector.mount] as GitHostComponentApi | undefined
      if (component?.connection === undefined) return refused("That connector is unavailable.")
      const types = await ctx.runQuery(component.connection.types, {})
      if (!types.some(({ provider, type }) => provider === resource.provider && type === resource.type)) {
        return refused("That connection cannot provide the required repository.")
      }
      const connection = address.componentConnection
      const attached = await ctx.runQuery(component.connection.forOrganization, { organization })
      const account = attached.find((one) => one.connection === connection)?.account
      if (account === undefined) return refused("That connection is not one of this organization's.")

      const holder = `organization:required-repository:${crypto.randomUUID()}`
      const grant = { organization, connection, holder }
      await ctx.runMutation(component.connection.allow, {
        ...grant, grants: [{ resourceType: "repository", instance: "*", permission: "read" }],
      })
      try {
        const result = await ctx.runAction(component.repositories.list, {
          connection, caller: { organization, holder }, parent: { organization: account.name },
        })
        if (result.status === "refused") return result
        const repositories = result.resources
          .filter((repo) => repo.ownerImmutableId === account.id && `refs/heads/${repo.defaultBranch}` === DEFAULT_BRANCH_REF)
          .map(({ id, organization: owner, name, defaultBranch }) => ({ id, name: `${owner}/${name}`, defaultBranch }))
        return { status: "listed" as const, repositories }
      } finally {
        await ctx.runMutation(component.connection.allow, { ...grant, grants: [] })
      }
    },
  })
}
