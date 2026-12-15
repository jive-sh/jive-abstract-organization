import { v, type GenericValidator, type PropertyValidators } from "convex/values"
import { Option, Schema } from "effect"
import { ensuredOf, missing, type OperationDefinition, type ResourceTypeDefinition } from "jive-abstract-connector"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import type { Entry } from "./directory"

const reserved = new Set([
  "caller", "connection", "connectionId", "id", "parts", "ctx", "immutableIds", "token", "sessionToken", "accessToken",
  "module", "function", "__proto__", "constructor", "prototype",
])
const Request = Schema.Struct({
  provider: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  operation: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9]{0,60}$/)),
  input: Schema.JsonObject.check(Schema.makeFilter((value) => Object.keys(value).every((key) => !reserved.has(key)))),
})
export const decodeRequest = Schema.decodeUnknownOption(Request, { onExcessProperty: "error" })

const object = Schema.is(Schema.JsonObject)
const fieldsMatch = (input: { fields: PropertyValidators; value: Schema.JsonObject }): boolean =>
  Object.keys(input.value).every((key) => Object.hasOwn(input.fields, key)) &&
  Object.entries(input.fields).every(([key, validator]) => Object.hasOwn(input.value, key)
    ? matches({ validator, value: input.value[key]! })
    : validator.isOptional === "optional")

// A provider's Convex validators are also enforced at the component boundary. Only their JSON subset
// can come from the CLI. Check it before passing a spec or proposed rename to the provider's id functions.
function matches({ validator, value }: { validator: GenericValidator; value: Schema.Json }): boolean {
  switch (validator.kind) {
    case "string": return typeof value === "string"
    case "boolean": return typeof value === "boolean"
    case "float64": return typeof value === "number" && Number.isFinite(value)
    case "null": return value === null
    case "literal": return validator.value === value
    case "union": return validator.members.some((member) => matches({ validator: member, value }))
    case "array": return Array.isArray(value) && value.every((one) => matches({ validator: validator.element, value: one }))
    case "object": return object(value) && fieldsMatch({ fields: validator.fields, value })
    case "record": return object(value) && Object.entries(value).every(([key, one]) =>
      matches({ validator: validator.key, value: key }) && matches({ validator: validator.value, value: one }))
    case "any": return true
    default: return false
  }
}

/** Proposal. Only a provider-declared operation on the bound id can promise idempotent provisioning. */
export interface IdempotentProvision extends OperationDefinition<string> {
  readonly idempotent: true
}

export const idempotent = (operation: OperationDefinition): operation is IdempotentProvision =>
  Object.hasOwn(operation, "idempotent") && Reflect.get(operation, "idempotent") === true

// A named binding supplies only the instance, even when the parent accepts the same id.
export const requiresCreationParent = (operation: OperationDefinition) =>
  "authorizeAt" in operation && operation.authorizeAt === "createdIn"

/** Dispatch uses the provider's own action. Its connector checks the holder's live grant and reach on every use. */
export function operationArguments({ entry, type, request }: {
  entry: Entry
  type: ResourceTypeDefinition
  request: typeof Request.Type
}): Option.Option<Schema.JsonObject> {
  const { operation, input } = request
  const { binding, permissions } = entry
  const id = binding.instance
  const parsed = type.id.parse(id)
  if (!parsed || parsed.id !== id || (binding.repository && operation !== "get")) return Option.none()
  const offered = (permission: string) => type.permissions.includes(permission) && permissions.includes(permission)
  // list requires a grant on every instance. It cannot be narrowed to this one by naming its parent.
  if (operation === "list" || Object.hasOwn(Object.prototype, operation)) return Option.none()
  if (operation === "get" || operation === "remove" || operation === "create" || operation === "update") {
    if (Object.hasOwn(type.operations, operation) || !offered(type.requires[operation])) return Option.none()
    if (operation === "create") {
      if (type.createdIn.id !== type.id || !fieldsMatch({ fields: { spec: type.spec }, value: input }) ||
          type.createdIn.read(input.spec)?.id !== id) return Option.none()
      return Option.some(input)
    }
    if (operation === "update") {
      if (!fieldsMatch({ fields: { changes: type.changes }, value: input })) return Option.none()
      const after = type.idAfter(parsed, input.changes)
      if (after !== "unchanged" && after?.id !== id) return Option.none()
    } else if (Object.keys(input).length !== 0) return Option.none()
  } else {
    if (!Object.hasOwn(type.operations, operation)) return Option.none()
    const custom = type.operations[operation]
    if (!custom || requiresCreationParent(custom) || !offered(custom.requires) ||
        !fieldsMatch({ fields: custom.args, value: input })) return Option.none()
    if (operation === "provision" && !idempotent(custom)) return Option.none()
    for (const additional of custom.idArguments ?? []) {
      if (!Object.hasOwn(input, additional.argument)) continue
      if (additional.resourceType !== binding.type || input[additional.argument] !== id ||
          !offered(additional.permission)) return Option.none()
    }
  }
  return Option.some({ ...input, id })
}

export const refused = () => ({ status: "refused" as const, reason: "The named resource operation is unavailable." })

function resultValidator(type: ResourceTypeDefinition, operation: string): GenericValidator {
  switch (operation) {
    case "get": return v.union(v.object({ status: v.literal("found"), resource: type.resource }), missing)
    case "remove": return v.union(v.object({ status: v.literal("removed") }), missing)
    case "create": return ensuredOf(type.resource)
    case "update": return v.union(ensuredOf(type.resource), missing)
    default: return type.operations[operation]!.returns
  }
}

/** A provider result can contain a signed URL, an interactive challenge or private diagnostics. Never relay it raw. */
export function operationResult(input: {
  binding: Entry["binding"]
  host?: string
  type: ResourceTypeDefinition
  operation: string
  result: unknown
}) {
  const { result, binding, operation, type } = input
  if (!object(result) || result.status === "refused" ||
      !matches({ validator: resultValidator(type, operation), value: result })) return refused()
  if (result.status === "missing" && operation !== "provision") return { status: "missing" as const }
  if (operation === "remove" && result.status === "removed") return { status: "removed" as const }
  if (result.status === "inProgress" && typeof result.retryAfterSeconds === "number" &&
      Number.isFinite(result.retryAfterSeconds) && result.retryAfterSeconds >= 0) {
    return { status: "inProgress" as const, retryAfterSeconds: result.retryAfterSeconds }
  }
  if (Object.hasOwn(type.operations, operation) && operation !== "provision") {
    if (object(result.resource) && result.resource.id !== binding.instance) return refused()
    return result.status === "listed" || result.status === "found" || result.status === "ready"
      ? { status: result.status } : refused()
  }
  const expected = operation === "get" ? "found" : "ready"
  const resource = result.resource
  if (result.status !== expected || !object(resource) || resource.id !== binding.instance ||
      !matches({ validator: type.resource, value: resource })) return refused()
  const id = binding.instance
  if (!binding.repository) return { status: expected, resource: { id } }
  const { organization, name, immutableId, ownerImmutableId } = resource
  if (typeof organization !== "string" || typeof name !== "string" ||
      (input.host !== undefined && (typeof resource.url !== "string" ||
        resource.url.toLowerCase() !== "https://" + input.host + "/" + id)) ||
      gitHost.resourceTypes.repository.id.ofParts({ organization, name })?.id !== id ||
      immutableId !== binding.repository.immutableId || ownerImmutableId !== binding.repository.ownerImmutableId) return refused()
  return { status: "found" as const, resource: { id, organization, name, immutableId, ownerImmutableId } }
}
