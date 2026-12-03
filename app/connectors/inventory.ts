import type { FunctionReference } from "convex/server"
import { v, type Infer } from "convex/values"
import type { ConnectorIdentity } from "jive-abstract-connector"

/**
 * One connector the organization installs: the name its component is mounted under, and the connector package's own
 * identity (`githubIdentity`): the system it connects to, its name, and how a person signs in to it.
 */
export interface InstalledConnector {
  readonly mount: string
  readonly identity: ConnectorIdentity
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

/** What the inventory calls on a connector component: its public `connection.types` and `connection.forOrganization`. */
interface ConnectionModule {
  readonly types: FunctionReference<"query", "public", Record<string, never>, ReadonlyArray<{ readonly provider: string; readonly type: string }>>
  readonly forOrganization: FunctionReference<"query", "public", { organization: string }, ReadonlyArray<{ readonly connection: string }>>
}

/** A query's or mutation's `runQuery`, the only thing the inventory reads through. */
export interface InventoryReader {
  runQuery(reference: FunctionReference<"query", "public", any, any>, args: any): Promise<any>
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

  /** One connection, reading only its own connector; null when it is no connection of this organization's. */
  async connection(ctx: InventoryReader, connection: string): Promise<Connection | null> {
    const address = this.addressOf(connection)
    if (address === null) return null
    return (await this.ofConnector(ctx, address.connector)).find((one) => one.connection === connection) ?? null
  }
}
