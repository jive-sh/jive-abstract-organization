import { enabledAccount } from "../named-resources/account"
import type { FunctionReference } from "convex/server"
import type { ActivityModelBinding, BoundResource } from "@jive-sh/workflow-platform"
import { v, type Infer } from "convex/values"
import type { ConnectorIdentity } from "jive-abstract-connector"
import type { GitHostPipelineIdentity } from "jive-abstract-resource-provider-git-host"

/**
 * One connector the organization installs: the name its component is mounted under, and the connector package's own
 * identity (`githubIdentity`): the system it connects to, its name, and how a person signs in to it.
 */
export interface InstalledConnector {
  readonly mount: string
  /** A git host connector's identity also says how its pipelines' tokens look (`pipelineIdentity`), which the CI gate trusts. */
  readonly identity: ConnectorIdentity & { readonly pipelineIdentity?: GitHostPipelineIdentity }
  /** The mounted component implements the requested-resource sign-in and offers APIs. */
  readonly requestedResources?: true
  /** The mounted component checks the workflow grant and exact model in its capacity query. */
  readonly modelGroups?: true
  /**
   * The connectors this one replaces, which the organization still installs until their connections have moved here:
   * each one's mount, and the resource types (this connector's own names) its sign-in already covers. The deploy moves
   * each of their connections here without opening its credential (`connectionMovePlan`).
   */
  readonly movesFrom?: ReadonlyArray<ConnectionMoveSource>
}

/** A resource type of one provider, as a connector's offers and a connection's resources name it. */
export interface ProvidedResource {
  readonly provider: string
  readonly resourceType: string
}

/** One connector a connector replaces, and what that connector's sign-in covers of the new one's resource types. */
export interface ConnectionMoveSource {
  readonly mount: string
  readonly covers: ReadonlyArray<ProvidedResource>
}

/**
 * One connection of one of the organization's own connectors, with what its connector provides: what a workflow's
 * resource may be bound to. `connection` is `<mount>:<the component's connection id>`, the form Jive's server used.
 * It names an account and holds no credential.
 */
export const connectionValidator = v.object({
  connection: v.string(),
  system: v.string(),
  types: v.array(v.object({ provider: v.string(), type: v.string() })),
})
export type Connection = Infer<typeof connectionValidator>

/** One grant on a connector, as its `connection.allow` takes it. */
export interface ConnectorGrant {
  readonly resourceType: string
  readonly instance: string
  readonly permission: string
  readonly immutableId?: string
}

/** What the inventory calls on a connector component: its public `connection.types`, `connection.forOrganization` and `connection.allow`. */
interface ConnectionModule {
  readonly types: FunctionReference<"query", "public", Record<string, never>, ReadonlyArray<{ readonly provider: string; readonly type: string }>>
  readonly forOrganization: FunctionReference<"query", "public", { organization: string }, ReadonlyArray<{ readonly connection: string }>>
  readonly allow: FunctionReference<"mutation", "public", { connection: string; organization: string; holder: string; grants: ReadonlyArray<ConnectorGrant> }, null>
}

/** A query's or mutation's `runQuery`, the only thing the inventory reads through. */
export interface InventoryReader {
  runQuery(reference: FunctionReference<"query", "public", any, any>, args: any): Promise<any>
}

/** A mutation's `runMutation`, which the inventory writes grants through. */
export interface InventoryWriter {
  runMutation(reference: FunctionReference<"mutation", "public", any, any>, args: any): Promise<any>
}

/** A connection id read into its mount and the component's own id, or null when it names no installed connector. */
export interface ConnectionAddress {
  readonly connector: InstalledConnector
  readonly componentConnection: string
}

/**
 * The organization's connections, read from its own connector components every time, so a connection made or ended
 * since the last deploy is what a binding sees at once. `organization` is the name every connector keeps this
 * organization's connections under: the one tenant of this server's components.
 */
export class ConnectorInventory {
  constructor(
    private readonly input: {
      readonly organization: string
      readonly installed: ReadonlyArray<InstalledConnector>
      readonly components: Readonly<Record<string, object>>
    },
  ) {}

  private moduleOf(mount: string): ConnectionModule {
    const component = this.input.components[mount] as { readonly connection?: ConnectionModule } | undefined
    if (component?.connection === undefined) throw new Error(`the connector ${mount} has no component; convex.config.ts installs it with installConnectors`)
    return component.connection
  }

  /** Where a connection id points, or null for an id of no installed connector. */
  addressOf(connection: string): ConnectionAddress | null {
    const separator = connection.indexOf(":")
    if (separator <= 0 || separator === connection.length - 1) return null
    const connector = this.input.installed.find(({ mount }) => mount === connection.slice(0, separator))
    return connector === undefined ? null : { connector, componentConnection: connection.slice(separator + 1) }
  }

  private async ofConnector(ctx: InventoryReader, connector: InstalledConnector): Promise<ReadonlyArray<Connection>> {
    const module = this.moduleOf(connector.mount)
    const [types, attached] = await Promise.all([
      ctx.runQuery(module.types, {}) as Promise<ReadonlyArray<{ readonly provider: string; readonly type: string }>>,
      ctx.runQuery(module.forOrganization, { organization: this.input.organization }) as Promise<ReadonlyArray<{ readonly connection: string }>>,
    ])
    const declared = types.map(({ provider, type }) => ({ provider, type }))
    return attached.map(({ connection }) => ({ connection: `${connector.mount}:${connection}`, system: connector.identity.system, types: declared }))
  }

  /** The installed connectors that implement `provider` (`compute`), whether or not they hold a connection yet. */
  async providing(ctx: InventoryReader, provider: string): Promise<ReadonlyArray<InstalledConnector>> {
    const types = await Promise.all(this.input.installed.map((connector) => ctx.runQuery(this.moduleOf(connector.mount).types, {}) as Promise<ReadonlyArray<{ readonly provider: string }>>))
    return this.input.installed.filter((_connector, index) => types[index]!.some((type) => type.provider === provider))
  }

  /** Every connection of every installed connector. */
  async connections(ctx: InventoryReader): Promise<ReadonlyArray<Connection>> {
    return (await Promise.all(this.input.installed.map((connector) => this.ofConnector(ctx, connector)))).flat()
  }

  /**
   * Makes `grants` the only ones `holder` has on `connection`, one of the organization's connections (`<mount>:<id>`);
   * an empty list takes them all away. The connector refuses a type, permission or instance it doesn't have.
   */
  async allow(ctx: InventoryWriter, input: { readonly connection: string; readonly holder: string; readonly grants: ReadonlyArray<ConnectorGrant> }): Promise<void> {
    const address = this.addressOf(input.connection)
    if (address === null) throw new Error(`${input.connection} is no connection of an installed connector`)
    await ctx.runMutation(this.moduleOf(address.connector.mount).allow, {
      connection: address.componentConnection,
      organization: this.input.organization,
      holder: input.holder,
      grants: input.grants.map(({ resourceType, instance, permission, immutableId }) => ({
        resourceType, instance, permission, ...(immutableId === undefined ? {} : { immutableId }),
      })),
    })
  }

  /** Capacity reported by the bound inference connector for this installed instance and workflow grant. */
  async inferenceAvailable(ctx: InventoryReader, bound: { connection: string; instance: string }, holder: string): Promise<boolean> {
    const address = this.addressOf(bound.connection)
    if (address === null) return false
    const component = this.input.components[address.connector.mount] as {
      inference: { capacity: FunctionReference<"query", "public", any, { available: boolean }> }
    }
    const capacity = await ctx.runQuery(component.inference.capacity, {
      connection: address.componentConnection, caller: { organization: this.input.organization, holder }, id: bound.instance,
    })
    return capacity?.available === true
  }

  /** Only an authorized reading can name a connector. Never forward the connector's raw response. */
  async modelCapacity(ctx: InventoryReader, binding: BoundResource, holder: string, model: string): Promise<ActivityModelBinding | undefined> {
    const address = this.addressOf(binding.connection)
    if (!address?.connector.modelGroups || !binding.instance || binding.instance === "*") return
    const { mount, identity } = address.connector
    if (this.input.installed.filter((one) => one.mount === mount).length !== 1) return
    const module = binding.provider === "classifier" ? "classifiers" : "inference"
    const component = this.input.components[mount] as Record<string, {
      capacity: FunctionReference<"query", "public", {
        connection: string; caller: { organization: string; holder: string }; id: string; model: string
      }, Pick<ActivityModelBinding, "available" | "windows" | "plan"> | null>
    }>
    const reading: Pick<ActivityModelBinding, "available" | "windows" | "plan"> | null = await ctx.runQuery(component[module]!.capacity, {
      connection: address.componentConnection, caller: { organization: this.input.organization, holder }, id: binding.instance, model,
    })
    if (!reading || typeof reading.available !== "boolean") return
    const windows = reading.windows?.map(({ window, remainingPercent, resetsAt }) => ({
      window, remainingPercent: typeof remainingPercent === "number" && remainingPercent >= 0 && remainingPercent <= 100 ? remainingPercent : null,
      ...(typeof resetsAt === "number" ? { resetsAt } : {}),
    })) ?? null
    return { icon: identity.system, connector: identity.name, available: reading.available, windows, ...(typeof reading.plan === "string" ? { plan: reading.plan } : {}) }
  }

  /** Check the enabled account as well as the component's catalog before handing out compute capabilities. */
  async computeConnection(ctx: InventoryReader, connection: string, type: string) {
    const address = this.addressOf(connection)
    if (!address || !/^[^:\s\p{Cc}\p{Cf}]+:[^:\s\p{Cc}\p{Cf}]+$/u.test(connection)) return null
    const { mount } = address.connector
    if (this.input.installed.filter((one) => one.mount === mount).length !== 1) return null
    const component = this.input.components[mount] as { connection: ConnectionModule } | undefined
    if (!component?.connection) return null
    const types = await ctx.runQuery(component.connection.types, {}) as Array<{ provider: string; type: string; permissions: string[] }>
    const offered = types.filter((one) => one.type === type)
    if (offered.length !== 1 || offered[0]?.provider !== "compute" || !Array.isArray(offered[0].permissions)) return null
    if (type === "worker" && !offered[0].permissions.includes("run")) return null
    const attached = await ctx.runQuery(component.connection.forOrganization, { organization: this.input.organization })
    const account = enabledAccount(attached, address.componentConnection, "compute", type)
    return account ? { mount, providerAccountId: account.account.id, permissions: offered[0].permissions } : null
  }

  /** One connection, reading only its own connector; null when it is no connection of this organization's. */
  async connection(ctx: InventoryReader, connection: string): Promise<Connection | null> {
    const address = this.addressOf(connection)
    if (address === null) return null
    return (await this.ofConnector(ctx, address.connector)).find((one) => one.connection === connection) ?? null
  }
}
