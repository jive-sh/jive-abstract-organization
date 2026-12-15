import { internalActionGeneric, type GenericActionCtx, type GenericDataModel, type UserIdentity } from "convex/server"
import { v } from "convex/values"
import { Equal, Option } from "effect"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import { callerArgument, callerOfCall } from "../connectors/caller"
import { ConnectorInventory } from "../connectors/inventory"
import { resourceFunctionOf } from "../connectors/resource-function"
import { definition, memberIndex, resourceSnapshot, snapshotReference, type Entry, type ResourceDirectory, type Selection } from "./directory"
import { decodeRequest, operationArguments, operationResult, refused } from "./operation"

/** Proposal. Only the session issuer can confirm continued membership after it signed an organization token. */
export interface NamedResourceAuthority {
  currentMember(input: {
    readonly identity: UserIdentity
    readonly organization: string
    readonly organizationId: string
  }): Promise<{
    readonly organization: string
    readonly organizationId: string
    readonly account: string
    readonly role: "owner" | "member"
    readonly expiresAt: number
  } | null>
}

type Context = GenericActionCtx<GenericDataModel>

export interface ResourceInstallation extends ResourceDirectory {
  readonly module: string
  readonly organizationId?: string
  readonly authority?: NamedResourceAuthority
}

interface Call {
  readonly ctx: Context
  readonly args: { provider: string; name: string; operation: string; input?: unknown }
  /** A client observation can invalidate a dispatch. Only the live snapshot supplies its destination. */
  readonly expected?: "repository" | Entry["binding"]
}

export function resourceHandlers(input: ResourceInstallation) {
  const { organization } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const inventory = new ConnectorInventory(input)
  const snapshot = snapshotReference(input.module)
  const organizationIdOf = () => input.organizationId ?? process.env["JIVE_ORGANIZATION_ID"]
  const installed = () => !!input.authority && input.configuration?.name === organization &&
    /^[A-Za-z0-9_-]+$/.test(organizationIdOf() ?? "")

  const caller = async (ctx: Context) => {
    const identity = await ctx.auth.getUserIdentity()
    const organizationId = organizationIdOf()
    if (!identity || !organization.trim() || organization !== organization.trim() ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(organization) || typeof organizationId !== "string" ||
        !/^[A-Za-z0-9_-]+$/.test(organizationId) ||
        (identity.organizationId !== undefined && identity.organizationId !== organizationId)) return null
    const who = await callerOfCall({ auth: { getUserIdentity: async () => identity } }, { organization, pipelineIdentities })
    if (who.status !== "allowed") return null
    if (who.caller.kind === "person") {
      const current = await input.authority?.currentMember({ identity, organization, organizationId })
      if (!current || current.account !== who.caller.account || current.role !== who.caller.role ||
          current.organization !== organization || current.organizationId !== organizationId || organizationIdOf() !== organizationId ||
          !Number.isSafeInteger(current.expiresAt) || current.expiresAt <= Date.now()) return null
    }
    return { ...who.caller, organizationId }
  }

  const index = async (ctx: Context) => {
    try {
      const person = await caller(ctx)
      if (person?.kind !== "person") return refused()
      const entries = await ctx.runQuery(snapshot, {})
      if (!entries || !Equal.equals(person, await caller(ctx))) return refused()
      return memberIndex({ organization, entries })
    } catch {
      return refused()
    }
  }

  const call = async ({ ctx, args, expected }: Call) => {
    try {
      const maybeRequest = decodeRequest({ ...args, input: args.input === undefined ? {} : args.input })
      if (Option.isNone(maybeRequest)) return refused()
      const request = maybeRequest.value
      const who = await caller(ctx)
      if (!who || (expected && who.kind !== "person")) return refused()
      const selection: Selection = { target: { provider: request.provider, name: request.name } }
      if (who.kind === "job") {
        const { id, owner, name } = who.job.repository
        selection.job = { id, name: `${owner}/${name}` }
      }
      const entries = await ctx.runQuery(snapshot, selection)
      const entry = entries?.[0]
      if (!entry || entries?.length !== 1 || entry.binding.name !== request.name ||
          entry.binding.provider !== request.provider) return refused()
      if (expected === "repository" && !entry.binding.repository) return refused()
      if (expected && expected !== "repository" && !Equal.equals(entry.binding, expected)) return refused()
      const maybeType = definition({ providers: input.providers, binding: entry.binding })
      if (Option.isNone(maybeType)) return refused()
      const type = maybeType.value
      const maybeArgs = operationArguments({ entry, type, request })
      if (Option.isNone(maybeArgs)) return refused()
      const target = await resourceFunctionOf({
        addressOf: async () => inventory.addressOf(entry.binding.connection),
        components: input.components, module: type.module, function: request.operation, args: maybeArgs.value,
      })
      if (target.status !== "callable" || target.address.connector.mount !== entry.mount) return refused()
      // A future npm operation must not become a second way to configure repository-bound publishers.
      if (request.operation === "provision" && target.address.connector.identity.system === "npm" &&
          type.module === "packages") return refused()
      // A member check may itself cross a service boundary. Do not dispatch on a binding or
      // automation pin that changed while that check was in flight.
      if (!Equal.equals(who, await caller(ctx)) || !Equal.equals(entries, await ctx.runQuery(snapshot, selection))) return refused()

      const result: unknown = await ctx.runAction(target.reference, {
        ...target.args, connection: target.address.componentConnection, caller: callerArgument(who, organization),
      })
      const answer = operationResult({ binding: entry.binding, host: entry.host, type, operation: request.operation, result })
      if (answer.status === "refused") return answer
      if (!Equal.equals(entries, await ctx.runQuery(snapshot, selection)) || !Equal.equals(who, await caller(ctx))) return refused()
      return answer
    } catch {
      // Convex diagnostics can quote the rejected input or the connector's private reply.
      return refused()
    }
  }

  return { snapshot: resourceSnapshot(input), installed, caller, index, call }
}

/** Internal callers retain the existing job gate and repository account pin. */
export function namedResourceFunctions(input: ResourceInstallation) {
  const handlers = resourceHandlers(input)
  return {
    snapshot: handlers.snapshot,
    index: internalActionGeneric({ args: {}, handler: handlers.index }),
    call: internalActionGeneric({
      args: { provider: v.string(), name: v.string(), operation: v.string(), input: v.optional(v.any()) },
      handler: (ctx, args) => handlers.call({ ctx, args }),
    }),
  }
}
