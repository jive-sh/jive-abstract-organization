import { Schema } from "effect"
import { validComputeInstance, validDigitalOceanShareId } from "../shared/compute-instance"

/** The surrounding package allows unrelated keys. Resource declarations must not discard a misspelled field. */
function exact<Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter((value) => Object.keys(value).every((key) => Object.hasOwn(fields, key))),
  )
}

const PROVIDER_KIND_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const RESOURCE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const RESOURCE_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const CONNECTOR_REF_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const ARGUMENT_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u

const UNSAFE_PROPERTY_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])
const JS_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
  "implements", "import", "in", "instanceof", "interface", "let", "new", "null", "package", "private",
  "protected", "public", "return", "static", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield",
])
const RESERVED_SETUP_RESOURCE_ARGS: ReadonlySet<string> = new Set([
  "id", "parts", "connection", "caller", "token", "ctx", "immutableIds", "spec", "changes", "parent",
])
const RESERVED_SETUP_EXTRA_ARGS: ReadonlySet<string> = new Set([
  "id", "parts", "connection", "caller", "token", "ctx", "immutableIds", "changes", "parent",
])

const isSafeResourceId = (value: string): boolean =>
  value.trim().length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value)

const isValidArgumentName = (value: string): boolean =>
  ARGUMENT_NAME_PATTERN.test(value) && !UNSAFE_PROPERTY_NAMES.has(value) && !JS_RESERVED_WORDS.has(value)

const ProviderKind = Schema.String.check(Schema.isPattern(PROVIDER_KIND_PATTERN))
const ResourceKey = Schema.String.check(
  Schema.isPattern(RESOURCE_KEY_PATTERN),
  Schema.makeFilter((value) => !UNSAFE_PROPERTY_NAMES.has(value)),
)
const ResourceTypeName = Schema.String.check(
  Schema.isPattern(RESOURCE_TYPE_PATTERN),
  Schema.makeFilter((value) => !UNSAFE_PROPERTY_NAMES.has(value)),
)
const ResourceId = Schema.String.check(Schema.makeFilter(isSafeResourceId))
const ConnectorRef = Schema.String.check(Schema.isPattern(CONNECTOR_REF_PATTERN))

const InlineResourceTarget = exact({
  provider: ProviderKind,
  resourceType: ResourceTypeName,
  id: ResourceId,
  connector: Schema.optionalKey(ConnectorRef),
  parts: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String).check(
      Schema.makeFilter((record) => Object.keys(record).every((key) => key.length > 0 && !UNSAFE_PROPERTY_NAMES.has(key))),
    ),
  ),
})
export type InlineResourceTarget = typeof InlineResourceTarget.Type

const SetupResourceTarget = Schema.Union([ResourceKey, InlineResourceTarget])
export type SetupResourceTarget = typeof SetupResourceTarget.Type

const SetupResourcesMap = Schema.Record(Schema.String, SetupResourceTarget).check(
  Schema.makeFilter((record) => {
    for (const key of Object.keys(record)) {
      if (!isValidArgumentName(key) || RESERVED_SETUP_RESOURCE_ARGS.has(key)) {
        return `setup.resources key "${key}" is not a valid setup resource argument name`
      }
    }
    return true
  }),
)

const SetupArgsMap = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((record) => {
    for (const key of Object.keys(record)) {
      if (!isValidArgumentName(key) || RESERVED_SETUP_EXTRA_ARGS.has(key)) {
        return `setup.args key "${key}" is not a valid setup argument name`
      }
    }
    return true
  }),
)

const ResourceSetupConfig = exact({
  resources: Schema.optionalKey(SetupResourcesMap),
  args: Schema.optionalKey(SetupArgsMap),
}).check(
  Schema.makeFilter((setup) => {
    if (setup.resources === undefined || setup.args === undefined) return true
    for (const key of Object.keys(setup.args)) {
      if (Object.hasOwn(setup.resources, key)) {
        return `setup.args key "${key}" collides with setup.resources.${key}`
      }
    }
    return true
  }),
)
export type ResourceSetupConfig = typeof ResourceSetupConfig.Type

/**
 * A generic named resource declared in an organization's `package.json` across any `<provider>.<resourceType>`.
 * Optional `connector` binds `<connector>.<connectionId>`; when omitted, deploy/runtime resolves via the organization's
 * default connection for `<provider>`. Optional `setup` wires cross-resource references and extra arguments invoked on
 * deploy via the connector's `setup` operation.
 */
export const OrgNamedResource = exact({
  name: ResourceKey,
  provider: ProviderKind,
  resourceType: ResourceTypeName,
  id: ResourceId,
  connector: Schema.optionalKey(ConnectorRef),
  setup: Schema.optionalKey(ResourceSetupConfig),
})
export type OrgNamedResource = typeof OrgNamedResource.Type

// Legacy compute named resources and workflow bindings (preserved for backwards compatibility).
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
export const ComputeNamedResource = exact({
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
export type ComputeNamedResource = typeof ComputeNamedResource.Type

export const NamedResource = Schema.Union([ComputeNamedResource, OrgNamedResource])
export type NamedResource = typeof NamedResource.Type

export const isComputeNamedResource = (entry: NamedResource): entry is ComputeNamedResource =>
  "type" in entry && "connection" in entry && "instance" in entry

export const isOrgNamedResource = (entry: NamedResource): entry is OrgNamedResource =>
  "resourceType" in entry && "id" in entry

export interface DeploySetupLinkedResource {
  readonly provider: string
  readonly resourceType: string
  readonly id: string
  readonly connector?: string
  readonly parts?: Readonly<Record<string, string>>
}

export interface DeploySetupResource {
  readonly name: string
  readonly provider: string
  readonly resourceType: string
  readonly id: string
  readonly connector?: string
  readonly dependsOn: ReadonlyArray<string>
  readonly setup: {
    readonly resources: Readonly<Record<string, DeploySetupLinkedResource>>
    readonly args: Readonly<Record<string, unknown>>
  }
}

interface Resources {
  readonly namedResources?: readonly NamedResource[]
  readonly resources?: readonly (typeof ManifestBinding.Type)[]
}

/** A legacy compute name resolves to exactly one registration. A workflow's local name never publishes a CLI resource. */
function registration(entries: readonly ComputeNamedResource[], targetEntry: Pick<ComputeNamedResource, "provider" | "type" | "name">) {
  return entries.find((entry) => entry.provider === targetEntry.provider && entry.name === targetEntry.name && entry.type === targetEntry.type)
}

/** Collects named resource references made by an org resource's `setup.resources` in declaration order. */
function namedDependenciesOf(entry: NamedResource): ReadonlyArray<string> {
  if (!isOrgNamedResource(entry) || entry.setup?.resources === undefined) return []
  const deps: Array<string> = []
  for (const targetRef of Object.values(entry.setup.resources)) {
    if (typeof targetRef === "string" && !deps.includes(targetRef)) deps.push(targetRef)
  }
  return deps
}

/** Detects dependency cycles among named resources and returns the first cycle path if one exists. */
function findDependencyCycle(entries: readonly NamedResource[]): ReadonlyArray<string> | null {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const state = new Map<string, "visiting" | "visited">()
  const stack: Array<string> = []

  const visit = (name: string): ReadonlyArray<string> | null => {
    const current = state.get(name)
    if (current === "visited") return null
    if (current === "visiting") {
      const start = stack.indexOf(name)
      return [...stack.slice(start), name]
    }
    state.set(name, "visiting")
    stack.push(name)
    const entry = byName.get(name)
    if (entry !== undefined) {
      for (const dep of namedDependenciesOf(entry)) {
        if (!byName.has(dep)) continue
        const cycle = visit(dep)
        if (cycle !== null) return cycle
      }
    }
    stack.pop()
    state.set(name, "visited")
    return null
  }

  for (const entry of entries) {
    const cycle = visit(entry.name)
    if (cycle !== null) return cycle
  }
  return null
}

/**
 * Validates manifest resource declarations statically:
 * - No duplicate resource keys across `namedResources`;
 * - Unique legacy compute instances and valid workflow compute bindings;
 * - Every named `setup.resources` reference resolves to a declared resource key;
 * - No dependency cycles across wired resources.
 */
export function consistentResources({ namedResources = [], resources = [] }: Resources): true | string {
  const byName = new Map<string, NamedResource>()
  const computeEntries: Array<ComputeNamedResource> = []
  const computeInstances = new Set<string>()

  for (const entry of namedResources) {
    if (byName.has(entry.name)) {
      return `Duplicate named resource key "${entry.name}".`
    }
    byName.set(entry.name, entry)
    if (isComputeNamedResource(entry)) {
      const instanceKey = JSON.stringify([entry.connection, entry.type, entry.instance])
      if (computeInstances.has(instanceKey)) {
        return `Duplicate compute resource instance "${entry.connection}" (${entry.type} "${entry.instance}").`
      }
      computeInstances.add(instanceKey)
      computeEntries.push(entry)
    }
  }

  for (const entry of namedResources) {
    if (!isOrgNamedResource(entry) || entry.setup?.resources === undefined) continue
    for (const [argName, targetRef] of Object.entries(entry.setup.resources)) {
      if (typeof targetRef === "string" && !byName.has(targetRef)) {
        return `Resource "${entry.name}" references unknown resource "${targetRef}" in setup.resources.${argName}.`
      }
    }
  }

  const cycle = findDependencyCycle(namedResources)
  if (cycle !== null) {
    return `Resource wiring contains a dependency cycle: ${cycle.join(" -> ")}.`
  }

  const bound = new Set<string>()
  for (const bindingEntry of resources) {
    const key = JSON.stringify([bindingEntry.workflow, bindingEntry.resource])
    if (bound.has(key)) return `Duplicate workflow binding for ${bindingEntry.workflow}.${bindingEntry.resource}.`
    if (Schema.is(ResourceBinding)(bindingEntry)) {
      if (bindingEntry.immutableId !== undefined && computeEntries.some((entry) =>
        entry.create && entry.connection === bindingEntry.connection && entry.instance === bindingEntry.instance,
      )) return `Pinned workflow binding ${bindingEntry.workflow}.${bindingEntry.resource} cannot reference a resource with create.`
    } else {
      const entry = registration(computeEntries, bindingEntry)
      if (!entry) return `Workflow binding ${bindingEntry.workflow}.${bindingEntry.resource} references unknown compute resource "${bindingEntry.name}".`
      if (bindingEntry.immutableId !== undefined && (entry.type !== "filesystem" || entry.create)) {
        return `Pinned workflow binding ${bindingEntry.workflow}.${bindingEntry.resource} must reference an existing filesystem without create.`
      }
    }
    bound.add(key)
  }

  return true
}

export function resolveBindings({ namedResources = [], resources = [] }: Resources) {
  const computeEntries = namedResources.filter(isComputeNamedResource)
  return resources.map((bindingEntry) => {
    const { workflow, resource, immutableId } = bindingEntry
    const localBinding = { workflow, resource, ...(immutableId === undefined ? {} : { immutableId }) }
    if (Schema.is(ResourceBinding)(bindingEntry)) {
      return { ...localBinding, connection: bindingEntry.connection, instance: bindingEntry.instance }
    }
    const entry = registration(computeEntries, bindingEntry)
    if (!entry) throw new Error("Missing named compute resource")
    const { provider, type } = bindingEntry
    return { ...localBinding, provider, type, connection: entry.connection, instance: entry.instance }
  })
}

/**
 * Produces the topologically ordered deploy-time `setup` plan for all generic named resources that declare `setup`.
 * Dependencies are placed before dependents while preserving manifest declaration order among independent entries.
 * Returns an empty array when no resource declares `setup`.
 */
export function resolveDeploySetupPlan({ namedResources = [] }: Pick<Resources, "namedResources">): ReadonlyArray<DeploySetupResource> {
  const check = consistentResources({ namedResources })
  if (check !== true) throw new Error(check)

  const byName = new Map(namedResources.map((entry) => [entry.name, entry]))
  const setupEntries = namedResources.filter(
    (entry): entry is OrgNamedResource & { readonly setup: ResourceSetupConfig } =>
      isOrgNamedResource(entry) && entry.setup !== undefined,
  )
  if (setupEntries.length === 0) return []

  const setupNames = new Set(setupEntries.map((entry) => entry.name))
  const ordered: Array<OrgNamedResource & { readonly setup: ResourceSetupConfig }> = []
  const visited = new Set<string>()

  const visit = (entry: OrgNamedResource & { readonly setup: ResourceSetupConfig }) => {
    if (visited.has(entry.name)) return
    visited.add(entry.name)
    for (const depName of namedDependenciesOf(entry)) {
      const depEntry = byName.get(depName)
      if (depEntry !== undefined && isOrgNamedResource(depEntry) && depEntry.setup !== undefined) {
        visit(depEntry as OrgNamedResource & { readonly setup: ResourceSetupConfig })
      }
    }
    ordered.push(entry)
  }

  for (const entry of setupEntries) visit(entry)

  const resolveLinked = (targetRef: SetupResourceTarget): DeploySetupLinkedResource => {
    if (typeof targetRef !== "string") {
      return {
        provider: targetRef.provider,
        resourceType: targetRef.resourceType,
        id: targetRef.id,
        ...(targetRef.connector === undefined ? {} : { connector: targetRef.connector }),
        ...(targetRef.parts === undefined ? {} : { parts: targetRef.parts }),
      }
    }
    const referenced = byName.get(targetRef)
    if (referenced === undefined) throw new Error(`Unknown referenced resource "${targetRef}"`)
    if (isOrgNamedResource(referenced)) {
      return {
        provider: referenced.provider,
        resourceType: referenced.resourceType,
        id: referenced.id,
        ...(referenced.connector === undefined ? {} : { connector: referenced.connector }),
      }
    }
    return {
      provider: referenced.provider,
      resourceType: referenced.type,
      id: referenced.instance,
      connector: referenced.connection,
    }
  }

  return ordered.map((entry) => {
    const resolvedResources: Record<string, DeploySetupLinkedResource> = {}
    for (const [argName, targetRef] of Object.entries(entry.setup.resources ?? {})) {
      resolvedResources[argName] = resolveLinked(targetRef)
    }
    const dependsOn = namedDependenciesOf(entry).filter((depName) => setupNames.has(depName))
    return {
      name: entry.name,
      provider: entry.provider,
      resourceType: entry.resourceType,
      id: entry.id,
      ...(entry.connector === undefined ? {} : { connector: entry.connector }),
      dependsOn,
      setup: {
        resources: resolvedResources,
        args: entry.setup.args ?? {},
      },
    }
  })
}
