import { actionGeneric, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { v } from "convex/values"
import type { GitHostComponentApi } from "jive-abstract-resource-provider-git-host"
import { DEFAULT_BRANCH_REF, pipelineIdentitiesOf } from "../ci-gate/claims"
import { ORGANIZATION_REQUIRED_RESOURCES } from "../required-resources"
import { callerOfCall } from "./caller"
import { ConnectorInventory, type InstalledConnector } from "./inventory"

type Context = GenericActionCtx<GenericDataModel>
type ChoiceInput = { readonly resource: string; readonly connection: string }

const choiceArgs = { resource: v.string(), connection: v.string() }
const refusal = v.object({ status: v.literal("refused"), reason: v.string() })
const repository = v.object({ id: v.string(), immutableId: v.string(), ownerImmutableId: v.string(), owner: v.string(), name: v.string() })

const refused = (reason: string) => ({ status: "refused" as const, reason })

/** Reads repository choices and verifies an individual choice through the same organization connection. */
export const requiredRepositoryFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
}) => {
  const { organization } = input
  const inventory = new ConnectorInventory(input)
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  async function connectionOf(ctx: Context, args: ChoiceInput) {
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

    return { component, account, connection }
  }

  type AuthorizedConnection = Exclude<Awaited<ReturnType<typeof connectionOf>>, { status: "refused" }>
  async function withRead<A>(ctx: Context, target: AuthorizedConnection, read: (caller: { organization: string; holder: string }) => Promise<A>): Promise<A> {
    const { component, connection } = target
    const holder = `organization:required-repository:${crypto.randomUUID()}`
    const grant = { organization, connection, holder }
    await ctx.runMutation(component.connection.allow, {
      ...grant, grants: [{ resourceType: "repository", instance: "*", permission: "read" }],
    })
    try {
      return await read({ organization, holder })
    } finally {
      await ctx.runMutation(component.connection.allow, { ...grant, grants: [] })
    }
  }

  return {
    repositoryChoices: actionGeneric({
      args: choiceArgs,
      returns: v.union(
        v.object({ status: v.literal("listed"), repositories: v.array(v.object({ id: v.string(), name: v.string(), defaultBranch: v.string() })) }),
        refusal,
      ),
      handler: async (ctx, args) => {
        const target = await connectionOf(ctx, args)
        if ("status" in target) return target
        const { component, account, connection } = target
        return await withRead(ctx, target, async (caller) => {
          const result = await ctx.runAction(component.repositories.list, {
            connection, caller, parent: { organization: account.name },
          })
          if (result.status === "refused") return result
          const repositories = result.resources
            .filter((repo) => repo.ownerImmutableId === account.id && `refs/heads/${repo.defaultBranch}` === DEFAULT_BRANCH_REF)
            .map(({ id, organization: owner, name, defaultBranch }) => ({ id, name: `${owner}/${name}`, defaultBranch }))
          return { status: "listed" as const, repositories }
        })
      },
    }),
    verifyRepositoryChoice: actionGeneric({
      args: { ...choiceArgs, instance: v.string() },
      returns: v.union(v.object({ status: v.literal("verified"), repository }), refusal),
      handler: async (ctx, args) => {
        const target = await connectionOf(ctx, args)
        if ("status" in target) return target
        const { component, account, connection } = target
        return await withRead(ctx, target, async (caller) => {
          const found = await ctx.runAction(component.repositories.get, { connection, caller, id: args.instance })
          if (found.status === "refused") return refused(found.reason)
          if (found.status === "missing") return refused("The connection cannot see that repository.")
          const repo = found.resource
          if (typeof repo.ownerImmutableId !== "string" || repo.ownerImmutableId === "") {
            return refused("The git host did not report the repository owner’s ID.")
          }
          const administers = "viewerCanAdminister" in repo && repo.viewerCanAdminister === true
          if (repo.ownerImmutableId !== account.id && !administers) return refused("The connection does not control that repository.")
          if (`refs/heads/${repo.defaultBranch}` !== DEFAULT_BRANCH_REF) {
            return refused(`That repository's default branch must be ${DEFAULT_BRANCH_REF.slice("refs/heads/".length)}.`)
          }
          const listed = await ctx.runAction(component.repositories.list, { connection, caller, parent: { organization: repo.organization } })
          if (listed.status !== "listed" || !listed.resources.some(({ immutableId }) => immutableId === repo.immutableId)) {
            return refused("The connection does not list that repository among its owner's repositories.")
          }
          return {
            status: "verified" as const,
            repository: { id: repo.id, immutableId: repo.immutableId, ownerImmutableId: repo.ownerImmutableId, owner: repo.organization, name: repo.name },
          }
        })
      },
    }),
  }
}

export const requiredRepositoryChoices = (input: Parameters<typeof requiredRepositoryFunctions>[0]) =>
  requiredRepositoryFunctions(input).repositoryChoices
