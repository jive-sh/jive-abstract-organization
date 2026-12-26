import {
  internalActionGeneric,
  makeFunctionReference,
  type GenericActionCtx,
  type GenericDataModel,
} from "convex/server"
import { v, type Infer } from "convex/values"
import {
  DEFAULT_CONNECTORS_MODULE,
  isValidProviderName,
  parseConnectionSpecifier,
  type ConnectorProviderSchema,
  type SerializedSetup,
} from "./cli-tables"
import type { InstalledConnector } from "./inventory"

/** Connector component modules reserved for connection/auth management, never callable as resource `setup`. */
const RESERVED_MODULES: ReadonlySet<string> = new Set(["connection", "deviceSignIn", "passkeyReference"])

/** Call arguments supplied by the organization server, never accepted from manifest `setup.args`. */
const RESERVED_CALL_ARGS: ReadonlySet<string> = new Set([
  "connection",
  "caller",
  "id",
  "__proto__",
  "constructor",
  "prototype",
])

const UNSAFE_PROPERTY_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])
const RESOURCE_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const MODULE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,60}$/
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u

const isValidSetupResourceType = (value: string): boolean =>
  RESOURCE_TYPE_PATTERN.test(value) && !UNSAFE_PROPERTY_NAMES.has(value)

export const deploySetupLinkedResourceValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
  connector: v.optional(v.string()),
  parts: v.optional(v.record(v.string(), v.string())),
})
export type DeploySetupLinkedResourceInput = Infer<typeof deploySetupLinkedResourceValidator>

export const deploySetupConfigValidator = v.object({
  resources: v.optional(v.record(v.string(), deploySetupLinkedResourceValidator)),
  args: v.optional(v.record(v.string(), v.any())),
})
export type DeploySetupConfigInput = Infer<typeof deploySetupConfigValidator>

export const deploySetupResourceValidator = v.object({
  name: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
  connector: v.optional(v.string()),
  dependsOn: v.optional(v.array(v.string())),
  setup: v.optional(deploySetupConfigValidator),
})
export type DeploySetupResourceInput = Infer<typeof deploySetupResourceValidator>

export const deploySetupConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("explicit"), v.literal("default")),
})
export type DeploySetupConnection = Infer<typeof deploySetupConnectionValidator>

const itemIdentityFields = {
  name: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
}

export const deploySetupItemResultValidator = v.union(
  v.object({
    ...itemIdentityFields,
    status: v.literal("ready"),
    connection: deploySetupConnectionValidator,
    resource: v.optional(v.any()),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("inProgress"),
    connection: deploySetupConnectionValidator,
    retryAfterSeconds: v.number(),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("personNeeded"),
    connection: deploySetupConnectionValidator,
    reason: v.string(),
    url: v.string(),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("passkeyApproval"),
    connection: deploySetupConnectionValidator,
    reason: v.string(),
    url: v.string(),
    rpId: v.string(),
    passkeyId: v.optional(v.string()),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("refused"),
    reason: v.string(),
    connection: v.optional(deploySetupConnectionValidator),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("skipped"),
    reason: v.string(),
  }),
)
export type DeploySetupItemResult = Infer<typeof deploySetupItemResultValidator>

export const deploySetupReportValidator = v.object({
  status: v.union(v.literal("ready"), v.literal("attention"), v.literal("refused")),
  results: v.array(deploySetupItemResultValidator),
})
export type DeploySetupReport = Infer<typeof deploySetupReportValidator>

interface StoredAlias {
  readonly connector: string
  readonly mount: string
  readonly alias: string
  readonly connectionId: string
}

interface StoredDefault {
  readonly provider: string
  readonly connectionId: string
}

interface SetupCliState {
  readonly aliases: ReadonlyArray<StoredAlias>
  readonly defaults: ReadonlyArray<StoredDefault>
}

interface ActiveConnection {
  readonly connector: InstalledConnector
  readonly componentConnection: string
  readonly connectionId: string
  readonly id: string
  readonly ref: string
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>
  readonly schemaAvailable: boolean
  readonly providers: ReadonlyArray<ConnectorProviderSchema>
}

interface ConnectorComponentLike {
  readonly connection?: {
    readonly types: any
    readonly forOrganization: any
    readonly schema?: any
    readonly allow?: any
  }
  readonly [module: string]: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isSafeResourceId = (value: string): boolean =>
  value.trim().length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value)

const isSerializedSetup = (value: unknown): value is SerializedSetup =>
  isRecord(value) &&
  typeof value["requires"] === "string" &&
  value["requires"].length > 0 &&
  (value["authorizeAt"] === undefined || value["authorizeAt"] === "createdIn") &&
  Array.isArray(value["resourceArguments"]) &&
  value["resourceArguments"].every(
    (entry) =>
      isRecord(entry) &&
      typeof entry["argument"] === "string" &&
      typeof entry["provider"] === "string" &&
      typeof entry["resourceType"] === "string" &&
      typeof entry["optional"] === "boolean",
  ) &&
  isRecord(value["args"])

const isProviderSchemaList = (value: unknown): value is Array<ConnectorProviderSchema> =>
  Array.isArray(value) &&
  value.every(
    (entry) =>
      isRecord(entry) &&
      typeof entry["provider"] === "string" &&
      Array.isArray(entry["resourceTypes"]) &&
      entry["resourceTypes"].every(
        (rt) =>
          isRecord(rt) &&
          typeof rt["name"] === "string" &&
          typeof rt["module"] === "string" &&
          Array.isArray(rt["operations"]) &&
          (rt["setup"] === undefined || isSerializedSetup(rt["setup"])),
      ),
  )

const isSetupCliState = (value: unknown): value is SetupCliState =>
  isRecord(value) && Array.isArray(value["aliases"]) && Array.isArray(value["defaults"])

/** Validates a manifest argument value against a serialized Convex `ValidatorJSON` node. */
const matchesSerializedValidator = (schema: unknown, value: unknown): boolean => {
  if (!isRecord(schema)) return true
  const type = schema["type"]
  if (typeof type !== "string") return true
  switch (type) {
    case "any":
      return true
    case "null":
      return value === null
    case "boolean":
      return typeof value === "boolean"
    case "string":
    case "id":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "bigint":
      return typeof value === "bigint"
    case "literal":
      return value === schema["value"]
    case "array":
      return Array.isArray(value) && value.every((item) => matchesSerializedValidator(schema["value"], item))
    case "union": {
      const members = schema["value"]
      return Array.isArray(members) && members.some((member) => matchesSerializedValidator(member, value))
    }
    case "record": {
      if (!isRecord(value)) return false
      const values = schema["values"]
      const fieldType = isRecord(values) ? values["fieldType"] : undefined
      return Object.values(value).every((entry) => matchesSerializedValidator(fieldType, entry))
    }
    case "object": {
      if (!isRecord(value)) return false
      const fields = schema["value"]
      if (!isRecord(fields)) return true
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(fields, key)) return false
      }
      for (const [fieldName, fieldDef] of Object.entries(fields)) {
        if (!isRecord(fieldDef)) continue
        const fieldValue = value[fieldName]
        if (fieldValue === undefined) {
          if (fieldDef["optional"] !== true) return false
        } else if (!matchesSerializedValidator(fieldDef["fieldType"], fieldValue)) {
          return false
        }
      }
      return true
    }
    default:
      return true
  }
}

const providesResource = (entry: ActiveConnection, provider: string, resourceType: string): boolean =>
  entry.types.some((t) => t.provider === provider && t.type === resourceType)

const matchSpecifier = (
  connections: ReadonlyArray<ActiveConnection>,
  specifier: string,
): ActiveConnection | null => {
  const parsed = parseConnectionSpecifier(specifier)
  if (parsed === null) return null
  if (parsed.kind === "mount") {
    return (
      connections.find(
        (entry) =>
          entry.connector.mount === parsed.mount && entry.componentConnection === parsed.componentConnection,
      ) ?? null
    )
  }
  const lowerConnector = parsed.connector.toLowerCase()
  return (
    connections.find(
      (entry) =>
        (entry.connector.identity.system.toLowerCase() === lowerConnector ||
          entry.connector.mount === parsed.connector) &&
        (entry.id === parsed.id || entry.componentConnection === parsed.id),
    ) ?? null
  )
}

type ConnectionResolution =
  | { readonly status: "resolved"; readonly connection: ActiveConnection; readonly source: "explicit" | "default" }
  | { readonly status: "refused"; readonly reason: string }

/**
 * Resolves a resource's bound connector connection:
 * - Explicit `<connector>.<connectionId>` (or `<mount>:<componentConnection>`) when declared;
 * - Otherwise the organization's configured `connectorProviderDefaults` entry for `<provider>` if active;
 * - Otherwise the unique active connection providing `<provider>.<resourceType>`.
 * Fails closed when zero connections match or when multiple connections exist without a configured default.
 */
const resolveResourceConnection = (input: {
  readonly connections: ReadonlyArray<ActiveConnection>
  readonly configuredDefaults: ReadonlyMap<string, string>
  readonly provider: string
  readonly resourceType: string
  readonly connector?: string | undefined
}): ConnectionResolution => {
  const { connections, configuredDefaults, provider, resourceType, connector } = input
  if (connector !== undefined) {
    const matched = matchSpecifier(connections, connector)
    if (matched === null) {
      return { status: "refused", reason: `Connection ${connector} is not an active connection of this organization.` }
    }
    if (!providesResource(matched, provider, resourceType)) {
      return { status: "refused", reason: `Connection ${connector} does not provide ${provider}.${resourceType}.` }
    }
    return { status: "resolved", connection: matched, source: "explicit" }
  }

  const configuredId = configuredDefaults.get(provider)
  if (configuredId !== undefined) {
    const configuredMatch = connections.find(
      (entry) => entry.connectionId === configuredId && providesResource(entry, provider, resourceType),
    )
    if (configuredMatch !== undefined) {
      return { status: "resolved", connection: configuredMatch, source: "default" }
    }
  }

  const candidates = connections.filter((entry) => providesResource(entry, provider, resourceType))
  if (candidates.length === 0) {
    return {
      status: "refused",
      reason: `No active connection provides ${provider}.${resourceType} for this organization.`,
    }
  }
  if (candidates.length > 1) {
    return {
      status: "refused",
      reason: `Multiple active connections provide ${provider}.${resourceType}; configure a default for ${provider} or declare an explicit connector reference.`,
    }
  }
  return { status: "resolved", connection: candidates[0]!, source: "default" }
}

/**
 * Resolves the concrete `system` name for a linked resource when a bound connector is available.
 * Explicit `connector` references on a linked resource fail closed if unresolved or mismatched;
 * omitted `connector` references derive `system` from the organization's default or unique connection when present.
 */
const resolveLinkedSystem = (input: {
  readonly connections: ReadonlyArray<ActiveConnection>
  readonly configuredDefaults: ReadonlyMap<string, string>
  readonly linked: DeploySetupLinkedResourceInput
}): { readonly ok: true; readonly system: string | undefined } | { readonly ok: false; readonly reason: string } => {
  const { connections, configuredDefaults, linked } = input
  if (linked.connector !== undefined) {
    const resolved = resolveResourceConnection({
      connections,
      configuredDefaults,
      provider: linked.provider,
      resourceType: linked.resourceType,
      connector: linked.connector,
    })
    if (resolved.status === "refused") return { ok: false, reason: resolved.reason }
    return { ok: true, system: resolved.connection.connector.identity.system }
  }
  const resolved = resolveResourceConnection({
    connections,
    configuredDefaults,
    provider: linked.provider,
    resourceType: linked.resourceType,
  })
  if (resolved.status === "resolved") {
    return { ok: true, system: resolved.connection.connector.identity.system }
  }
  return { ok: true, system: undefined }
}

/**
 * Generic deploy-time cross-resource `setup` orchestration for an organization's Convex server.
 *
 * Exposes `runDeploySetup` as an **internal** Convex action (callable only by the deployment's deploy/admin key during
 * `jive-organization cicd deploy`, never over any unauthenticated or public surface). Dispatches strictly from each
 * connector's live `connection.schema` with zero provider- or system-specific code.
 */
export const deploySetupFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly module?: string | undefined
}) => {
  const { organization } = input
  const moduleName = input.module ?? DEFAULT_CONNECTORS_MODULE
  const cliStateRef = makeFunctionReference<any>(`${moduleName}:_cliState`) as any

  const componentOf = (mount: string): ConnectorComponentLike | undefined =>
    input.components[mount] as ConnectorComponentLike | undefined

  const readCliState = async (ctx: GenericActionCtx<GenericDataModel>): Promise<SetupCliState> => {
    try {
      const result = await ctx.runQuery(cliStateRef, {})
      return isSetupCliState(result) ? result : { aliases: [], defaults: [] }
    } catch {
      return { aliases: [], defaults: [] }
    }
  }

  const readActiveConnections = async (
    ctx: GenericActionCtx<GenericDataModel>,
    state: SetupCliState,
  ): Promise<Array<ActiveConnection>> => {
    const aliasByConnectionId = new Map(state.aliases.map((row) => [row.connectionId, row]))
    const active: Array<ActiveConnection> = []

    for (const connector of input.installed) {
      const component = componentOf(connector.mount)
      if (component?.connection === undefined) continue

      const types = (await ctx.runQuery(component.connection.types, {})) as ReadonlyArray<{
        readonly provider: string
        readonly type: string
      }>
      const attached = (await ctx.runQuery(component.connection.forOrganization, {
        organization,
      })) as ReadonlyArray<{
        readonly connection: string
      }>

      let schemaAvailable = false
      let providers: Array<ConnectorProviderSchema> = []
      if (component.connection.schema !== undefined) {
        try {
          const rawSchema = await ctx.runQuery(component.connection.schema, {})
          if (isProviderSchemaList(rawSchema)) {
            schemaAvailable = true
            providers = rawSchema
          }
        } catch {
          schemaAvailable = false
        }
      }

      for (const entry of attached) {
        const connectionId = `${connector.mount}:${entry.connection}`
        const aliasRow = aliasByConnectionId.get(connectionId)
        const id = aliasRow?.alias ?? entry.connection
        active.push({
          connector,
          componentConnection: entry.connection,
          connectionId,
          id,
          ref: `${connector.identity.system}.${id}`,
          types,
          schemaAvailable,
          providers,
        })
      }
    }

    return active
  }

  const runOne = async (
    ctx: GenericActionCtx<GenericDataModel>,
    entry: DeploySetupResourceInput,
    connections: ReadonlyArray<ActiveConnection>,
    configuredDefaults: ReadonlyMap<string, string>,
    outcomesByName: ReadonlyMap<string, DeploySetupItemResult["status"]>,
  ): Promise<DeploySetupItemResult> => {
    const base = {
      name: entry.name,
      provider: entry.provider,
      resourceType: entry.resourceType,
      id: entry.id,
    }

    if (entry.setup === undefined) {
      return { ...base, status: "skipped", reason: "No setup declared for this resource." }
    }

    for (const depName of entry.dependsOn ?? []) {
      const depStatus = outcomesByName.get(depName)
      if (depStatus === "refused") {
        return { ...base, status: "refused", reason: `Dependency "${depName}" failed setup.` }
      }
    }

    if (!isValidProviderName(entry.provider) || !isValidSetupResourceType(entry.resourceType)) {
      return {
        ...base,
        status: "refused",
        reason: `Invalid resource provider or type "${entry.provider}.${entry.resourceType}".`,
      }
    }
    if (!isSafeResourceId(entry.id)) {
      return { ...base, status: "refused", reason: `Invalid resource id for "${entry.name}".` }
    }

    const resolved = resolveResourceConnection({
      connections,
      configuredDefaults,
      provider: entry.provider,
      resourceType: entry.resourceType,
      connector: entry.connector,
    })
    if (resolved.status === "refused") {
      return { ...base, status: "refused", reason: resolved.reason }
    }

    const target = resolved.connection
    const connectionMeta: DeploySetupConnection = {
      ref: target.ref,
      connector: target.connector.identity.system,
      id: target.id,
      mount: target.connector.mount,
      connectionId: target.connectionId,
      source: resolved.source,
    }

    if (!target.schemaAvailable) {
      return {
        ...base,
        status: "refused",
        connection: connectionMeta,
        reason: `Connector ${target.connector.identity.system} does not expose connection.schema.`,
      }
    }

    const providerSchema = target.providers.find((p) => p.provider === entry.provider)
    const resourceTypeSchema = providerSchema?.resourceTypes.find((rt) => rt.name === entry.resourceType)
    if (resourceTypeSchema === undefined) {
      return {
        ...base,
        status: "refused",
        connection: connectionMeta,
        reason: `Connector ${target.connector.identity.system} does not provide ${entry.provider}.${entry.resourceType}.`,
      }
    }

    const setupSchema = resourceTypeSchema.setup
    if (setupSchema === undefined) {
      return {
        ...base,
        status: "refused",
        connection: connectionMeta,
        reason: `${entry.provider}.${entry.resourceType} does not declare a setup operation on ${target.connector.identity.system}.`,
      }
    }

    if (
      !MODULE_NAME_PATTERN.test(resourceTypeSchema.module) ||
      RESERVED_MODULES.has(resourceTypeSchema.module)
    ) {
      return {
        ...base,
        status: "refused",
        connection: connectionMeta,
        reason: `Module "${resourceTypeSchema.module}" is not a callable resource module.`,
      }
    }

    const component = componentOf(target.connector.mount)
    const moduleObject = component?.[resourceTypeSchema.module]
    const setupReference = isRecord(moduleObject) ? moduleObject["setup"] : undefined
    if (setupReference === undefined) {
      return {
        ...base,
        status: "refused",
        connection: connectionMeta,
        reason: `Connector ${target.connector.identity.system} does not expose ${resourceTypeSchema.module}:setup for ${entry.provider}.${entry.resourceType}.`,
      }
    }

    // Validate and resolve linked cross-resource arguments against `setupSchema.resourceArguments`.
    const declaredResourceArgs = new Map(setupSchema.resourceArguments.map((arg) => [arg.argument, arg]))
    const providedResources = entry.setup.resources ?? {}
    const resolvedResourceRefs: Record<string, unknown> = {}

    for (const [argName, linked] of Object.entries(providedResources)) {
      const declared = declaredResourceArgs.get(argName)
      if (declared === undefined) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Unknown setup resource argument "${argName}" for ${entry.provider}.${entry.resourceType}.`,
        }
      }
      if (linked.provider !== declared.provider || linked.resourceType !== declared.resourceType) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Setup resource argument "${argName}" expects ${declared.provider}.${declared.resourceType}, got ${linked.provider}.${linked.resourceType}.`,
        }
      }
      if (!isSafeResourceId(linked.id)) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Setup resource argument "${argName}" has an invalid resource id.`,
        }
      }
      const linkedSystem = resolveLinkedSystem({ connections, configuredDefaults, linked })
      if (!linkedSystem.ok) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Setup resource argument "${argName}": ${linkedSystem.reason}`,
        }
      }
      resolvedResourceRefs[argName] = {
        provider: linked.provider,
        resourceType: linked.resourceType,
        id: linked.id,
        ...(linkedSystem.system === undefined ? {} : { system: linkedSystem.system }),
        ...(linked.parts === undefined ? {} : { parts: linked.parts }),
      }
    }

    for (const declared of setupSchema.resourceArguments) {
      if (!declared.optional && !Object.hasOwn(resolvedResourceRefs, declared.argument)) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Missing required setup resource argument "${declared.argument}" (${declared.provider}.${declared.resourceType}) for ${entry.provider}.${entry.resourceType}.`,
        }
      }
    }

    // Validate extra non-resource arguments against `setupSchema.args`.
    const providedArgs = entry.setup.args ?? {}
    const validatedArgs: Record<string, unknown> = {}
    for (const [argName, argValue] of Object.entries(providedArgs)) {
      if (RESERVED_CALL_ARGS.has(argName)) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Setup argument "${argName}" is reserved by the organization server.`,
        }
      }
      if (declaredResourceArgs.has(argName)) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Setup argument "${argName}" is a resource argument and must be passed in setup.resources.`,
        }
      }
      const fieldDef = Object.hasOwn(setupSchema.args, argName) ? setupSchema.args[argName] : undefined
      if (fieldDef === undefined) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Unknown setup argument "${argName}" for ${entry.provider}.${entry.resourceType}.`,
        }
      }
      if (argValue === undefined) {
        if (!fieldDef.optional) {
          return {
            ...base,
            status: "refused",
            connection: connectionMeta,
            reason: `Missing required setup argument "${argName}" for ${entry.provider}.${entry.resourceType}.`,
          }
        }
        continue
      }
      if (!matchesSerializedValidator(fieldDef.fieldType, argValue)) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Invalid value for setup argument "${argName}" on ${entry.provider}.${entry.resourceType}.`,
        }
      }
      validatedArgs[argName] = argValue
    }

    for (const [argName, fieldDef] of Object.entries(setupSchema.args)) {
      if (!fieldDef.optional && !Object.hasOwn(validatedArgs, argName)) {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Missing required setup argument "${argName}" for ${entry.provider}.${entry.resourceType}.`,
        }
      }
    }

    // Grant a single-resource ephemeral permission for the duration of the `setup` call and always revoke it in `finally`.
    const holder = `organization:deploy-setup:${crypto.randomUUID()}`
    const allowMutation = component?.connection?.allow
    let granted = false
    try {
      if (allowMutation !== undefined) {
        await ctx.runMutation(allowMutation, {
          organization,
          connection: target.componentConnection,
          holder,
          grants: [
            {
              resourceType: entry.resourceType,
              instance: entry.id,
              permission: setupSchema.requires,
            },
          ],
        })
        granted = true
      }

      const reply: unknown = await ctx.runAction(setupReference as any, {
        ...validatedArgs,
        ...resolvedResourceRefs,
        connection: target.componentConnection,
        caller: { organization, holder },
        id: entry.id,
      })

      if (!isRecord(reply) || typeof reply["status"] !== "string") {
        return {
          ...base,
          status: "refused",
          connection: connectionMeta,
          reason: `Connector ${target.connector.identity.system} returned an unreadable setup result for ${entry.provider}.${entry.resourceType}.`,
        }
      }

      switch (reply["status"]) {
        case "ready":
          return {
            ...base,
            status: "ready",
            connection: connectionMeta,
            ...(reply["resource"] === undefined ? {} : { resource: reply["resource"] }),
          }
        case "inProgress":
          if (typeof reply["retryAfterSeconds"] !== "number" || !Number.isFinite(reply["retryAfterSeconds"])) {
            return {
              ...base,
              status: "refused",
              connection: connectionMeta,
              reason: `Connector ${target.connector.identity.system} returned an invalid inProgress result.`,
            }
          }
          return {
            ...base,
            status: "inProgress",
            connection: connectionMeta,
            retryAfterSeconds: reply["retryAfterSeconds"],
          }
        case "personNeeded":
          if (typeof reply["reason"] !== "string" || typeof reply["url"] !== "string") {
            return {
              ...base,
              status: "refused",
              connection: connectionMeta,
              reason: `Connector ${target.connector.identity.system} returned an invalid personNeeded result.`,
            }
          }
          return {
            ...base,
            status: "personNeeded",
            connection: connectionMeta,
            reason: reply["reason"],
            url: reply["url"],
          }
        case "passkeyApproval":
          if (
            typeof reply["reason"] !== "string" ||
            typeof reply["url"] !== "string" ||
            typeof reply["rpId"] !== "string" ||
            (reply["passkeyId"] !== undefined && typeof reply["passkeyId"] !== "string")
          ) {
            return {
              ...base,
              status: "refused",
              connection: connectionMeta,
              reason: `Connector ${target.connector.identity.system} returned an invalid passkeyApproval result.`,
            }
          }
          return {
            ...base,
            status: "passkeyApproval",
            connection: connectionMeta,
            reason: reply["reason"],
            url: reply["url"],
            rpId: reply["rpId"],
            ...(reply["passkeyId"] === undefined ? {} : { passkeyId: reply["passkeyId"] }),
          }
        case "refused":
          return {
            ...base,
            status: "refused",
            connection: connectionMeta,
            reason:
              typeof reply["reason"] === "string" && reply["reason"].length > 0
                ? reply["reason"]
                : `Connector ${target.connector.identity.system} refused setup.`,
          }
        default:
          return {
            ...base,
            status: "refused",
            connection: connectionMeta,
            reason: `Connector ${target.connector.identity.system} returned unknown setup status "${reply["status"]}".`,
          }
      }
    } catch {
      return {
        ...base,
        status: "refused",
        connection: connectionMeta,
        reason: `Running ${resourceTypeSchema.module}:setup on ${target.connector.identity.system} failed.`,
      }
    } finally {
      if (granted && allowMutation !== undefined) {
        try {
          await ctx.runMutation(allowMutation, {
            organization,
            connection: target.componentConnection,
            holder,
            grants: [],
          })
        } catch {
          // Best-effort cleanup; never mask the primary setup outcome.
        }
      }
    }
  }

  return {
    /**
     * Runs deploy-time `setup` operations for wired organization resources in caller-supplied topological order.
     * Strictly internal: callable only with the deployment's admin/deploy key during organization deploy.
     */
    runDeploySetup: internalActionGeneric({
      args: {
        resources: v.array(deploySetupResourceValidator),
      },
      returns: deploySetupReportValidator,
      handler: async (ctx, args): Promise<DeploySetupReport> => {
        if (args.resources.length === 0) {
          return { status: "ready", results: [] }
        }
        const state = await readCliState(ctx)
        const connections = await readActiveConnections(ctx, state)
        const configuredDefaults = new Map(state.defaults.map((row) => [row.provider, row.connectionId]))
        const outcomesByName = new Map<string, DeploySetupItemResult["status"]>()
        const results: Array<DeploySetupItemResult> = []

        for (const entry of args.resources) {
          const itemResult = await runOne(ctx, entry, connections, configuredDefaults, outcomesByName)
          outcomesByName.set(entry.name, itemResult.status)
          results.push(itemResult)
        }

        const hasRefused = results.some((item) => item.status === "refused")
        const hasAttention = results.some(
          (item) =>
            item.status === "inProgress" ||
            item.status === "personNeeded" ||
            item.status === "passkeyApproval",
        )
        const status: DeploySetupReport["status"] = hasRefused
          ? "refused"
          : hasAttention
            ? "attention"
            : "ready"
        return { status, results }
      },
    }),
  }
}
