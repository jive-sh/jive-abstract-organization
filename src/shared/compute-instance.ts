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
