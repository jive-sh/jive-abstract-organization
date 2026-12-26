import { Option } from "effect";
import { compute } from "jive-resource-provider-compute";
import { isSafeId } from "jive-abstract-connector";

/** A worker binding names its creation pool. A filesystem binding names the share itself. */
export function validComputeInstance(type: string, instance: string): boolean {
  const maybeParsed =
    type === "worker"
      ? compute.resourceTypes.worker.createdIn.id.parseId(instance)
      : type === "filesystem"
        ? compute.resourceTypes.filesystem.id.parseId(instance)
        : Option.none();
  return Option.exists(maybeParsed, (parsed) => parsed.id === instance && isSafeId(parsed));
}

/** DigitalOcean identifies each physical share by UUID, including after name reuse. */
export function validDigitalOceanShareId(value: string): boolean {
  return value.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}
