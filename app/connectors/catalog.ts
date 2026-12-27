import { v, type Infer } from "convex/values";
import { Array, Option, Record, Schema } from "effect";
import { nameConnections, type CliState, type NamedConnection } from "./cli-state";
import { providerSchemaValidator, type ConnectorProviderSchema } from "./cli-tables";
import { findComponentFunction } from "./component-function";
import { connectDeclarationValidator, declarationOf, NO_SIGN_IN } from "./connect-declaration";
import { Offers, ProvidedTypes, ResourceType } from "./connection-answers";
import type { InstalledConnector, InventoryReader } from "./inventory";

export const requestedResourceValidator = v.object({ provider: v.string(), resourceType: v.string() });

export const discoveredConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  account: v.object({ id: v.string(), name: v.string() }),
  expiresAt: v.union(v.number(), v.null()),
  enabled: v.array(requestedResourceValidator),
});
export type DiscoveredConnection = Infer<typeof discoveredConnectionValidator>;

export const discoveredConnectorValidator = v.object({
  connector: v.string(),
  mount: v.string(),
  name: v.string(),
  connect: v.union(connectDeclarationValidator, v.null()),
  schemaAvailable: v.boolean(),
  providers: v.array(providerSchemaValidator),
  offers: v.array(v.object({ ...requestedResourceValidator.fields, label: v.string(), description: v.string(), permissions: v.array(v.string()) })),
  connections: v.array(discoveredConnectionValidator),
});
export type DiscoveredConnector = Infer<typeof discoveredConnectorValidator>;

export const providerDefaultValidator = v.object({
  provider: v.string(),
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("configured"), v.literal("first-connected")),
});
export type ProviderDefault = Infer<typeof providerDefaultValidator>;

/** One account as its connector lists it (`connection.forOrganization`). */
const AttachedAccount = Schema.Struct({
  connection: Schema.String,
  account: Schema.Struct({ id: Schema.String, name: Schema.String }),
  expiresAt: Schema.OptionFromOptionalNullOr(Schema.Number),
  resources: Schema.OptionFromOptionalKey(Schema.Array(ResourceType)),
});

const Strings = Schema.mutable(Schema.Array(Schema.String));
const SerializedFields = Schema.Record(Schema.String, Schema.Struct({ fieldType: Schema.Unknown, optional: Schema.Boolean }));
const AuthorizeAt = Schema.optionalKey(Schema.Literal("createdIn"));
/** What a connector's `connection.schema` answers, as `providerSchemaValidator` names it. */
const ProviderSchemas = Schema.mutable(
  Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      resourceTypes: Schema.mutable(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            module: Schema.String,
            label: Schema.String,
            description: Schema.String,
            permissions: Strings,
            requires: Schema.Struct({ create: Schema.String, get: Schema.String, list: Schema.String, update: Schema.String, remove: Schema.String }),
            spec: Schema.Unknown,
            resource: Schema.Unknown,
            changes: Schema.Unknown,
            parent: Schema.Unknown,
            idParts: Schema.optionalKey(Strings),
            setup: Schema.optionalKey(
              Schema.Struct({
                requires: Schema.String,
                authorizeAt: AuthorizeAt,
                resourceArguments: Schema.mutable(
                  Schema.Array(
                    Schema.Struct({
                      argument: Schema.String,
                      provider: Schema.String,
                      resourceType: Schema.String,
                      optional: Schema.Boolean,
                    }),
                  ),
                ),
                args: SerializedFields,
                returns: Schema.Unknown,
              }),
            ),
            operations: Schema.mutable(
              Schema.Array(
                Schema.Struct({
                  name: Schema.String,
                  requires: Schema.String,
                  authorizeAt: AuthorizeAt,
                  idArguments: Schema.mutable(Schema.Array(Schema.Struct({ argument: Schema.String, resourceType: Schema.String, permission: Schema.String }))),
                  args: SerializedFields,
                  returns: Schema.Unknown,
                }),
              ),
            ),
          }),
        ),
      ),
    }),
  ),
);

const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
/** What is sent for a part of a resource type that its connector doesn't describe. */
const UNDESCRIBED = Schema.encodeSync(
  Schema.Struct({
    spec: Schema.OptionFromNullOr(Schema.Never),
    resource: Schema.OptionFromNullOr(Schema.Never),
    changes: Schema.OptionFromNullOr(Schema.Never),
    parent: Schema.OptionFromNullOr(Schema.Never),
  }),
)({
  spec: Option.none(),
  resource: Option.none(),
  changes: Option.none(),
  parent: Option.none(),
});
const undescribed = (name: string): ConnectorProviderSchema["resourceTypes"][number] => ({
  name,
  module: "",
  label: name,
  description: "",
  permissions: [],
  requires: { create: "", get: "", list: "", update: "", remove: "" },
  ...UNDESCRIBED,
  operations: [],
});
/** The providers of a connector that doesn't say its schema: only which types it has. */
const namesOnly = (types: typeof ProvidedTypes.Type): Array<ConnectorProviderSchema> =>
  Array.dedupe(types.map(({ provider }) => provider)).map((provider) => ({
    provider,
    resourceTypes: Array.dedupe(types.filter((one) => one.provider === provider).map(({ type }) => type)).map(undescribed),
  }));

/** A connection of the organization's that is attached now, with what its connector provides. */
export interface ActiveConnection extends NamedConnection {
  readonly types: typeof ProvidedTypes.Type;
  /** None for a connector that doesn't say its schema. */
  readonly maybeProviders: Option.Option<ReadonlyArray<ConnectorProviderSchema>>;
}

/** The installed connectors, the organization's connections to them, and the one each provider is reached through by default. */
export interface Catalog {
  readonly connectors: Array<DiscoveredConnector>;
  readonly active: ReadonlyArray<ActiveConnection>;
  readonly defaults: Record<string, ProviderDefault>;
}

/** The provider's default: the one the organization chose, while it is attached and provides it, otherwise the first that does. */
const findDefault = (active: ReadonlyArray<ActiveConnection>, chosen: CliState["defaults"], provider: string): Option.Option<ProviderDefault> => {
  const providing = active.filter(({ types }) => types.some((type) => type.provider === provider));
  const maybeChosen = Option.flatMap(
    Array.findLast(chosen, (one) => one.provider === provider),
    (choice) => Array.findFirst(providing, ({ connectionId }) => connectionId === choice.connectionId),
  );
  return Option.map(
    Option.orElse(maybeChosen, () => Array.head(providing)),
    ({ ref, connector, id, connectionId }) => ({
      provider,
      ref,
      connector: connector.identity.system,
      id,
      mount: connector.mount,
      connectionId,
      source: Option.isSome(maybeChosen) ? "configured" : "first-connected",
    }),
  );
};

/** Reads every installed connector as it is now, and names its connections by what the organization calls them (`state`). */
export const readCatalog = async (
  ctx: InventoryReader,
  input: { readonly organization: string; readonly installed: ReadonlyArray<InstalledConnector>; readonly components: Readonly<Record<string, object>> },
  state: CliState,
): Promise<Catalog> => {
  /** What a connector says only since a later version of its abstract: none where it doesn't say, or not in a form this server knows. */
  const readIfSaid = async <A, I>(mount: string, name: "offers" | "schema", answer: Schema.Codec<A, I>): Promise<Option.Option<A>> => {
    const maybeRead = findComponentFunction<"query">(input.components, { mount, module: "connection", name });
    if (Option.isNone(maybeRead)) return Option.none();
    try {
      return Schema.decodeUnknownOption(answer)(await ctx.runQuery(maybeRead.value, {}));
    } catch {
      return Option.none();
    }
  };
  const nameConnection = nameConnections(state);
  const connectors: Array<DiscoveredConnector> = [];
  const active: Array<ActiveConnection> = [];
  for (const connector of input.installed) {
    const {
      mount,
      identity: { system, name },
    } = connector;
    const maybeReads = Option.all({
      types: findComponentFunction<"query">(input.components, { mount, module: "connection", name: "types" }),
      forOrganization: findComponentFunction<"query">(input.components, { mount, module: "connection", name: "forOrganization" }),
    });
    if (Option.isNone(maybeReads)) continue;
    const types = Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(maybeReads.value.types, {}));
    const attached = Schema.decodeUnknownSync(Schema.Array(AttachedAccount))(
      await ctx.runQuery(maybeReads.value.forOrganization, { organization: input.organization }),
    );
    const maybeOffers = await readIfSaid(mount, "offers", Offers);
    const maybeProviders = await readIfSaid(mount, "schema", ProviderSchemas);
    const connections = attached.map(({ connection, account, expiresAt, resources }) => {
      const named = nameConnection(connector, connection);
      active.push({ ...named, types, maybeProviders });
      return {
        ref: named.ref,
        connector: system,
        id: named.id,
        mount,
        connectionId: named.connectionId,
        account,
        ...encodeExpiry({ expiresAt }),
        enabled: [...Option.getOrElse(resources, () => [])],
      };
    });
    connectors.push({
      connector: system,
      mount,
      name,
      ...Option.match(declarationOf(connector), { onNone: () => NO_SIGN_IN, onSome: (connect) => ({ connect }) }),
      schemaAvailable: Option.isSome(maybeProviders),
      providers: Option.getOrElse(maybeProviders, () => namesOnly(types)),
      offers: Option.getOrElse(maybeOffers, () => []),
      connections,
    });
  }
  const providers = Array.dedupe(connectors.flatMap((one) => one.providers.map(({ provider }) => provider)));
  return {
    connectors,
    active,
    defaults: Record.getSomes(Record.fromIterableWith(providers, (provider) => [provider, findDefault(active, state.defaults, provider)])),
  };
};
