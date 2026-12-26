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
  type QueryBuilder,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { Array, Option, Record, Schema } from "effect"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import {
  discoveredConnectorValidator, providerDefaultValidator, readCatalog, requestedResourceValidator, type ActiveConnection,
} from "./catalog"
import { cliCallerOf, type CliCaller } from "./cli-caller"
import { CliState, findNamed, readCliState, readStoredCliState, type CliModel } from "./cli-state"
import {
  CI_DISCOVER_PATH,
  CI_ON_PATH,
  isValidConnectionAlias,
  isValidConnectorSlug,
  isValidProviderName,
  isValidResourceName,
} from "./cli-tables"
import { declarationOf, validInputs } from "./connect-declaration"
import type { InstalledConnector, InventoryReader } from "./inventory"
import { installMissing, type InstallConnector } from "./missing-connector"
import { dispatchOnOf, onResultValidator, type OnResult } from "./on"
import type { RepositoryAccounts } from "./repository-accounts"
import { signInReachOf } from "./reach"

const query: QueryBuilder<CliModel, "public"> = queryGeneric
const internalQuery: QueryBuilder<CliModel, "internal"> = internalQueryGeneric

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

export const cliFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  /** The Convex module that exports these functions, for references to its internal ones. */
  readonly module: string
  readonly dependenciesModule: string
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>
  readonly maybeInstallConnector: Option.Option<InstallConnector>
}) => {
  const { organization, module, dependenciesModule, maybeRepositoryAccounts, maybeInstallConnector } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const internalRef = (name: string) => makeFunctionReference<any>(`${module}:${name}`) as any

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

  const dispatchOn = dispatchOnOf(input)

  const discoverAction = async (ctx: GenericActionCtx<GenericDataModel>): Promise<DiscoverResult> => {
    const who = await cliCallerOf(ctx, { organization, pipelineIdentities, allowNarrowCiJob: true })
    if (who.status !== "allowed") return refused(who.reason)
    return await discoverFor(ctx, who.caller, await readCliState(ctx, module))
  }

  /** The connection a person names, as one of the organization's that is attached now. */
  const findActive = async (ctx: GenericActionCtx<GenericDataModel>, specifier: string): Promise<Option.Option<ActiveConnection>> =>
    findNamed((await readCatalog(ctx, input, await readCliState(ctx, module))).active, specifier)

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
          return await installMissing(ctx, { connector: slug, package: `${CONNECTOR_PACKAGE_PREFIX}${slug}`, maybeInstallConnector, dependenciesModule })
        }

        const connector = maybeConnector.value
        const component = componentOf(connector.mount)
        if (component?.connection === undefined) return refused(UNAVAILABLE)
        const signInReach = signInReachOf(connector)
        if (signInReach.status === "refused") return refused(signInReach.reason)

        const state = await readCliState(ctx, module)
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
          if (Option.isSome(maybeRepositoryAccounts)) {
            await maybeRepositoryAccounts.value.reconcileSignIn(ctx, connector.mount, true)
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
          if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, connector.mount, false)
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

        if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, connector.mount, true)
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
            if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, connector.mount, false)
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
      handler: async (ctx, { provider, resource, action, connector, workflow, args }): Promise<OnResult> => await dispatchOn(ctx, {
        provider, resource, action, maybeConnector: Option.fromUndefinedOr(connector), maybeWorkflow: Option.fromUndefinedOr(workflow), args,
      }),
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
