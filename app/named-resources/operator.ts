import { actionGeneric, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { v } from "convex/values"
import { Equal, Option, Schema } from "effect"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { definition } from "./directory"
import { resourceHandlers, type ResourceInstallation } from "./functions"
import { allowsOperation, idempotent, requiresCreationParent } from "./operation"

const Probe = Schema.TaggedStruct("Support", { operation: Schema.NonEmptyString })
const Index = Schema.Union([Probe, Schema.TaggedStruct("Index", {})])
// Proposal. The last observed binding is a precondition, never a connection selector.
// Repository reads have their own response and the CLI rechecks its independent observation.
const Binding = Schema.Struct({
  provider: Schema.NonEmptyString, name: Schema.NonEmptyString, type: Schema.NonEmptyString,
  instance: Schema.NonEmptyString, connection: Schema.NonEmptyString,
})
const Call = Schema.Union([
  Probe,
  Schema.TaggedStruct("GetRepository", { provider: Schema.Literal(gitHost.kind), name: Schema.NonEmptyString }),
  Schema.TaggedStruct("Operation", { binding: Binding, operation: Schema.NonEmptyString, input: Schema.JsonObject }),
  Schema.TaggedStruct("Provision", { binding: Binding, input: Schema.JsonObject }),
])
const indexRequest = Schema.decodeUnknownOption(Index, { onExcessProperty: "error" })
const callRequest = Schema.decodeUnknownOption(Call, { onExcessProperty: "error" })
const refused = { status: "refused" } as const
const unsupported = { status: "unsupported" } as const
const unavailable = { status: "unavailable" } as const

/** The operator surface is person-only. Keep the job gate and its internal calls separate. */
export function resourceOperatorFunctions(input: ResourceInstallation & {
  readonly configuration: NonNullable<ResourceInstallation["configuration"]>
}) {
  const handlers = resourceHandlers(input)
  const supports = (operation: string) => {
    if (operation === "Index") return true
    if (operation === "GetRepository") return Option.isSome(definition({
      providers: input.providers, binding: { provider: gitHost.kind, type: "repository" },
    }))
    if (operation === "Operation") return input.providers.length > 0
    if (operation !== "Provision") return false
    return input.registrations.some((binding) => {
      if (!allowsOperation({ binding, operation: "provision" })) return false
      const maybeType = definition({ providers: input.providers, binding })
      if (Option.isNone(maybeType)) return false
      const { operations, permissions } = maybeType.value
      return Object.hasOwn(operations, "provision") && !!operations.provision &&
        !requiresCreationParent(operations.provision) && idempotent(operations.provision) &&
        permissions.includes(operations.provision.requires)
    })
  }
  const probe = async ({ ctx, operation, index }: {
    ctx: GenericActionCtx<GenericDataModel>; operation: string; index: boolean
  }) => {
    const person = await handlers.caller(ctx)
    if (person?.kind !== "person") return refused
    const supported = index === (operation === "Index") && supports(operation)
    if (!Equal.equals(person, await handlers.caller(ctx))) return refused
    return supported ? { status: "supported" as const, version: 1 as const, operation } : unsupported
  }

  return {
    snapshot: handlers.snapshot,
    index: actionGeneric({
      args: { request: v.any() },
      handler: async (ctx, { request }) => {
        try {
          if (!handlers.installed()) return unsupported
          const decoded = indexRequest(request)
          if (Option.isNone(decoded)) return refused
          if (decoded.value._tag === "Support") return await probe({ ctx, operation: decoded.value.operation, index: true })
          const value = await handlers.index(ctx)
          return "bindings" in value ? { status: "ok" as const, value } : refused
        } catch {
          return unavailable
        }
      },
    }),
    call: actionGeneric({
      args: { request: v.any() },
      handler: async (ctx, { request }) => {
        try {
          if (!handlers.installed()) return unsupported
          const decoded = callRequest(request)
          if (Option.isNone(decoded)) return refused
          const command = decoded.value
          if (command._tag === "Support") return await probe({ ctx, operation: command.operation, index: false })
          if (command._tag === "GetRepository") {
            const { provider, name } = command
            const answer = await handlers.call({ ctx, expected: "repository", args: { provider, name, operation: "get", input: {} } })
            if (answer.status !== "found" || !("resource" in answer) || !answer.resource ||
                !("immutableId" in answer.resource)) return refused
            return { status: "ok" as const, value: answer.resource }
          }
          const { binding, input: args } = command
          if (command._tag === "Operation" && command.operation === "provision") return refused
          const operation = command._tag === "Provision" ? "provision" : command.operation
          const value = await handlers.call({
            ctx, expected: binding, args: { provider: binding.provider, name: binding.name, operation, input: args },
          })
          return value.status === "refused" ? refused : { status: "ok" as const, value }
        } catch {
          return unavailable
        }
      },
    }),
  }
}
