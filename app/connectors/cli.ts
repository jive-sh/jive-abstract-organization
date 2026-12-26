import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type Auth,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type QueryBuilder,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { Array, Option, Record, Schema } from "effect"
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
  discoveredConnectorValidator, providerDefaultValidator, readCatalog, requestedResourceValidator, type ActiveConnection,
} from "./catalog"
import { CliState, findNamed, readCliState, readStoredCliState, type CliModel } from "./cli-state"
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
} from "./cli-tables"
import { declarationOf, validInputs } from "./connect-declaration"
import type { ConnectionAddress, InstalledConnector, InventoryReader } from "./inventory"
import type { RepositoryAccounts } from "./repository-accounts"
import { signInReachOf } from "./reach"
import { resourceFunctionOf } from "./resource-function"

const query: QueryBuilder<CliModel, "public"> = queryGeneric
const internalQuery: QueryBuilder<CliModel, "internal"> = internalQueryGeneric

const STANDARD_CRUD_ACTIONS: ReadonlySet<string> = new Set(["create", "get", "list", "update", "remove"])
const CONNECTOR_PACKAGE_PREFIX = "jive-connector-"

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

export const cliCallerOf = async (
  ctx: { readonly auth: Auth },
  input: {
    readonly organization: string
    readonly pipelineIdentities: ReadonlyArray<PipelineIdentity>
    readonly allowNarrowCiJob: boolean
  },
): Promise<CliCallerAnswer> => {
  const maybeIdentity = Option.fromNullOr(await ctx.auth.getUserIdentity())
  const expected = {
    organization: input.organization,
    maybeGithubOwnerId: githubOwnerIdOfServer(),
    now: Date.now(),
    pipelineIdentities: input.pipelineIdentities,
  }
  const primary = callerOf(maybeIdentity, expected)
  if (primary.status === "allowed" || !input.allowNarrowCiJob || Option.isNone(maybeIdentity)) return primary
  const narrow = pipelineCiJobOf(maybeIdentity, expected)
  if (narrow.status !== "allowed") return narrow
  return { status: "allowed", caller: { kind: "ci-job", holder: ciJobHolder(narrow.job), job: narrow.job } }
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

  /** The installed connector a person names: by its system, its package, or its mount. */
  const findConnector = (name: string): Option.Option<InstalledConnector> => {
    const trimmed = name.trim()
    const lower = trimmed.toLowerCase()
    const system = lower.startsWith(CONNECTOR_PACKAGE_PREFIX) ? lower.slice(CONNECTOR_PACKAGE_PREFIX.length) : lower
    return Array.findFirst(input.installed, ({ mount, identity }) => identity.system.toLowerCase() === system || mount === trimmed)
  }

  const discoverFor = async (ctx: InventoryReader, caller: CliCaller, state: CliState): Promise<DiscoverResult> => {
    const { connectors, active, defaults } = await readCatalog(ctx, input, state)
    /** A CI job is told only what its own repository is bound to. */
    const mayRead = ({ scopeKind, scopeId }: CliState["bindings"][number]): boolean => {
      if (caller.kind === "person") return true
      const { id, owner, name } = caller.job.repository
      return scopeKind === "repository" && (scopeId === id || scopeId.toLowerCase() === `${owner}/${name}`.toLowerCase())
    }
    return {
      status: "discovered",
      organization,
      canManage: caller.kind === "person" && caller.role === "owner",
      connectors,
      defaults,
      bindings: state.bindings.filter(mayRead).flatMap(({ scopeKind, scopeId, provider, maybeResource, connectionId }) =>
        Array.fromOption(Array.findFirst(active, (one) => one.connectionId === connectionId)).map(({ ref }) => ({
          scopeKind, scopeId, provider, ...Record.getSomes({ resource: maybeResource }), ref, connectionId,
        }))),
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

    const state = await readCliState(ctx, moduleName)
    const catalog = await readCatalog(ctx, input, state)
    const providesTarget = (entry: ActiveConnection) =>
      entry.types.some((t) => t.provider === args.provider && t.type === args.resource)

    let selected: ActiveConnection | null = null
    let source: "explicit" | "binding" | "default" = "default"

    // Precedence 1: Explicit `<connector>.<id>` override when passed.
    if (args.connector !== undefined) {
      const maybeExplicit = findNamed(catalog.active, args.connector)
      if (Option.isNone(maybeExplicit)) return refused(`Connection ${args.connector} is not an active connection of this organization.`)
      if (!providesTarget(maybeExplicit.value)) {
        return refused(`Connection ${args.connector} does not provide ${args.provider}.${args.resource}.`)
      }
      selected = maybeExplicit.value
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
          (Option.isNone(row.maybeResource) || row.maybeResource.value === args.resource),
      )
      if (matches.length > 0) {
        matches.sort((a, b) => {
          const aId = a.scopeId === repo.id ? 0 : 1
          const bId = b.scopeId === repo.id ? 0 : 1
          if (aId !== bId) return aId - bId
          const aExact = Option.contains(a.maybeResource, args.resource) ? 0 : 1
          const bExact = Option.contains(b.maybeResource, args.resource) ? 0 : 1
          return aExact - bExact
        })
        const chosenBinding = matches[0]!
        const bound = catalog.active.find((entry) => entry.connectionId === chosenBinding.connectionId)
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
          catalog.active.filter(providesTarget).map((entry) => entry.connector.mount),
        )
        const pinned: Array<ActiveConnection> = []
        for (const mount of candidateMounts) {
          const resolvedComponentConnection = await input.repositoryAccounts.resolve(ctx, mount, {
            id: repo.id,
            name: `${repo.owner}/${repo.name}`,
          })
          if (resolvedComponentConnection === null) continue
          const match = catalog.active.find(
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
          (Option.isNone(row.maybeResource) || row.maybeResource.value === args.resource),
      )
      if (matches.length > 0) {
        matches.sort((a, b) => (Option.contains(a.maybeResource, args.resource) ? 0 : 1) - (Option.contains(b.maybeResource, args.resource) ? 0 : 1))
        const chosenBinding = matches[0]!
        const bound = catalog.active.find((entry) => entry.connectionId === chosenBinding.connectionId)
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
          const bound = catalog.active.find((entry) => entry.connectionId === connectionId)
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
      const providerDefault = catalog.defaults[args.provider]
      const defaultMatch = providerDefault === undefined
        ? undefined
        : catalog.active.find(
            (entry) => entry.connectionId === providerDefault.connectionId && providesTarget(entry),
          )
      const fallback = defaultMatch ?? catalog.active.find(providesTarget)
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

    if (Option.isNone(selected.maybeProviders)) {
      return {
        status: "refused",
        reason: `Connector ${selected.connector.identity.system} does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.`,
        connection: resolvedMeta,
      }
    }

    const providerSchema = selected.maybeProviders.value.find((entry) => entry.provider === args.provider)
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
    return await discoverFor(ctx, who.caller, await readCliState(ctx, moduleName))
  }

  /** The connection a person names, as one of the organization's that is attached now. */
  const findActive = async (ctx: GenericActionCtx<GenericDataModel>, specifier: string): Promise<Option.Option<ActiveConnection>> =>
    findNamed((await readCatalog(ctx, input, await readCliState(ctx, moduleName))).active, specifier)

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
    discover: query({
      args: {},
      returns: discoverResultValidator,
      handler: async (ctx): Promise<DiscoverResult> => {
        const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: true })
        if (who.status !== "allowed") return refused(who.reason)
        return await discoverFor(ctx, who.caller, await readStoredCliState(ctx.db, organization))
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

        const maybeConnector = findConnector(args.connector)
        if (Option.isNone(maybeConnector)) {
          const trimmed = args.connector.trim().toLowerCase()
          const slug = trimmed.startsWith(CONNECTOR_PACKAGE_PREFIX)
            ? trimmed.slice(CONNECTOR_PACKAGE_PREFIX.length)
            : trimmed
          if (!isValidConnectorSlug(slug)) return refused(`"${args.connector}" is not a valid connector name.`)
          return await installMissingConnector(ctx, slug)
        }

        const connector = maybeConnector.value
        const component = componentOf(connector.mount)
        if (component?.connection === undefined) return refused(UNAVAILABLE)
        const signInReach = signInReachOf(connector)
        if (signInReach.status === "refused") return refused(signInReach.reason)

        const state = await readCliState(ctx, moduleName)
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

        const maybeDeclaration = declarationOf(connector)

        // Direct credential connect path (for connectors without an interactive device-code / OAuth flow).
        if (args.blob !== undefined) {
          if (Option.exists(maybeDeclaration, ({ steps }) => steps[0]?.kind !== "done")) {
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
        if (Option.isNone(maybeDeclaration) || component.deviceSignIn === undefined) return refused(UNAVAILABLE)
        const declaration = maybeDeclaration.value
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

        const maybeConnector = findConnector(args.connector)
        if (Option.isNone(maybeConnector)) return refused(UNAVAILABLE)
        const connector = maybeConnector.value
        const component = componentOf(connector.mount)
        const maybeDeclaration = declarationOf(connector)
        if (component?.deviceSignIn === undefined || Option.isNone(maybeDeclaration)) return refused(UNAVAILABLE)
        const declaration = maybeDeclaration.value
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
        const maybeTarget = findNamed((await readCatalog(ctx, input, await readStoredCliState(ctx.db, organization))).active, args.connection)
        if (Option.isNone(maybeTarget)) return refused(`Connection ${args.connection} is not an active connection of this organization.`)
        const target = maybeTarget.value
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
        const maybeTarget = findNamed((await readCatalog(ctx, input, await readStoredCliState(ctx.db, organization))).active, args.connection)
        if (Option.isNone(maybeTarget)) return refused(`Connection ${args.connection} is not an active connection of this organization.`)
        const target = maybeTarget.value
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

    _cliState: internalQuery({
      args: {},
      handler: async (ctx) => Schema.encodeSync(CliState)(await readStoredCliState(ctx.db, organization)),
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
    findActive,
    forgetConnectionMetadata,
    ciPaths: {
      discover: CI_DISCOVER_PATH,
      on: CI_ON_PATH,
    },
  }
}
