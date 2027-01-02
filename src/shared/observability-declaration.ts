import type { GenericValidator, Infer } from "convex/values";
import { validate } from "convex-helpers/validators";
import { Option, Schema } from "effect";
import { dashboardSpec, monitorSpec, namespaceId } from "jive-resource-provider-observability";

// The same provider validators govern declarations and replies. JSON is the build snapshot's wire format.
const isJson = Schema.is(Schema.Json);
export const providerValue = <V extends GenericValidator>(validator: V) =>
  Schema.declare((value): value is Infer<V> => validate(validator, value) && isJson(value));

export const OrganizationObservability = Schema.Struct({
  dashboards: Schema.Array(providerValue(dashboardSpec)),
  monitors: Schema.Array(providerValue(monitorSpec)),
});
export type OrganizationObservabilityConfig = typeof OrganizationObservability.Type;

// Older snapshots omit this field. Keep the wire representation separate from the decoded Option.
export const ObservabilitySnapshot = Schema.Struct({ observability: Schema.OptionFromOptionalKey(OrganizationObservability) });
export type SerializedObservability = typeof ObservabilitySnapshot.Encoded;

const decode = Schema.decodeUnknownOption(OrganizationObservability, { onExcessProperty: "error" });

/** The deployment manages a unique name within a resource type and namespace. Empty declarations need no connection. */
export const declaredObservability = (maybeInput: Option.Option<OrganizationObservabilityConfig>): Option.Option<OrganizationObservabilityConfig> => {
  if (!Option.isOption(maybeInput)) throw new Error("Use Option.some or Option.none for maybeObservability.");
  if (Option.isNone(maybeInput)) return Option.none();
  const maybeConfig = decode(maybeInput.value);
  if (Option.isNone(maybeConfig)) {
    throw new Error("Invalid observability declaration. Supply dashboards and monitors using the observability provider specs without extra fields.");
  }
  const { dashboards, monitors } = maybeConfig.value;
  for (const [kind, specs] of Object.entries({ dashboards, monitors })) {
    const names = new Set<string>();
    for (const { namespace, name } of specs) {
      if (Option.isNone(namespaceId.parseId(namespace)) || name.trim() !== name || name === "" || /[\p{Cc}\p{Cf}]/u.test(name)) {
        throw new Error(`Invalid namespace or name in observability ${kind}. Use a provider namespace and a non-empty, trimmed name.`);
      }
      const key = `${namespace}/${name}`;
      if (names.has(key)) throw new Error(`Duplicate name in observability ${kind} for namespace ${namespace}.`);
      names.add(key);
    }
  }
  for (const { widgets } of dashboards) {
    const ids = new Set(widgets.map(({ id }) => id));
    if (ids.size !== widgets.length || widgets.some(({ id }) => id.trim() === "")) {
      throw new Error("Give each widget a non-empty ID unique within its dashboard.");
    }
  }
  if (monitors.some(({ windowSeconds }) => !Number.isInteger(windowSeconds) || windowSeconds <= 0)) {
    throw new Error("Monitor windowSeconds must be a positive integer.");
  }
  return dashboards.length + monitors.length === 0 ? Option.none() : maybeConfig;
};
