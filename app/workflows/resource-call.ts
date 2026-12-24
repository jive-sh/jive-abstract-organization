import type { BoundResource } from "@jive-sh/workflow-platform"
import { isSafeId, type ProviderDefinition, type ResourceTypeDefinition } from "jive-abstract-connector"
import { classifier } from "jive-abstract-resource-provider-classifier"
import { compute } from "jive-abstract-resource-provider-compute"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { objectStore } from "jive-abstract-resource-provider-object-store"
import { skillFiles } from "jive-abstract-resource-provider-skill-files"

const providers: readonly ProviderDefinition[] = [classifier, compute, gitHost, objectStore, skillFiles]

/** Git host names are case insensitive. Preserve the stored spelling on legacy rows until their next bind. */
export function canonicalBindingId(declared: { provider: string; type: string }, instance: string): string {
  if (declared.provider !== gitHost.kind || !Object.hasOwn(gitHost.resourceTypes, declared.type)) return instance
  const type = gitHost.resourceTypes[declared.type as keyof typeof gitHost.resourceTypes]
  return type.id.parse(instance)?.id ?? instance
}

/** The provider owns the mapping from operations to grants. The worker supplies only operation data. */
export function boundArguments(input: {
  readonly binding: BoundResource
  readonly permissions: readonly string[]
  readonly module: string
  readonly operation: string
  readonly args: Readonly<Record<string, unknown>>
  readonly modelInstance?: string | undefined
  readonly model?: string | undefined
}) {
  const { binding, permissions, operation, args } = input
  const instance = binding.instance
  if (!instance || instance === "*" || Object.hasOwn(Object.prototype, operation)) return null
  if (input.modelInstance !== undefined) {
    if (input.model !== undefined && (args.model !== input.model || Object.hasOwn(args, "id"))) return null
    return binding.provider === "agentic" && binding.type === "generative-inference" && input.modelInstance === instance &&
      input.module === "inference" && operation === "generate" && permissions.includes("generate") ? { ...args, id: instance } : null
  }
  if (input.model !== undefined && (binding.provider !== "classifier" || binding.type !== "classifier" ||
      instance !== input.model || input.module !== "classifiers" || operation !== "classify")) return null
  const provider = providers.find((candidate) => candidate.kind === binding.provider)
  const catalog = provider?.resourceTypes
  if (!catalog || !Object.hasOwn(catalog, binding.type)) return null
  // These services take operation data only. A bucket key and a library path are children of the bound ID.
  if ((provider === classifier || provider === objectStore || provider === skillFiles) && Object.hasOwn(args, "id")) return null
  const type: ResourceTypeDefinition | undefined = catalog[binding.type]
  if (!type || type.module !== input.module || Object.values(catalog).filter((one) => one.module === input.module).length !== 1) return null
  const parsed = type.id.parse(instance)
  if (!parsed || !isSafeId(parsed)) return null
  const id = parsed.id
  const sameInstance = (value: unknown) => typeof value === "string" && type.id.parse(value)?.id === id
  const permits = (permission: string) => type.permissions.includes(permission) && permissions.includes(permission)
  if (args.id !== undefined && !sameInstance(args.id)) return null
  if (operation === "list") return null // A list needs an all-instances grant.
  if (operation === "create" || operation === "update" || operation === "remove" || operation === "get") {
    if (!permits(type.requires[operation]) || Object.hasOwn(type.operations, operation)) return null
    if (operation === "create") {
      if (type.createdIn.id !== type.id || !args.spec || typeof args.spec !== "object" || type.createdIn.read(args.spec)?.id !== id) return null
      return { spec: args.spec }
    }
    if (operation === "update") {
      if (!args.changes || typeof args.changes !== "object") return null
      const after = type.idAfter(parsed, args.changes)
      return after === "unchanged" || after?.id === id ? { id, changes: args.changes } : null
    }
    return Object.keys(args).every((key) => key === "id") ? { id } : null
  }
  if (!Object.hasOwn(type.operations, operation)) return null
  const custom = type.operations[operation]
  if (!custom || !permits(custom.requires) ||
      Object.keys(args).some((key) => key !== "id" && !Object.hasOwn(custom.args, key))) return null
  for (const other of custom.idArguments ?? []) {
    if (!Object.hasOwn(args, other.argument)) continue
    if (other.resourceType !== binding.type || !sameInstance(args[other.argument]) || !permits(other.permission)) return null
  }
  return { ...args, id }
}
