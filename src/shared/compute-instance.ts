import { compute } from "jive-abstract-resource-provider-compute"
import { isSafeId } from "jive-abstract-connector"

/** A worker binding names its creation pool. A filesystem binding names the share itself. */
export function validComputeInstance(type: string, instance: string): boolean {
  const id = type === "worker" ? compute.resourceTypes.worker.createdIn.id : type === "filesystem" ? compute.resourceTypes.filesystem.id : undefined
  const parsed = id?.parse(instance)
  return !!parsed && parsed.id === instance && isSafeId(parsed)
}
