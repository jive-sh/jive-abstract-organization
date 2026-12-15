import { Schema } from "effect"
import { validComputeInstance, validDigitalOceanShareId } from "../shared/compute-instance"

/** The surrounding package allows unrelated keys. Resource declarations must not discard a misspelled field. */
function exact<Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter((value) => Object.keys(value).every((key) => Object.hasOwn(fields, key))),
  )
}
const local = { workflow: Schema.NonEmptyString, resource: Schema.NonEmptyString }
const target = {
  provider: Schema.Literal("compute"),
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)),
  type: Schema.Literals(["worker", "filesystem"]),
}
const address = { connection: Schema.NonEmptyString, instance: Schema.NonEmptyString }
const binding = { ...local, immutableId: Schema.optionalKey(Schema.String.check(Schema.makeFilter(validDigitalOceanShareId))) }
export const ResourceBinding = exact({ ...binding, ...address })
export const ManifestBinding = Schema.Union([ResourceBinding, exact({ ...binding, ...target })])
export const NamedResource = exact({
  ...target,
  ...address,
  create: Schema.optionalKey(exact({
    sizeGib: Schema.Int.check(Schema.isGreaterThan(0)),
    region: Schema.NonEmptyString,
  })),
}).check(Schema.makeFilter((entry) =>
  /^[A-Za-z][A-Za-z0-9_]*:[^:\s\p{Cc}\p{Cf}]+$/u.test(entry.connection) &&
  (entry.type === "filesystem" || !entry.create) && validComputeInstance(entry.type, entry.instance),
))
export type NamedResource = typeof NamedResource.Type

interface Resources {
  readonly namedResources?: readonly NamedResource[]
  readonly resources?: readonly (typeof ManifestBinding.Type)[]
}

/** A name resolves to exactly one registration. A workflow's local name never publishes a CLI resource. */
function registration(entries: readonly NamedResource[], target: Pick<NamedResource, "provider" | "type" | "name">) {
  return entries.find((entry) => entry.provider === target.provider && entry.name === target.name && entry.type === target.type)
}

export function consistentResources({ namedResources = [], resources = [] }: Resources) {
  const names = new Set<string>()
  const instances = new Set<string>()
  for (const entry of namedResources) {
    const id = JSON.stringify([entry.connection, entry.type, entry.instance])
    if (names.has(entry.name) || instances.has(id)) return false
    names.add(entry.name)
    instances.add(id)
  }
  const bound = new Set<string>()
  for (const binding of resources) {
    const key = JSON.stringify([binding.workflow, binding.resource])
    if (bound.has(key)) return false
    if (Schema.is(ResourceBinding)(binding)) {
      if (binding.immutableId !== undefined && namedResources.some((entry) =>
        entry.create && entry.connection === binding.connection && entry.instance === binding.instance,
      )) return false
    } else {
      const entry = registration(namedResources, binding)
      if (!entry || (binding.immutableId !== undefined && (entry.type !== "filesystem" || entry.create))) return false
    }
    bound.add(key)
  }
  return true
}

export function resolveBindings({ namedResources = [], resources = [] }: Resources) {
  return resources.map((binding) => {
    const { workflow, resource, immutableId } = binding
    const local = { workflow, resource, ...(immutableId === undefined ? {} : { immutableId }) }
    if (Schema.is(ResourceBinding)(binding)) return { ...local, connection: binding.connection, instance: binding.instance }
    const entry = registration(namedResources, binding)
    if (!entry) throw new Error("Missing named compute resource")
    const { provider, type } = binding
    return { ...local, provider, type, connection: entry.connection, instance: entry.instance }
  })
}
