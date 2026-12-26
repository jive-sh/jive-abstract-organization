import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { Option } from "effect"
import { callerOf, type Caller } from "../callers"
import {
  ciJobHolder,
  githubOwnerIdOfServer,
  pipelineCiJobOf,
  pipelineIdentitiesOf,
  type PipelineCiJob,
  type PipelineIdentity,
} from "../ci-gate/claims"
import {
  CI_DISCOVER_PATH,
  CI_ON_PATH,
  DEFAULT_CONNECTORS_MODULE,
  DEFAULT_DEPENDENCIES_MODULE,
  isValidActionName,
  isValidConnectionAlias,
  isValidConnectorSlug,
  isValidProviderName,
  isValidResourceName,
  parseConnectionSpecifier,
  providerSchemaValidator,
  type ConnectorProviderSchema,
} from "./cli-tables"
import type { ConnectionAddress, InstalledConnector } from "./inventory"
import type { RepositoryAccounts } from "./repository-accounts"
import { declaredSignInOf, signInReachOf } from "./reach"
import { resourceFunctionOf } from "./resource-function"

const STANDARD_CRUD_ACTIONS: ReadonlySet<string> = new Set(["create", "get", "list", "update", "remove"])
const CONNECTOR_PACKAGE_PREFIX = "jive-connector-"

const requestedResourceValidator = v.object({ provider: v.string(), resourceType: v.string() })
type RequestedResource = Infer<typeof requestedResourceValidator>

const connectInputValidator = v.object({
  name: v.string(),
  input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })),
})
const connectDeclarationValidator = v.object({
  inputs: v.array(connectInputValidator),
  steps: v.array(v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) })),
})
type ConnectDeclaration = Infer<typeof connectDeclarationValidator>

const offerValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  label: v.string(),
  description: v.string(),
  permissions: v.array(v.string()),
})
type ConnectorOffer = Infer<typeof offerValidator>

export const discoveredConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  expiresAt: v.union(v.number(), v.null()),
  enabled: v.array(requestedResourceValidator),
})
export type DiscoveredConnection = Infer<typeof discoveredConnectionValidator>

export const discoveredConnectorValidator = v.object({
  connector: v.string(),
  mount: v.string(),
  name: v.string(),
  connect: v.union(connectDeclarationValidator, v.null()),
  schemaAvailable: v.boolean(),
  providers: v.array(providerSchemaValidator),
  offers: v.array(offerValidator),
  connections: v.array(discoveredConnectionValidator),
})
export type DiscoveredConnector = Infer<typeof discoveredConnectorValidator>

export const providerDefaultValidator = v.object({
  provider: v.string(),
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("configured"), v.literal("first-connected")),
})
export type ProviderDefault = Infer<typeof providerDefaultValidator>

export const discoveredBindingValidator = v.object({
  scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
  scopeId: v.string(),
  provider: v.string(),
  resource: v.optional(v.string()),
  ref: v.string(),
  connectionId: v.string(),
})
export type DiscoveredBinding = Infer<typeof discoveredBindingValidator>

export const discoverResultValidator = v.union(
  v.object({
    status: v.literal("discovered"),
    organization: v.string(),
    canManage: v.boolean(),
    connectors: v.array(discoveredConnectorValidator),
    defaults: v.record(v.string(), providerDefaultValidator),
    bindings: v.array(discoveredBindingValidator),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
export type DiscoverResult = Infer<typeof discoverResultValidator>

const deviceStepValidator = v.object({
  kind: v.literal("device-code"),
  verificationUrl: v.string(),
  verificationUrlComplete: v.optional(v.string()),
  userCode: v.string(),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
})

export const connectResultValidator = v.union(
  v.object({
    status: v.literal("installing"),
    connector: v.string(),
    package: v.string(),
    version: v.string(),
    commit: v.string(),
    repository: v.string(),
    alreadyPending: v.boolean(),
  }),
  v.object({
    status: v.literal("waiting"),
    connector: v.string(),
    mount: v.string(),
    id: v.string(),
    ref: v.string(),
    requestId: v.string(),
    step: deviceStepValidator,
  }),
  v.object({
    status: v.literal("connected"),
    connector: v.string(),
    mount: v.string(),
    id: v.string(),
    ref: v.string(),
    connectionId: v.string(),
    account: v.object({ id: v.string(), name: v.string() }),
  }),
  v.object({ status: v.literal("needsGitHost"), reason: v.string() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
export type ConnectResult = Infer<typeof connectResultValidator>

export const resolvedConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("explicit"), v.literal("binding"), v.literal("default")),
})
export type ResolvedConnection = Infer<typeof resolvedConnectionValidator>

export const onResultValidator = v.union(
  v.object({
    status: v.literal("answered"),
    connection: resolvedConnectionValidator,
    result: v.any(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
    connection: v.optional(resolvedConnectionValidator),
  }),
)
export type OnResult = Infer<typeof onResultValidator>

export type InstallConnectorOutcome =
  | { readonly status: "committed"; readonly package: string; readonly version: string; readonly commit: string; readonly repository: string }
  | { readonly status: "installing"; readonly package: string; readonly version: string; readonly commit: string; readonly repository: string; readonly alreadyPending: boolean }
  | { readonly status: "needsGitHost"; readonly reason: string }
  | { readonly status: "refused"; readonly reason: string }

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

interface StoredBinding {
  readonly scopeKind: "repository" | "workflow"
  readonly scopeId: string
  readonly provider: string
  readonly resource?: string
  readonly connectionId: string
}

interface StoredWorkflowResourceBinding {
  readonly workflow: string
  readonly provider: string
  readonly type: string
  readonly connection: string
}

export interface CliState {
  readonly aliases: ReadonlyArray<StoredAlias>
  readonly defaults: ReadonlyArray<StoredDefault>
  readonly bindings: ReadonlyArray<StoredBinding>
  readonly workflowResourceBindings: ReadonlyArray<StoredWorkflowResourceBinding>
}

const EMPTY_CLI_STATE: CliState = {
  aliases: [],
  defaults: [],
  bindings: [],
  workflowResourceBindings: [],
}

interface ActiveConnectionEntry {
  readonly connector: InstalledConnector
  readonly componentConnection: string
  readonly connectionId: string
  readonly id: string
  readonly ref: string
  readonly account: { readonly id: string; readonly name: string }
  readonly expiresAt: number | null
  readonly enabled: Array<RequestedResource>
  readonly types: ReadonlyArray<{ readonly provider: string; readonly type: string }>
  readonly schemaAvailable: boolean
  readonly providers: ReadonlyArray<ConnectorProviderSchema>
}

interface CatalogSnapshot {
  readonly connectors: Array<DiscoveredConnector>
  readonly activeConnections: Array<ActiveConnectionEntry>
  readonly defaults: Record<string, ProviderDefault>
  readonly state: CliState
}

type CliCaller =
  | Caller
  | { readonly kind: "ci-job"; readonly holder: string; readonly job: PipelineCiJob }

type CliCallerAnswer =
  | { readonly status: "allowed"; readonly caller: CliCaller }
  | { readonly status: "refused"; readonly reason: string }

interface ConnectorComponentShape {
  readonly connection: {
    readonly types: any
    readonly forOrganization: any
    readonly offers?: any
    readonly schema?: any
    readonly connect?: any
    readonly disconnect?: any
    readonly activateAdditionalAccounts?: any
  }
  readonly deviceSignIn?: {
    readonly start: any
    readonly poll: any
    readonly present: any
  }
}

interface DeviceStartReply {
  readonly status: "started"
  readonly requestId: string
  readonly verificationUrl: string
  readonly verificationUrlComplete?: string
  readonly userCode: string
  readonly expiresAt: number
  readonly pollAfterMs: number
}

type DevicePollReply =
  | { readonly status: "connected"; readonly account: string; readonly connectionId?: string; readonly previousNotEnded?: string }
  | { readonly status: "pending"; readonly pollAfterMs: number }
  | { readonly status: "denied"; readonly reason: string }
  | { readonly status: "expired" }
  | { readonly status: "refused"; readonly reason: string }

const refused = (reason: string) => ({ status: "refused" as const, reason })
const NOT_AN_OWNER = "Only an owner of this organization may manage connectors."
const UNAVAILABLE = "This connector sign-in is unavailable."
const EXPIRED = "This connector sign-in expired. Start it again."
const AWAITS_REDIRECT = "This connector signs in through a redirect back to Jive, which organization servers don't take yet."

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCliState = (value: unknown): value is CliState =>
  isRecord(value) &&
  Array.isArray(value["aliases"]) &&
  Array.isArray(value["defaults"]) &&
  Array.isArray(value["bindings"]) &&
  Array.isArray(value["workflowResourceBindings"])

const isProviderSchemaList = (value: unknown): value is Array<ConnectorProviderSchema> =>
  Array.isArray(value) &&
  value.every((entry) =>
    isRecord(entry) &&
    typeof entry["provider"] === "string" &&
    Array.isArray(entry["resourceTypes"]) &&
    entry["resourceTypes"].every((rt) =>
      isRecord(rt) &&
      typeof rt["name"] === "string" &&
      typeof rt["module"] === "string" &&
      Array.isArray(rt["operations"]),
    ),
  )

const declarationOf = (connector: InstalledConnector): ConnectDeclaration | null => {
  const maybeSignIn = declaredSignInOf(connector)
  if (Option.isNone(maybeSignIn)) return null
  const connect = maybeSignIn.value
  return {
    inputs: connect.inputs.map(({ name, input: field }) => ({
      name,
      input: field._tag === "Choice"
        ? { _tag: "Choice" as const, options: [...field.options] }
        : { _tag: "FreeText" as const },
    })),
    steps: connect.steps.map(({ kind }) => ({ kind })),
  }
}

const validInputs = (declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean =>
  Object.keys(values).length === declaration.inputs.length &&
  declaration.inputs.every(({ name, input: field }) => {
    if (!Object.hasOwn(values, name)) return false
    const value = values[name]
    return typeof value === "string" && value.length <= 2048 && (field._tag === "FreeText" || field.options.includes(value))
  })

const fallbackProvidersFromTypes = (types: ReadonlyArray<{ readonly provider: string; readonly type: string }>): Array<ConnectorProviderSchema> => {
  const byProvider = new Map<string, Array<ConnectorProviderSchema["resourceTypes"][number]>>()
  for (const { provider, type } of types) {
    const list = byProvider.get(provider) ?? []
    byProvider.set(provider, list)
    if (list.some((existing) => existing.name === type)) continue
    list.push({
      name: type,
      module: "",
      label: type,
      description: "",
      permissions: [],
      requires: { create: "", get: "", list: "", update: "", remove: "" },
      spec: null,
      resource: null,
      changes: null,
      parent: null,
      operations: [],
    })
  }
  return [...byProvider.entries()].map(([provider, resourceTypes]) => ({ provider, resourceTypes }))
}

/** Reads CLI v2 tables directly from `ctx.db` inside a query/mutation, failing soft if optional tables are absent. */
const readCliStateFromDb = async (db: any, organization: string): Promise<CliState> => {
  if (db === undefined) return EMPTY_CLI_STATE
  const safeCollect = async <T>(run: () => Promise<ReadonlyArray<T>>): Promise<ReadonlyArray<T>> => {
    try {
      return await run()
    } catch {
      return []
    }
  }
  const [aliases, defaults, bindings, workflowResourceBindings] = await Promise.all([
    safeCollect<any>(() =>
      db.query("connectorConnectionAliases").withIndex("by_org", (q: any) => q.eq("organization", organization)).collect(),
    ),
    safeCollect<any>(() =>
      db.query("connectorProviderDefaults").withIndex("by_org", (q: any) => q.eq("organization", organization)).collect(),
    ),
    safeCollect<any>(() =>
      db.query("connectorRepositoryBindings").withIndex("by_org", (q: any) => q.eq("organization", organization)).collect(),
    ),
    safeCollect<any>(() => db.query("resourceBindings").collect()),
  ])
  return {
    aliases: aliases.map((row) => ({
      connector: row.connector,
      mount: row.mount,
      alias: row.alias,
      connectionId: row.connectionId,
    })),
    defaults: defaults.map((row) => ({
      provider: row.provider,
      connectionId: row.connectionId,
    })),
    bindings: bindings.map((row) => ({
      scopeKind: row.scopeKind,
      scopeId: row.scopeId,
      provider: row.provider,
      ...(row.resource === undefined ? {} : { resource: row.resource }),
      connectionId: row.connectionId,
    })),
    workflowResourceBindings: workflowResourceBindings
      .filter((row) => typeof row.workflow === "string" && typeof row.provider === "string" && typeof row.type === "string" && typeof row.connection === "string")
      .map((row) => ({
        workflow: row.workflow,
        provider: row.provider,
        type: row.type,
        connection: row.connection,
      })),
  }
}

export const cliCallerOf = async (
  ctx: { readonly auth: { getUserIdentity(): Promise<Record<string, unknown> | null> } },
  input: {
    readonly organization: string
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>
    readonly allowNarrowCiJob: boolean
  },
): Promise<CliCallerAnswer> => {
  const identity = await ctx.auth.getUserIdentity()
  const expected = {
    organization: input.organization,
    maybeGithubOwnerId: githubOwnerIdOfServer(),
    now: Date.now(),
    pipelineIdentities: input.pipelineIdentities,
  }
  const primary = callerOf(Option.fromNullOr(identity), expected)
  if (primary.status === "allowed") return primary
  if (!input.allowNarrowCiJob || identity === null) return primary
  const narrow = pipelineCiJobOf(Option.some(identity), expected)
  if (narrow.status === "allowed") {
    return { status: "allowed", caller: { kind: "ci-job", holder: ciJobHolder(narrow.job), job: narrow.job } }
  }
  return narrow
}

export const cliFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly module?: string
  readonly dependenciesModule?: string
  readonly repositoryAccounts?: RepositoryAccounts
  readonly installConnector?: (
    ctx: GenericActionCtx<GenericDataModel>,
    args: { readonly package: string },
  ) => Promise<InstallConnectorOutcome>
}) => {
  const { organization } = input
  const moduleName = input.module ?? DEFAULT_CONNECTORS_MODULE
  const dependenciesModule = input.dependenciesModule ?? DEFAULT_DEPENDENCIES_MODULE
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const internalRef = (name: string) => makeFunctionReference<any>(`${moduleName}:${name}`) as any

  const componentOf = (mount: string): ConnectorComponentShape | undefined =>
    input.components[mount] as ConnectorComponentShape | undefined

  const findInstalledConnector = (nameOrMount: string): InstalledConnector | undefined => {
    const trimmed = nameOrMount.trim()
    const lower = trimmed.toLowerCase()
    const stripped = lower.startsWith(CONNECTOR_PACKAGE_PREFIX) ? lower.slice(CONNECTOR_PACKAGE_PREFIX.length) : lower
    return input.installed.find(
      (one) =>
        one.identity.system.toLowerCase() === stripped ||
        one.mount === trimmed ||
        `${CONNECTOR_PACKAGE_PREFIX}${one.identity.system.toLowerCase()}` === lower,
    )
  }

  const readCliStateInAction = async (ctx: { readonly runQuery: (ref: any, args: any) => Promise<any> }): Promise<CliState> => {
    try {
      const result = await ctx.runQuery(internalRef("_cliState"), {})
      return isCliState(result) ? result : EMPTY_CLI_STATE
    } catch {
      return EMPTY_CLI_STATE
    }
  }

  const readCatalogSnapshot = async (
    ctx: { readonly runQuery: (ref: any, args: any) => Promise<any> },
    state: CliState,
  ): Promise<CatalogSnapshot> => {
    const aliasByConnectionId = new Map(state.aliases.map((row) => [row.connectionId, row]))
    const connectors: Array<DiscoveredConnector> = []
    const activeConnections: Array<ActiveConnectionEntry> = []

    for (const connector of input.installed) {
      const component = componentOf(connector.mount)
      if (component?.connection === undefined) continue
      const types: ReadonlyArray<{ readonly provider: string; readonly type: string }> =
        await ctx.runQuery(component.connection.types, {})
      const attached: ReadonlyArray<{
        readonly connection: string
        readonly account: { readonly id: string; readonly name: string }
        readonly expiresAt?: number | null
        readonly resources?: Array<RequestedResource>
      }> = await ctx.runQuery(component.connection.forOrganization, { organization })

      let offers: Array<ConnectorOffer> = []
      if (component.connection.offers !== undefined) {
        try {
          const rawOffers = await ctx.runQuery(component.connection.offers, {})
          if (Array.isArray(rawOffers)) offers = rawOffers as Array<ConnectorOffer>
        } catch {
          offers = []
        }
      }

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
      if (!schemaAvailable) {
        providers = fallbackProvidersFromTypes(types)
      }

      const discoveredConnections: Array<DiscoveredConnection> = attached.map((entry) => {
        const connectionId = `${connector.mount}:${entry.connection}`
        const aliasRow = aliasByConnectionId.get(connectionId)
        const id = aliasRow?.alias ?? entry.connection
        const ref = `${connector.identity.system}.${id}`
        const enabled = entry.resources ?? []
        const expiresAt = entry.expiresAt ?? null
        activeConnections.push({
          connector,
          componentConnection: entry.connection,
          connectionId,
          id,
          ref,
          account: entry.account,
          expiresAt,
          enabled,
          types,
          schemaAvailable,
          providers,
        })
        return {
          ref,
          connector: connector.identity.system,
          id,
          mount: connector.mount,
          connectionId,
          account: entry.account,
          expiresAt,
          enabled,
        }
      })

      connectors.push({
        connector: connector.identity.system,
        mount: connector.mount,
        name: connector.identity.name,
        connect: declarationOf(connector),
        schemaAvailable,
        providers,
        offers,
        connections: discoveredConnections,
      })
    }

    const defaults: Record<string, ProviderDefault> = {}
    const allProviders = new Set<string>()
    for (const conn of connectors) {
      for (const provider of conn.providers) allProviders.add(provider.provider)
    }
    const configuredByProvider = new Map(state.defaults.map((row) => [row.provider, row.connectionId]))
    for (const provider of allProviders) {
      const configuredConnectionId = configuredByProvider.get(provider)
      const configuredMatch = configuredConnectionId === undefined
        ? undefined
        : activeConnections.find(
            (entry) =>
              entry.connectionId === configuredConnectionId &&
              entry.types.some((t) => t.provider === provider),
          )
      if (configuredMatch !== undefined) {
        defaults[provider] = {
          provider,
          ref: configuredMatch.ref,
          connector: configuredMatch.connector.identity.system,
          id: configuredMatch.id,
          mount: configuredMatch.connector.mount,
          connectionId: configuredMatch.connectionId,
          source: "configured",
        }
        continue
      }
      const firstConnected = activeConnections.find((entry) => entry.types.some((t) => t.provider === provider))
      if (firstConnected !== undefined) {
        defaults[provider] = {
          provider,
          ref: firstConnected.ref,
          connector: firstConnected.connector.identity.system,
          id: firstConnected.id,
          mount: firstConnected.connector.mount,
          connectionId: firstConnected.connectionId,
          source: "first-connected",
        }
      }
    }

    return { connectors, activeConnections, defaults, state }
  }

  /** Resolves `<connector>.<id>`, `<mount>.<id>`, `<connector>.<componentConnection>`, or `<mount>:<componentConnection>`. */
  const resolveActiveConnection = (
    snapshot: CatalogSnapshot,
    specifier: string,
  ): ActiveConnectionEntry | null => {
    const maybeParsed = parseConnectionSpecifier(specifier)
    if (Option.isNone(maybeParsed)) return null
    const parsed = maybeParsed.value
    if (parsed.kind === "mount") {
      return (
        snapshot.activeConnections.find(
          (entry) =>
            entry.connector.mount === parsed.mount && entry.componentConnection === parsed.componentConnection,
        ) ?? null
      )
    }
    const lowerConnector = parsed.connector.toLowerCase()
    return (
      snapshot.activeConnections.find(
        (entry) =>
          (entry.connector.identity.system.toLowerCase() === lowerConnector ||
            entry.connector.mount === parsed.connector) &&
          (entry.id === parsed.id || entry.componentConnection === parsed.id),
      ) ?? null
    )
  }

  const discoverWithCaller = async (
    ctx: { readonly runQuery: (ref: any, args: any) => Promise<any> },
    caller: CliCaller,
    state: CliState,
  ): Promise<DiscoverResult> => {
    const snapshot = await readCatalogSnapshot(ctx, state)
    const activeById = new Map(snapshot.activeConnections.map((entry) => [entry.connectionId, entry]))
    const visibleBindings: Array<DiscoveredBinding> = []
    for (const binding of state.bindings) {
      if (caller.kind !== "person") {
        const repoName = `${caller.job.repository.owner}/${caller.job.repository.name}`.toLowerCase()
        if (
          binding.scopeKind !== "repository" ||
          (binding.scopeId !== caller.job.repository.id && binding.scopeId.toLowerCase() !== repoName)
        ) {
          continue
        }
      }
      const active = activeById.get(binding.connectionId)
      if (active === undefined) continue
      visibleBindings.push({
        scopeKind: binding.scopeKind,
        scopeId: binding.scopeId,
        provider: binding.provider,
        ...(binding.resource === undefined ? {} : { resource: binding.resource }),
        ref: active.ref,
        connectionId: binding.connectionId,
      })
    }
    return {
      status: "discovered",
      organization,
      canManage: caller.kind === "person" && caller.role === "owner",
      connectors: snapshot.connectors,
      defaults: snapshot.defaults,
      bindings: visibleBindings,
    }
  }

  const installMissingConnector = async (
    ctx: GenericActionCtx<GenericDataModel>,
    slug: string,
  ): Promise<ConnectResult> => {
    const packageName = `${CONNECTOR_PACKAGE_PREFIX}${slug}`
    if (input.installConnector !== undefined) {
      const outcome = await input.installConnector(ctx, { package: packageName })
      switch (outcome.status) {
        case "committed":
          return {
            status: "installing",
            connector: slug,
            package: outcome.package,
            version: outcome.version,
            commit: outcome.commit,
            repository: outcome.repository,
            alreadyPending: false,
          }
        case "installing":
          return {
            status: "installing",
            connector: slug,
            package: outcome.package,
            version: outcome.version,
            commit: outcome.commit,
            repository: outcome.repository,
            alreadyPending: outcome.alreadyPending,
          }
        case "needsGitHost":
          return outcome
        case "refused":
          return outcome
      }
    }

    try {
      const additionsResult = await ctx.runQuery(
        makeFunctionReference<"query">(`${dependenciesModule}:additions`) as any,
        {},
      )
      if (isRecord(additionsResult) && additionsResult["status"] === "read" && Array.isArray(additionsResult["additions"])) {
        const pending = additionsResult["additions"].find(
          (row) => isRecord(row) && row["package"] === packageName && row["deployed"] === false,
        )
        if (
          isRecord(pending) &&
          typeof pending["version"] === "string" &&
          typeof pending["commit"] === "string" &&
          typeof pending["repository"] === "string"
        ) {
          return {
            status: "installing",
            connector: slug,
            package: packageName,
            version: pending["version"],
            commit: pending["commit"],
            repository: pending["repository"],
            alreadyPending: true,
          }
        }
      }
    } catch {
      // Proceed to attempt `dependencies:add` directly if `additions` is unavailable.
    }

    let added: unknown
    try {
      added = await ctx.runAction(
        makeFunctionReference<"action">(`${dependenciesModule}:add`) as any,
        { package: packageName },
      )
    } catch {
      return refused(`Connector ${packageName} is not installed and automatic connector installation is not enabled on this organization.`)
    }
    if (!isRecord(added)) return refused(`Could not install ${packageName}.`)
    if (
      added["status"] === "committed" &&
      typeof added["package"] === "string" &&
      typeof added["version"] === "string" &&
      typeof added["commit"] === "string" &&
      typeof added["repository"] === "string"
    ) {
      return {
        status: "installing",
        connector: slug,
        package: added["package"],
        version: added["version"],
        commit: added["commit"],
        repository: added["repository"],
        alreadyPending: false,
      }
    }
    if (added["status"] === "needsGitHost" && typeof added["reason"] === "string") {
      return { status: "needsGitHost", reason: added["reason"] }
    }
    if (added["status"] === "refused" && typeof added["reason"] === "string") {
      return refused(added["reason"])
    }
    return refused(`Could not install ${packageName}.`)
  }

  const dispatchOn = async (
    ctx: GenericActionCtx<GenericDataModel>,
    args: {
      readonly provider: string
      readonly resource: string
      readonly action: string
      readonly connector?: string | undefined
      readonly workflow?: string | undefined
      readonly args?: unknown
    },
  ): Promise<OnResult> => {
    const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: true })
    if (who.status !== "allowed") return refused(who.reason)
    if (!isValidProviderName(args.provider) || !isValidResourceName(args.resource) || !isValidActionName(args.action)) {
      return refused("Expected valid provider, resource, and action names.")
    }
    if (args.workflow !== undefined && who.caller.kind !== "person") {
      return refused("CI jobs may not specify a workflow scope.")
    }
    if (args.workflow !== undefined && (args.workflow.length === 0 || args.workflow.length > 200)) {
      return refused("Expected a valid workflow name.")
    }

    const state = await readCliStateInAction(ctx)
    const snapshot = await readCatalogSnapshot(ctx, state)
    const providesTarget = (entry: ActiveConnectionEntry) =>
      entry.types.some((t) => t.provider === args.provider && t.type === args.resource)

    let selected: ActiveConnectionEntry | null = null
    let source: "explicit" | "binding" | "default" = "default"

    // Precedence 1: Explicit `<connector>.<id>` override when passed.
    if (args.connector !== undefined) {
      const explicit = resolveActiveConnection(snapshot, args.connector)
      if (explicit === null) return refused(`Connection ${args.connector} is not an active connection of this organization.`)
      if (!providesTarget(explicit)) {
        return refused(`Connection ${args.connector} does not provide ${args.provider}.${args.resource}.`)
      }
      selected = explicit
      source = "explicit"
    }

    // Precedence 2: Organization's declared binding for the calling repository or workflow (if present).
    if (selected === null && who.caller.kind !== "person") {
      const repo = who.caller.job.repository
      const repoName = `${repo.owner}/${repo.name}`.toLowerCase()
      const matches = state.bindings.filter(
        (row) =>
          row.scopeKind === "repository" &&
          (row.scopeId === repo.id || row.scopeId.toLowerCase() === repoName) &&
          row.provider === args.provider &&
          (row.resource === undefined || row.resource === args.resource),
      )
      if (matches.length > 0) {
        matches.sort((a, b) => {
          const aId = a.scopeId === repo.id ? 0 : 1
          const bId = b.scopeId === repo.id ? 0 : 1
          if (aId !== bId) return aId - bId
          const aExact = a.resource === args.resource ? 0 : 1
          const bExact = b.resource === args.resource ? 0 : 1
          return aExact - bExact
        })
        const chosenBinding = matches[0]!
        const bound = snapshot.activeConnections.find((entry) => entry.connectionId === chosenBinding.connectionId)
        if (bound === undefined) {
          return refused(`The bound connection ${chosenBinding.connectionId} for repository ${repo.owner}/${repo.name} is no longer connected.`)
        }
        if (!providesTarget(bound)) {
          return refused(`The bound connection ${chosenBinding.connectionId} does not provide ${args.provider}.${args.resource}.`)
        }
        selected = bound
        source = "binding"
      } else if (input.repositoryAccounts !== undefined) {
        const candidateMounts = new Set(
          snapshot.activeConnections.filter(providesTarget).map((entry) => entry.connector.mount),
        )
        const pinned: Array<ActiveConnectionEntry> = []
        for (const mount of candidateMounts) {
          const resolvedComponentConnection = await input.repositoryAccounts.resolve(ctx, mount, {
            id: repo.id,
            name: `${repo.owner}/${repo.name}`,
          })
          if (resolvedComponentConnection === null) continue
          const match = snapshot.activeConnections.find(
            (entry) => entry.connector.mount === mount && entry.componentConnection === resolvedComponentConnection,
          )
          if (match !== undefined && providesTarget(match)) pinned.push(match)
        }
        if (pinned.length === 1) {
          selected = pinned[0]!
          source = "binding"
        }
      }
    } else if (selected === null && who.caller.kind === "person" && args.workflow !== undefined) {
      const workflowName = args.workflow
      const matches = state.bindings.filter(
        (row) =>
          row.scopeKind === "workflow" &&
          row.scopeId === workflowName &&
          row.provider === args.provider &&
          (row.resource === undefined || row.resource === args.resource),
      )
      if (matches.length > 0) {
        matches.sort((a, b) => (a.resource === args.resource ? 0 : 1) - (b.resource === args.resource ? 0 : 1))
        const chosenBinding = matches[0]!
        const bound = snapshot.activeConnections.find((entry) => entry.connectionId === chosenBinding.connectionId)
        if (bound === undefined) {
          return refused(`The bound connection ${chosenBinding.connectionId} for workflow ${workflowName} is no longer connected.`)
        }
        if (!providesTarget(bound)) {
          return refused(`The bound connection ${chosenBinding.connectionId} does not provide ${args.provider}.${args.resource}.`)
        }
        selected = bound
        source = "binding"
      } else {
        const wfBindings = state.workflowResourceBindings.filter(
          (row) => row.workflow === workflowName && row.provider === args.provider && row.type === args.resource,
        )
        const uniqueConnections = [...new Set(wfBindings.map((row) => row.connection))]
        if (uniqueConnections.length > 1) {
          return refused(`Workflow ${workflowName} binds multiple connections for ${args.provider}.${args.resource}; pass a connector override.`)
        }
        if (uniqueConnections.length === 1) {
          const connectionId = uniqueConnections[0]!
          const bound = snapshot.activeConnections.find((entry) => entry.connectionId === connectionId)
          if (bound === undefined) {
            return refused(`The bound connection ${connectionId} for workflow ${workflowName} is no longer connected.`)
          }
          if (!providesTarget(bound)) {
            return refused(`The bound connection ${connectionId} does not provide ${args.provider}.${args.resource}.`)
          }
          selected = bound
          source = "binding"
        }
      }
    }

    // Precedence 3: Organization's default connector for `<resource-provider>`.
    if (selected === null) {
      const providerDefault = snapshot.defaults[args.provider]
      const defaultMatch = providerDefault === undefined
        ? undefined
        : snapshot.activeConnections.find(
            (entry) => entry.connectionId === providerDefault.connectionId && providesTarget(entry),
          )
      const fallback = defaultMatch ?? snapshot.activeConnections.find(providesTarget)
      if (fallback === undefined) {
        return refused(`No connected connector provides ${args.provider}.${args.resource} for this organization.`)
      }
      selected = fallback
      source = "default"
    }

    const resolvedMeta: ResolvedConnection = {
      ref: selected.ref,
      connector: selected.connector.identity.system,
      id: selected.id,
      mount: selected.connector.mount,
      connectionId: selected.connectionId,
      source,
    }

    if (!selected.schemaAvailable) {
      return {
        status: "refused",
        reason: `Connector ${selected.connector.identity.system} does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.`,
        connection: resolvedMeta,
      }
    }

    const providerSchema = selected.providers.find((entry) => entry.provider === args.provider)
    const resourceType = providerSchema?.resourceTypes.find((rt) => rt.name === args.resource)
    if (resourceType === undefined) {
      return {
        status: "refused",
        reason: `Connector ${selected.connector.identity.system} does not provide ${args.provider}.${args.resource}.`,
        connection: resolvedMeta,
      }
    }

    const actionDeclared =
      STANDARD_CRUD_ACTIONS.has(args.action) || resourceType.operations.some((op) => op.name === args.action)
    if (!actionDeclared) {
      return {
        status: "refused",
        reason: `${args.provider}.${args.resource} has no action ${args.action} on ${selected.connector.identity.system}.`,
        connection: resolvedMeta,
      }
    }

    const address: ConnectionAddress = {
      connector: selected.connector,
      componentConnection: selected.componentConnection,
    }
    const target = await resourceFunctionOf({
      findAddress: () => Promise.resolve(Option.some(address)),
      components: input.components,
      module: resourceType.module,
      function: args.action,
      args: args.args,
    })
    if (target.status === "refused") {
      return { status: "refused", reason: target.reason, connection: resolvedMeta }
    }

    const reply = await ctx.runAction(target.reference, {
      ...target.args,
      connection: target.address.componentConnection,
      caller: { holder: who.caller.holder, organization },
    })
    if (isRecord(reply) && reply["status"] === "refused" && typeof reply["reason"] === "string") {
      return { status: "refused", reason: reply["reason"], connection: resolvedMeta }
    }
    return { status: "answered", connection: resolvedMeta, result: reply }
  }

  const discoverAction = async (ctx: GenericActionCtx<GenericDataModel>): Promise<DiscoverResult> => {
    const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: true })
    if (who.status !== "allowed") return refused(who.reason)
    const state = await readCliStateInAction(ctx)
    return await discoverWithCaller(ctx, who.caller, state)
  }

  /** Resolves a disconnect target (`<connector>.<id>` or `<mount>:<componentConnection>`) in an action. */
  const resolveDisconnectTarget = async (
    ctx: { readonly runQuery: (ref: any, args: any) => Promise<any> },
    specifier: string,
  ): Promise<{ readonly address: ConnectionAddress; readonly connectionId: string; readonly ref: string } | null> => {
    const state = await readCliStateInAction(ctx)
    const snapshot = await readCatalogSnapshot(ctx, state)
    const match = resolveActiveConnection(snapshot, specifier)
    if (match === null) return null
    return {
      address: { connector: match.connector, componentConnection: match.componentConnection },
      connectionId: match.connectionId,
      ref: match.ref,
    }
  }

  /** Cleans up stored alias and default rows when a connection is disconnected. */
  const forgetConnectionMetadata = async (
    ctx: { readonly runMutation: (ref: any, args: any) => Promise<any> },
    connectionId: string,
  ): Promise<void> => {
    try {
      await ctx.runMutation(internalRef("_deleteConnectionAlias"), { connectionId })
    } catch {
      // Fail-soft on older deployments that have not added connectorCliTables yet.
    }
  }

  const ownerMutationContext = async (ctx: GenericMutationCtx<GenericDataModel>) => {
    const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: false })
    if (who.status !== "allowed") return refused(who.reason)
    if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused(NOT_AN_OWNER)
    return { owner: who.caller }
  }

  const functions = {
    /**
     * Dynamic schema & connection discovery: returns installed connectors, their live `connection.schema` (falling back
     * to `connection.types` on pre-0.12.0 connectors), active connections (`<connector>.<id>`), effective default per
     * `<resource-provider>`, and visible bindings. Readable by organization members/owners and verified CI jobs.
     */
    discover: queryGeneric({
      args: {},
      returns: discoverResultValidator,
      handler: async (ctx: GenericQueryCtx<GenericDataModel>): Promise<DiscoverResult> => {
        const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: true })
        if (who.status !== "allowed") return refused(who.reason)
        const state = await readCliStateFromDb(ctx.db, organization)
        return await discoverWithCaller(ctx, who.caller, state)
      },
    }),

    /**
     * Connects an account for `<connector>` under an optional `<id>` (`<connector>.<id>`, defaulting to `"default"`).
     * If `<connector>` is not installed on the organization yet, automatically initiates installing
     * `jive-connector-<connector>` through `dependencies:add` and returns `{ status: "installing", ... }`.
     * Strictly restricted to organization owners — never members or CI OIDC callers.
     */
    connect: actionGeneric({
      args: {
        connector: v.string(),
        id: v.optional(v.string()),
        inputs: v.optional(v.record(v.string(), v.string())),
        requested: v.optional(v.array(requestedResourceValidator)),
        blob: v.optional(v.string()),
        reach: v.optional(v.array(v.string())),
      },
      returns: connectResultValidator,
      handler: async (ctx, args): Promise<ConnectResult> => {
        const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: false })
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused(NOT_AN_OWNER)

        const alias = args.id ?? "default"
        if (!isValidConnectionAlias(alias)) {
          return refused("Connection id must start with a letter or digit and use only letters, digits, hyphens, and underscores.")
        }

        const connector = findInstalledConnector(args.connector)
        if (connector === undefined) {
          const trimmed = args.connector.trim().toLowerCase()
          const slug = trimmed.startsWith(CONNECTOR_PACKAGE_PREFIX)
            ? trimmed.slice(CONNECTOR_PACKAGE_PREFIX.length)
            : trimmed
          if (!isValidConnectorSlug(slug)) return refused(`"${args.connector}" is not a valid connector name.`)
          return await installMissingConnector(ctx, slug)
        }

        const component = componentOf(connector.mount)
        if (component?.connection === undefined) return refused(UNAVAILABLE)
        const signInReach = signInReachOf(connector)
        if (signInReach.status === "refused") return refused(signInReach.reason)

        const state = await readCliStateInAction(ctx)
        const attached: ReadonlyArray<{ readonly connection: string }> =
          await ctx.runQuery(component.connection.forOrganization, { organization })
        const activeIds = new Set(attached.map(({ connection }) => `${connector.mount}:${connection}`))
        const existingAlias = state.aliases.find(
          (row) => row.connector === connector.identity.system && row.alias === alias && activeIds.has(row.connectionId),
        )
        if (existingAlias !== undefined) {
          return refused(
            args.id === undefined
              ? `Connection ${connector.identity.system}.default already exists; pass an explicit id to connect another account.`
              : `Connection ${connector.identity.system}.${alias} is already connected. Disconnect it first or choose a different id.`,
          )
        }

        if (attached.length > 0) {
          if (input.repositoryAccounts !== undefined) {
            await input.repositoryAccounts.reconcileSignIn(ctx, connector.mount, true)
          } else if (component.connection.activateAdditionalAccounts !== undefined) {
            try {
              await ctx.runMutation(component.connection.activateAdditionalAccounts, { organization })
            } catch {
              // Fail-soft when connector does not require or expose additional account activation.
            }
          }
        }

        const declaration = declarationOf(connector)

        // Direct credential connect path (for connectors without an interactive device-code / OAuth flow).
        if (args.blob !== undefined) {
          if (declaration !== null && declaration.steps[0]?.kind !== "done") {
            return refused("This connector uses interactive sign-in rather than a direct credential blob.")
          }
          if (component.connection.connect === undefined) return refused(UNAVAILABLE)
          let requested = args.requested
          if (requested === undefined || requested.length === 0) {
            if (component.connection.offers !== undefined) {
              const offers: ReadonlyArray<{ readonly provider: string; readonly resourceType: string }> =
                await ctx.runQuery(component.connection.offers, {})
              requested = offers.map(({ provider, resourceType }) => ({ provider, resourceType }))
            } else {
              const types: ReadonlyArray<{ readonly provider: string; readonly type: string }> =
                await ctx.runQuery(component.connection.types, {})
              requested = types.map(({ provider, type }) => ({ provider, resourceType: type }))
            }
          }
          const reach = args.reach && args.reach.length > 0 ? args.reach : signInReach.reach
          const connected = (await ctx.runAction(component.connection.connect, {
            organization,
            reach,
            blob: args.blob,
            requested,
          })) as { readonly status: string; readonly connection?: string; readonly account?: { readonly id: string; readonly name: string }; readonly reason?: string }
          if (connected.status !== "connected" || connected.connection === undefined || connected.account === undefined) {
            return refused(connected.reason ?? "The connector refused the sign-in.")
          }
          const connectionId = `${connector.mount}:${connected.connection}`
          await ctx.runMutation(internalRef("_recordConnectionAlias"), {
            connector: connector.identity.system,
            mount: connector.mount,
            alias,
            connectionId,
          })
          await input.repositoryAccounts?.reconcileSignIn(ctx, connector.mount, false)
          return {
            status: "connected",
            connector: connector.identity.system,
            mount: connector.mount,
            id: alias,
            ref: `${connector.identity.system}.${alias}`,
            connectionId,
            account: connected.account,
          }
        }

        // Interactive device-code sign-in path.
        if (declaration === null || component.deviceSignIn === undefined) return refused(UNAVAILABLE)
        if (declaration.steps[0]?.kind === "oauth-pkce") return refused(AWAITS_REDIRECT)
        if (declaration.steps[0]?.kind !== "device-code") {
          return refused("This connector requires credentials to connect.")
        }
        const providedInputs = args.inputs ?? {}
        if (!validInputs(declaration, providedInputs)) return refused("Enter the requested connector inputs.")

        let requested = args.requested ?? []
        if (connector.requestedResources === true && requested.length === 0 && component.connection.offers !== undefined) {
          const offers: ReadonlyArray<{ readonly provider: string; readonly resourceType: string }> =
            await ctx.runQuery(component.connection.offers, {})
          requested = offers.map(({ provider, resourceType }) => ({ provider, resourceType }))
        }
        if (connector.requestedResources === true && requested.length === 0) {
          return refused("Select at least one resource to enable.")
        }
        if (connector.requestedResources !== true && requested.length > 0) {
          return refused("This connector does not offer resource selection.")
        }

        await input.repositoryAccounts?.reconcileSignIn(ctx, connector.mount, true)
        const started = (await ctx.runAction(component.deviceSignIn.start, {
          owner: who.caller.account,
          organization,
          ...(Object.keys(providedInputs).length === 0 ? {} : { inputs: providedInputs }),
          ...(connector.requestedResources === true ? { requested } : {}),
        })) as DeviceStartReply | { readonly status: "refused"; readonly reason: string }

        if (started.status === "refused") return refused(started.reason)

        await ctx.runMutation(internalRef("_recordPendingConnect"), {
          mount: connector.mount,
          connector: connector.identity.system,
          alias,
          requestId: started.requestId,
          owner: who.caller.account,
          expiresAt: started.expiresAt,
        })

        return {
          status: "waiting",
          connector: connector.identity.system,
          mount: connector.mount,
          id: alias,
          ref: `${connector.identity.system}.${alias}`,
          requestId: started.requestId,
          step: {
            kind: "device-code",
            verificationUrl: started.verificationUrl,
            ...(started.verificationUrlComplete === undefined ? {} : { verificationUrlComplete: started.verificationUrlComplete }),
            userCode: started.userCode,
            expiresAt: started.expiresAt,
            pollAfterMs: started.pollAfterMs,
          },
        }
      },
    }),

    /**
     * Polls an in-flight device-code `connect` request and binds the chosen `<connector>.<id>` alias on completion.
     * Strictly restricted to organization owners.
     */
    pollConnect: actionGeneric({
      args: {
        connector: v.string(),
        requestId: v.string(),
        id: v.optional(v.string()),
      },
      returns: connectResultValidator,
      handler: async (ctx, args): Promise<ConnectResult> => {
        const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: false })
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") return refused(NOT_AN_OWNER)

        const connector = findInstalledConnector(args.connector)
        if (connector === undefined) return refused(UNAVAILABLE)
        const component = componentOf(connector.mount)
        const declaration = declarationOf(connector)
        if (component?.deviceSignIn === undefined || declaration === null) return refused(UNAVAILABLE)
        if (declaration.steps[0]?.kind === "oauth-pkce") return refused(AWAITS_REDIRECT)
        if (declaration.steps[0]?.kind !== "device-code") return refused(UNAVAILABLE)
        const signInReach = signInReachOf(connector)
        if (signInReach.status === "refused") return refused(signInReach.reason)

        const pending = (await ctx.runQuery(internalRef("_readPendingConnect"), {
          mount: connector.mount,
          requestId: args.requestId,
        }).catch(() => null)) as { readonly alias: string; readonly owner: string } | null
        if (pending !== null && pending.owner !== who.caller.account) {
          return refused("This connect request belongs to another owner.")
        }

        const alias = pending?.alias ?? args.id ?? "default"
        if (!isValidConnectionAlias(alias)) {
          return refused("Connection id must start with a letter or digit and use only letters, digits, hyphens, and underscores.")
        }

        const result = (await ctx.runAction(component.deviceSignIn.poll, {
          owner: who.caller.account,
          requestId: args.requestId,
          organization,
          uses: [{ organization, reach: signInReach.reach }],
        })) as DevicePollReply

        switch (result.status) {
          case "pending": {
            const instructions = (await ctx.runQuery(component.deviceSignIn.present, {
              owner: who.caller.account,
              organization,
              requestId: args.requestId,
            })) as DeviceStartReply | null
            if (instructions?.status !== "started" || instructions.requestId !== args.requestId) {
              await ctx.runMutation(internalRef("_clearPendingConnect"), { mount: connector.mount, requestId: args.requestId }).catch(() => null)
              return refused(EXPIRED)
            }
            return {
              status: "waiting",
              connector: connector.identity.system,
              mount: connector.mount,
              id: alias,
              ref: `${connector.identity.system}.${alias}`,
              requestId: instructions.requestId,
              step: {
                kind: "device-code",
                verificationUrl: instructions.verificationUrl,
                ...(instructions.verificationUrlComplete === undefined ? {} : { verificationUrlComplete: instructions.verificationUrlComplete }),
                userCode: instructions.userCode,
                expiresAt: instructions.expiresAt,
                pollAfterMs: result.pollAfterMs,
              },
            }
          }
          case "connected": {
            if (result.connectionId === undefined) return refused(UNAVAILABLE)
            const connectionId = `${connector.mount}:${result.connectionId}`
            await ctx.runMutation(internalRef("_recordConnectionAlias"), {
              connector: connector.identity.system,
              mount: connector.mount,
              alias,
              connectionId,
            })
            await ctx.runMutation(internalRef("_clearPendingConnect"), { mount: connector.mount, requestId: args.requestId }).catch(() => null)
            await input.repositoryAccounts?.reconcileSignIn(ctx, connector.mount, false)
            const attached: ReadonlyArray<{ readonly connection: string; readonly account: { readonly id: string; readonly name: string } }> =
              await ctx.runQuery(component.connection.forOrganization, { organization })
            const matchedAccount = attached.find((entry) => entry.connection === result.connectionId)?.account
            return {
              status: "connected",
              connector: connector.identity.system,
              mount: connector.mount,
              id: alias,
              ref: `${connector.identity.system}.${alias}`,
              connectionId,
              account: matchedAccount ?? { id: result.account, name: result.account },
            }
          }
          case "expired":
            await ctx.runMutation(internalRef("_clearPendingConnect"), { mount: connector.mount, requestId: args.requestId }).catch(() => null)
            return refused(EXPIRED)
          case "denied":
          case "refused":
            await ctx.runMutation(internalRef("_clearPendingConnect"), { mount: connector.mount, requestId: args.requestId }).catch(() => null)
            return refused(result.reason)
        }
      },
    }),

    /**
     * Generic `on <resource-provider>.<resource> <action>` dispatch: resolves the target connection using settled
     * precedence (explicit `--connector <connector>.<id>` > org repo/workflow binding > org default for provider),
     * resolves `<module>.<action>` from the connector's live `connection.schema`, and invokes it under the caller's
     * verified holder (`account:<account>`, `repository:<repoId>`, or `ci-job:<repoId>`).
     */
    on: actionGeneric({
      args: {
        provider: v.string(),
        resource: v.string(),
        action: v.string(),
        connector: v.optional(v.string()),
        workflow: v.optional(v.string()),
        args: v.optional(v.any()),
      },
      returns: onResultValidator,
      handler: dispatchOn,
    }),

    /** Owner-only: configures the organization's default connection (`<connector>.<id>` or `<mount>:<id>`) for `<provider>`. */
    setProviderDefault: mutationGeneric({
      args: { provider: v.string(), connection: v.string() },
      returns: v.union(
        v.object({ status: v.literal("updated"), provider: v.string(), ref: v.string(), connectionId: v.string() }),
        v.object({ status: v.literal("refused"), reason: v.string() }),
      ),
      handler: async (ctx, args) => {
        const auth = await ownerMutationContext(ctx)
        if ("status" in auth) return auth
        if (!isValidProviderName(args.provider)) return refused("Expected a valid resource provider name.")
        const state = await readCliStateFromDb(ctx.db, organization)
        const snapshot = await readCatalogSnapshot(ctx, state)
        const target = resolveActiveConnection(snapshot, args.connection)
        if (target === null) return refused(`Connection ${args.connection} is not an active connection of this organization.`)
        if (!target.types.some((t) => t.provider === args.provider)) {
          return refused(`Connection ${args.connection} does not implement provider ${args.provider}.`)
        }
        const existing = await (ctx.db as any)
          .query("connectorProviderDefaults")
          .withIndex("by_org_provider", (q: any) => q.eq("organization", organization).eq("provider", args.provider))
          .unique()
        const doc = { organization, provider: args.provider, connectionId: target.connectionId, updatedAt: Date.now() }
        if (existing === null) await (ctx.db as any).insert("connectorProviderDefaults", doc)
        else await (ctx.db as any).patch(existing._id, { connectionId: target.connectionId, updatedAt: doc.updatedAt })
        return { status: "updated" as const, provider: args.provider, ref: target.ref, connectionId: target.connectionId }
      },
    }),

    /** Owner-only: clears an explicit default for `<provider>`, reverting to the first connected connector implementing it. */
    clearProviderDefault: mutationGeneric({
      args: { provider: v.string() },
      returns: v.union(
        v.object({ status: v.literal("cleared"), provider: v.string() }),
        v.object({ status: v.literal("refused"), reason: v.string() }),
      ),
      handler: async (ctx, args) => {
        const auth = await ownerMutationContext(ctx)
        if ("status" in auth) return auth
        if (!isValidProviderName(args.provider)) return refused("Expected a valid resource provider name.")
        const existing = await (ctx.db as any)
          .query("connectorProviderDefaults")
          .withIndex("by_org_provider", (q: any) => q.eq("organization", organization).eq("provider", args.provider))
          .unique()
        if (existing !== null) await (ctx.db as any).delete(existing._id)
        return { status: "cleared" as const, provider: args.provider }
      },
    }),

    /** Owner-only: declares a generic binding mapping a repository or workflow + `<provider>` (optional `<resource>`) to a connection. */
    setBinding: mutationGeneric({
      args: {
        scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
        scopeId: v.string(),
        provider: v.string(),
        resource: v.optional(v.string()),
        connection: v.string(),
      },
      returns: v.union(
        v.object({
          status: v.literal("bound"),
          scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
          scopeId: v.string(),
          provider: v.string(),
          resource: v.optional(v.string()),
          ref: v.string(),
          connectionId: v.string(),
        }),
        v.object({ status: v.literal("refused"), reason: v.string() }),
      ),
      handler: async (ctx, args) => {
        const auth = await ownerMutationContext(ctx)
        if ("status" in auth) return auth
        if (args.scopeId.trim().length === 0 || args.scopeId.length > 200) return refused("Expected a valid repository or workflow identifier.")
        if (!isValidProviderName(args.provider)) return refused("Expected a valid resource provider name.")
        if (args.resource !== undefined && !isValidResourceName(args.resource)) return refused("Expected a valid resource name.")
        const state = await readCliStateFromDb(ctx.db, organization)
        const snapshot = await readCatalogSnapshot(ctx, state)
        const target = resolveActiveConnection(snapshot, args.connection)
        if (target === null) return refused(`Connection ${args.connection} is not an active connection of this organization.`)
        const matches = args.resource === undefined
          ? target.types.some((t) => t.provider === args.provider)
          : target.types.some((t) => t.provider === args.provider && t.type === args.resource)
        if (!matches) {
          return refused(
            args.resource === undefined
              ? `Connection ${args.connection} does not implement provider ${args.provider}.`
              : `Connection ${args.connection} does not provide ${args.provider}.${args.resource}.`,
          )
        }
        const rows = (await (ctx.db as any)
          .query("connectorRepositoryBindings")
          .withIndex("by_org_scope_provider", (q: any) =>
            q.eq("organization", organization).eq("scopeKind", args.scopeKind).eq("scopeId", args.scopeId).eq("provider", args.provider),
          )
          .collect()) as Array<any>
        const existing = rows.find((row) => row.resource === args.resource)
        const doc = {
          organization,
          scopeKind: args.scopeKind,
          scopeId: args.scopeId,
          provider: args.provider,
          ...(args.resource === undefined ? {} : { resource: args.resource }),
          connectionId: target.connectionId,
          updatedAt: Date.now(),
        }
        if (existing === undefined) await (ctx.db as any).insert("connectorRepositoryBindings", doc)
        else await (ctx.db as any).patch(existing._id, { connectionId: target.connectionId, updatedAt: doc.updatedAt })
        return {
          status: "bound" as const,
          scopeKind: args.scopeKind,
          scopeId: args.scopeId,
          provider: args.provider,
          ...(args.resource === undefined ? {} : { resource: args.resource }),
          ref: target.ref,
          connectionId: target.connectionId,
        }
      },
    }),

    /** Owner-only: removes a repository or workflow binding for `<provider>` (and optional `<resource>`). */
    removeBinding: mutationGeneric({
      args: {
        scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
        scopeId: v.string(),
        provider: v.string(),
        resource: v.optional(v.string()),
      },
      returns: v.union(
        v.object({ status: v.literal("removed") }),
        v.object({ status: v.literal("refused"), reason: v.string() }),
      ),
      handler: async (ctx, args) => {
        const auth = await ownerMutationContext(ctx)
        if ("status" in auth) return auth
        const rows = (await (ctx.db as any)
          .query("connectorRepositoryBindings")
          .withIndex("by_org_scope_provider", (q: any) =>
            q.eq("organization", organization).eq("scopeKind", args.scopeKind).eq("scopeId", args.scopeId).eq("provider", args.provider),
          )
          .collect()) as Array<any>
        const existing = rows.find((row) => row.resource === args.resource)
        if (existing !== undefined) await (ctx.db as any).delete(existing._id)
        return { status: "removed" as const }
      },
    }),

    // Internal storage helpers called only by actions in this module. Never public.

    _cliState: internalQueryGeneric({
      args: {},
      handler: async (ctx) => await readCliStateFromDb(ctx.db, organization),
    }),

    _recordConnectionAlias: internalMutationGeneric({
      args: { connector: v.string(), mount: v.string(), alias: v.string(), connectionId: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const db = ctx.db as any
        const byAlias = await db
          .query("connectorConnectionAliases")
          .withIndex("by_org_connector_alias", (q: any) =>
            q.eq("organization", organization).eq("connector", args.connector).eq("alias", args.alias),
          )
          .unique()
        const byConnection = await db
          .query("connectorConnectionAliases")
          .withIndex("by_org_connection", (q: any) =>
            q.eq("organization", organization).eq("connectionId", args.connectionId),
          )
          .unique()
        if (byConnection !== null && (byAlias === null || byConnection._id !== byAlias._id)) {
          await db.delete(byConnection._id)
        }
        const doc = {
          organization,
          connector: args.connector,
          mount: args.mount,
          alias: args.alias,
          connectionId: args.connectionId,
          createdAt: Date.now(),
        }
        if (byAlias === null) await db.insert("connectorConnectionAliases", doc)
        else await db.patch(byAlias._id, { mount: args.mount, connectionId: args.connectionId, createdAt: doc.createdAt })
        return null
      },
    }),

    _deleteConnectionAlias: internalMutationGeneric({
      args: { connectionId: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const db = ctx.db as any
        const aliases = (await db
          .query("connectorConnectionAliases")
          .withIndex("by_org_connection", (q: any) =>
            q.eq("organization", organization).eq("connectionId", args.connectionId),
          )
          .collect()) as Array<any>
        for (const row of aliases) await db.delete(row._id)
        const defaults = (await db
          .query("connectorProviderDefaults")
          .withIndex("by_org_connection", (q: any) =>
            q.eq("organization", organization).eq("connectionId", args.connectionId),
          )
          .collect()) as Array<any>
        for (const row of defaults) await db.delete(row._id)
        return null
      },
    }),

    _recordPendingConnect: internalMutationGeneric({
      args: {
        mount: v.string(),
        connector: v.string(),
        alias: v.string(),
        requestId: v.string(),
        owner: v.string(),
        expiresAt: v.number(),
      },
      returns: v.null(),
      handler: async (ctx, args) => {
        const db = ctx.db as any
        const existing = await db
          .query("connectorPendingConnects")
          .withIndex("by_org_request", (q: any) =>
            q.eq("organization", organization).eq("mount", args.mount).eq("requestId", args.requestId),
          )
          .unique()
        const doc = { organization, ...args }
        if (existing === null) await db.insert("connectorPendingConnects", doc)
        else await db.patch(existing._id, doc)
        return null
      },
    }),

    _readPendingConnect: internalQueryGeneric({
      args: { mount: v.string(), requestId: v.string() },
      handler: async (ctx, args) => {
        const db = ctx.db as any
        const row = await db
          .query("connectorPendingConnects")
          .withIndex("by_org_request", (q: any) =>
            q.eq("organization", organization).eq("mount", args.mount).eq("requestId", args.requestId),
          )
          .unique()
        return row === null ? null : { alias: row.alias as string, owner: row.owner as string }
      },
    }),

    _clearPendingConnect: internalMutationGeneric({
      args: { mount: v.string(), requestId: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        const db = ctx.db as any
        const row = await db
          .query("connectorPendingConnects")
          .withIndex("by_org_request", (q: any) =>
            q.eq("organization", organization).eq("mount", args.mount).eq("requestId", args.requestId),
          )
          .unique()
        if (row !== null) await db.delete(row._id)
        return null
      },
    }),
  }

  return {
    functions,
    discoverAction,
    dispatchOn,
    resolveDisconnectTarget,
    forgetConnectionMetadata,
    ciPaths: {
      discover: CI_DISCOVER_PATH,
      on: CI_ON_PATH,
    },
  }
}
