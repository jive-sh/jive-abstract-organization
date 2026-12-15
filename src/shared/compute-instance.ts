import { compute } from "jive-abstract-resource-provider-compute"
import { isSafeId } from "jive-abstract-connector"

/** A worker binding names its creation pool. A filesystem binding names the share itself. */
export function validComputeInstance(type: string, instance: string): boolean {
  const id = type === "worker" ? compute.resourceTypes.worker.createdIn.id : type === "filesystem" ? compute.resourceTypes.filesystem.id : undefined
  const parsed = id?.parse(instance)
  return !!parsed && parsed.id === instance && isSafeId(parsed)
}

/** DigitalOcean identifies each physical share by UUID, including after name reuse. */
export function validDigitalOceanShareId(value: string): boolean {
  return value.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
}
