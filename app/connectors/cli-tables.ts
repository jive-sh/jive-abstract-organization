import { defineTable, type DataModelFromSchemaDefinition, type SchemaDefinition } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { neededByValidator } from "./usage";

/** Default Convex module name exporting `connectorFunctions` (matches `src/template/src/convex/connectors.ts`). */
export { DEFAULT_CONNECTORS_MODULE } from "../../src/shared/connectors-on";

/** Default Convex module name exporting `dependencyFunctions` (matches `src/template/src/convex/dependencies.ts`). */
export const DEFAULT_DEPENDENCIES_MODULE = "dependencies";

/**
 * @deprecated Cutover compatibility shim until `jive login --ci` (`POST /ci/session`) completes rollout.
 * CI HTTP paths for generic CLI v2 discovery and `on` dispatch (registered through `installCiHttp`).
 */
export const CI_DISCOVER_PATH = "/ci/connectors/discover";
/** @deprecated Cutover compatibility shim until `jive login --ci` (`POST /ci/session`) completes rollout. */
export const CI_ON_PATH = "/ci/connectors/on";

/**
 * Convex validator matching `providerSchema` from `jive-abstract-connector@0.12.0` (`connection.schema` output).
 * Recursive `ValidatorJSON` leaves use `v.any()` because Convex validators cannot express recursive types.
 */
const serializedIdArgumentValidator = v.object({
  argument: v.string(),
  resourceType: v.string(),
  permission: v.string(),
});

const serializedObjectFieldValidator = v.object({
  fieldType: v.any(),
  optional: v.boolean(),
});

export const serializedOperationValidator = v.object({
  name: v.string(),
  requires: v.string(),
  authorizeAt: v.optional(v.literal("createdIn")),
  execution: v.optional(v.union(v.literal("action"), v.literal("mutation"), v.literal("query"))),
  watchable: v.optional(v.boolean()),
  idArguments: v.array(serializedIdArgumentValidator),
  args: v.record(v.string(), serializedObjectFieldValidator),
  returns: v.any(),
});
export type SerializedOperation = Infer<typeof serializedOperationValidator>;

export const serializedResourceArgumentValidator = v.object({
  argument: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  optional: v.boolean(),
});
export type SerializedResourceArgument = Infer<typeof serializedResourceArgumentValidator>;

export const serializedSetupValidator = v.object({
  requires: v.string(),
  authorizeAt: v.optional(v.literal("createdIn")),
  resourceArguments: v.array(serializedResourceArgumentValidator),
  args: v.record(v.string(), serializedObjectFieldValidator),
  returns: v.any(),
});
export type SerializedSetup = Infer<typeof serializedSetupValidator>;

export const serializedResourceTypeValidator = v.object({
  name: v.string(),
  module: v.string(),
  label: v.string(),
  description: v.string(),
  permissions: v.array(v.string()),
  permissionCapabilities: v.optional(v.record(v.string(), v.array(v.string()))),
  requires: v.object({
    create: v.string(),
    get: v.string(),
    list: v.string(),
    update: v.string(),
    remove: v.string(),
  }),
  spec: v.any(),
  resource: v.any(),
  changes: v.any(),
  parent: v.any(),
  idParts: v.optional(v.array(v.string())),
  setup: v.optional(serializedSetupValidator),
  operations: v.array(serializedOperationValidator),
  neededFor: v.optional(v.array(v.string())),
  neededBy: v.optional(neededByValidator),
});
export type SerializedResourceType = Infer<typeof serializedResourceTypeValidator>;

export const providerSchemaValidator = v.object({
  provider: v.string(),
  resourceTypes: v.array(serializedResourceTypeValidator),
});
export type ConnectorProviderSchema = Infer<typeof providerSchemaValidator>;

/**
 * Organization-level tables for CLI v2 generic connector aliases (`<connector>.<id>`), per-provider default connectors,
 * generic repository/workflow bindings, and pending device-code connect aliases. Spread into `src/convex/schema.ts`.
 */
export const connectorCliTables = {
  connectorConnectionAliases: defineTable({
    organization: v.string(),
    connector: v.string(),
    mount: v.string(),
    alias: v.string(),
    connectionId: v.string(),
    createdAt: v.number(),
  })
    .index("by_org_connector_alias", ["organization", "connector", "alias"])
    .index("by_org_connection", ["organization", "connectionId"])
    .index("by_org", ["organization"]),

  connectorProviderDefaults: defineTable({
    organization: v.string(),
    provider: v.string(),
    connectionId: v.string(),
    updatedAt: v.number(),
  })
    .index("by_org_provider", ["organization", "provider"])
    .index("by_org_connection", ["organization", "connectionId"])
    .index("by_org", ["organization"]),

  connectorRepositoryBindings: defineTable({
    organization: v.string(),
    scopeKind: v.union(v.literal("repository"), v.literal("workflow")),
    scopeId: v.string(),
    provider: v.string(),
    resource: v.optional(v.string()),
    connectionId: v.string(),
    updatedAt: v.number(),
  })
    .index("by_org_scope_provider", ["organization", "scopeKind", "scopeId", "provider"])
    .index("by_org_connection", ["organization", "connectionId"])
    .index("by_org", ["organization"]),

  connectorPendingConnects: defineTable({
    organization: v.string(),
    mount: v.string(),
    connector: v.string(),
    alias: v.string(),
    requestId: v.string(),
    owner: v.string(),
    expiresAt: v.number(),
  })
    .index("by_org_request", ["organization", "mount", "requestId"])
    .index("by_org_connector_alias", ["organization", "connector", "alias"]),
};

export type ConnectorCliDataModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof connectorCliTables, true>>;

const CONNECTOR_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const RESOURCE_PATTERN = /^[a-z][A-Za-z0-9-]{0,63}$/;
const ACTION_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,60}$/;

export const isValidConnectorSlug = (value: string): boolean => CONNECTOR_SLUG.test(value);
export const isValidConnectionAlias = (value: string): boolean => ALIAS_PATTERN.test(value);
export const isValidProviderName = (value: string): boolean => PROVIDER_PATTERN.test(value);
export const isValidResourceName = (value: string): boolean => RESOURCE_PATTERN.test(value);
export const isValidActionName = (value: string): boolean => ACTION_PATTERN.test(value);

export interface ParsedConnectionRef {
  readonly kind: "alias";
  readonly connector: string;
  readonly id: string;
}

export interface ParsedMountConnection {
  readonly kind: "mount";
  readonly mount: string;
  readonly componentConnection: string;
}

/**
 * Parses either a CLI v2 `<connector>.<id>` reference or a legacy `<mount>:<componentConnection>` connection ID.
 * None if the input has neither shape.
 */
export const parseConnectionSpecifier = (value: string): Option.Option<ParsedConnectionRef | ParsedMountConnection> => {
  if (/\s/.test(value)) return Option.none();
  const colon = value.indexOf(":");
  if (colon > 0 && colon < value.length - 1 && !value.includes(":", colon + 1)) {
    return Option.some({ kind: "mount", mount: value.slice(0, colon), componentConnection: value.slice(colon + 1) });
  }
  const dot = value.indexOf(".");
  if (dot > 0 && dot < value.length - 1 && !value.includes(".", dot + 1)) {
    return Option.some({ kind: "alias", connector: value.slice(0, dot), id: value.slice(dot + 1) });
  }
  return Option.none();
};
