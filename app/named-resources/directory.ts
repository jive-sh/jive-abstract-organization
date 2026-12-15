import { internalQueryGeneric, makeFunctionReference } from "convex/server"
import { v, type Infer } from "convex/values"
import { Option } from "effect"
import { isSafeId, type ConnectionApi, type ProviderDefinition, type ResourceTypeDefinition } from "jive-abstract-connector"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { declaredRepositories } from "../git-setup/declarations"
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows"
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory"
import type { RepositoryAccounts } from "../connectors/repository-accounts"
import type { resourceRequirementWithUseValidator } from "../workflows/resources"

/**
 * Proposal. Publish an exact connection and instance, or explicitly name a workflow binding.
 * A workflow's local name never publishes it, and the workflow's permissions stay with its holder.
 * The organization supplies the repository and owner pins independently of any observation by a caller.
 */
export type NamedResourceRegistration = {
  readonly provider: string
  readonly name: string
  readonly type: string
  readonly host?: string
  readonly repository?: { readonly immutableId: string; readonly ownerImmutableId: string }
} & (
  | { readonly connection: string; readonly instance: string; readonly source?: never }
  | { readonly source: { readonly workflow: string; readonly resource: string }; readonly connection?: never; readonly instance?: never }
)

export interface ResourceDirectory {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly providers: ReadonlyArray<ProviderDefinition>
  readonly registrations: ReadonlyArray<NamedResourceRegistration>
  readonly configuration?: { readonly name: string; readonly repositories?: unknown }
  readonly repositoryAccounts?: Pick<RepositoryAccounts, "list">
}

const requirements = makeFunctionReference<"query", { workflow: string }, Array<Infer<typeof resourceRequirementWithUseValidator>>>(
  `${WORKFLOW_FUNCTIONS_MODULE}:resourceRequirements`,
)

const target = v.object({ provider: v.string(), name: v.string() })
const selection = v.object({
  target: v.optional(target),
  job: v.optional(v.object({ id: v.string(), name: v.string() })),
})
const entry = v.object({
  binding: v.object({
    ...target.fields, type: v.string(), instance: v.string(), connection: v.string(),
    repository: v.optional(v.object({ immutableId: v.string(), ownerImmutableId: v.string() })),
  }),
  mount: v.string(),
  providerAccountId: v.string(),
  host: v.optional(v.string()),
  permissions: v.array(v.string()),
})
export type Entry = Infer<typeof entry>
export type Selection = Infer<typeof selection>
export const snapshotReference = (module: string) =>
  makeFunctionReference<"query", Selection, Entry[] | null>(`${module}:snapshot`)

const identifier = /^[A-Za-z][A-Za-z0-9]{0,60}$/
const pin = /^[1-9][0-9]{0,15}$/
const validRegistration = ({ provider, name, type, repository, host, source, connection, instance }: NamedResourceRegistration) => {
  if (!/^(?!jive-abstract-|(?:jive-)?resource-provider-)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(provider) ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name) || !type) return false
  if (source === undefined ? !connection || !instance :
      connection !== undefined || instance !== undefined || !source.workflow || !source.resource) return false
  return provider === gitHost.kind && type === "repository"
    ? repository === undefined || (pin.test(repository.immutableId) && pin.test(repository.ownerImmutableId))
    : repository === undefined && host === undefined
}

export function definition(input: {
  readonly providers: ResourceDirectory["providers"]
  readonly binding: Pick<NamedResourceRegistration, "provider" | "type">
}): Option.Option<ResourceTypeDefinition> {
  const { provider, type } = input.binding
  const matches = input.providers.filter((candidate) => candidate.kind === provider)
  const catalog = matches[0]?.resourceTypes
  if (matches.length !== 1 || !catalog || !Object.hasOwn(catalog, type)) return Option.none()
  const resource: ResourceTypeDefinition | undefined = catalog[type]
  if (!resource || !identifier.test(resource.module) || Object.hasOwn(Object.prototype, resource.module) ||
      ["connection", "deviceSignIn"].includes(resource.module) ||
      Object.values(catalog).filter((other) => other.module === resource.module).length !== 1) return Option.none()
  const repository = gitHost.resourceTypes.repository
  if (provider === gitHost.kind && type === "repository" &&
      (resource.module !== repository.module || resource.requires.get !== repository.requires.get)) return Option.none()
  return Option.some(resource)
}

/** The effective bindings, enabled types and existing automation pins are read together, without seeding a pin. */
export function resourceSnapshot(input: ResourceDirectory) {
  const inventory = new ConnectorInventory(input)
  return internalQueryGeneric({
    args: selection.fields,
    returns: v.union(v.array(entry), v.null()),
    handler: async (ctx, { target, job }): Promise<Entry[] | null> => {
      const names = new Set<string>()
      const entries: Entry[] = []
      const configuration = input.configuration
      if (configuration && configuration.name !== input.organization) return null
      const repositories = declaredRepositories({ configuration: configuration ?? {}, environment: process.env })
      if (Option.isNone(repositories)) return null
      for (const registration of input.registrations) {
        const { provider, name, type } = registration
        const key = `${provider}.${name}`
        if (!validRegistration(registration) || names.has(key)) return null
        names.add(key)
        if (target && (target.provider !== provider || target.name !== name)) continue
        const maybeType = definition({ providers: input.providers, binding: registration })
        if (Option.isNone(maybeType)) continue
        let binding: { connection: string; instance: string }
        if (registration.source === undefined) binding = registration
        else {
          const { source } = registration
          const declared = await ctx.runQuery(requirements, { workflow: source.workflow })
          const matches = declared.filter((one) => one.name === source.resource)
          const current = matches[0]
          if (matches.length !== 1 || current?.status !== "bound" || current.provider !== provider || current.type !== type ||
              current.binding.provider !== provider || current.binding.type !== type) continue
          binding = current.binding
        }
        const { connection, instance } = binding
        if (!/^[^:\s\p{Cc}\p{Cf}]+:[^:\s\p{Cc}\p{Cf}]+$/u.test(connection)) continue
        const parsed = maybeType.value.id.parse(instance)
        if (!parsed || parsed.id !== instance || !isSafeId(parsed)) continue
        const address = inventory.addressOf(connection)
        if (!address) continue
        const { mount } = address.connector
        if (input.installed.filter((one) => one.mount === mount).length !== 1) return null
        let repository = registration.repository
        if (provider === gitHost.kind && type === "repository") {
          if (configuration) {
            const declared = repositories.value.filter((one) => one.host === registration.host && one.id === instance)
            const current = declared[0]
            if (declared.length !== 1 || !current || (repository && (repository.immutableId !== current.immutableId ||
                repository.ownerImmutableId !== current.ownerImmutableId))) continue
            repository = { immutableId: current.immutableId, ownerImmutableId: current.ownerImmutableId }
          }
          if (!repository || !pin.test(repository.immutableId) || !pin.test(repository.ownerImmutableId)) continue
        }
        const component = input.components[mount] as { connection: ConnectionApi<string> } | undefined
        if (!component?.connection) continue
        const types = await ctx.runQuery(component.connection.types, {})
        const offered = types.filter((one) => one.type === type)
        if (offered.length !== 1 || offered[0]?.provider !== provider) continue
        // Dispatch addresses a module on the component, so two providers sharing that module
        // would be indistinguishable even when their resource type names differ.
        if (types.some((other) => {
          if (other.type === type) return false
          const sibling = definition({ providers: input.providers, binding: other })
          return Option.isNone(sibling) || sibling.value.module === maybeType.value.module
        })) continue
        const attached = await ctx.runQuery(component.connection.forOrganization, { organization: input.organization })
        const accounts = attached.filter((one) => one.connection === address.componentConnection)
        const account = accounts[0]
        if (accounts.length !== 1 || !account?.account.id.trim() ||
            (account.expiresAt !== null && (!Number.isSafeInteger(account.expiresAt) || account.expiresAt <= Date.now())) ||
            account.resources.filter((one) => one.provider === provider && one.resourceType === type).length !== 1) continue
        if (job) {
          const pins = (await input.repositoryAccounts?.list(ctx, mount))?.filter((one) => one.id === job.id)
          if (pins?.length !== 1 || pins[0]?.connectionId !== connection || pins[0].name.toLowerCase() !== job.name.toLowerCase()) continue
        }
        entries.push({
          binding: { provider, name, type, connection, instance, ...(repository ? { repository } : {}) },
          mount, providerAccountId: account.account.id, permissions: offered[0].permissions,
          ...(registration.host ? { host: registration.host } : {}),
        })
      }
      return entries
    },
  })
}

/** Match the CLI's strict member projection. Account profiles, credentials and automation assignments stay private. */
export function memberIndex(input: { readonly organization: string; readonly entries: ReadonlyArray<Entry> }) {
  type Account = { connectionId: string; enabled: Array<{ provider: string; resourceType: string }> }
  type Connector = { mount: string; resourceTypes: string[]; connections: Account[] }
  const categories: Array<{ kind: string; connectors: Connector[] }> = []
  for (const { binding: { provider, type, connection }, mount } of input.entries) {
    let category = categories.find((one) => one.kind === provider)
    if (!category) {
      category = { kind: provider, connectors: [] }
      categories.push(category)
    }
    let connector = category.connectors.find((one) => one.mount === mount)
    if (!connector) {
      connector = { mount, resourceTypes: [], connections: [] }
      category.connectors.push(connector)
    }
    if (!connector.resourceTypes.includes(type)) connector.resourceTypes.push(type)
    let account = connector.connections.find((one) => one.connectionId === connection)
    if (!account) {
      account = { connectionId: connection, enabled: [] }
      connector.connections.push(account)
    }
    if (!account.enabled.some((one) => one.resourceType === type)) account.enabled.push({ provider, resourceType: type })
  }
  return { organization: input.organization, bindings: input.entries.map((one) => one.binding), groups: { categories } }
}
