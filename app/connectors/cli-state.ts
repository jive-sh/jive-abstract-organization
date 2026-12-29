import {
  makeFunctionReference,
  type DataModelFromSchemaDefinition,
  type DefaultFunctionArgs,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type GenericDataModel,
  type SchemaDefinition,
} from "convex/server";
import { Array, Option, pipe, Schema } from "effect";
import type { sessionSyncTables } from "../session-sync/index";
import type { teamTables } from "../teams/index";
import type { resourceTables } from "@jive-sh/workflow-platform";
import { parseConnectionSpecifier, type connectorCliTables } from "./cli-tables";
import type { InstalledConnector } from "./inventory";

/** The tables this server keeps its named connections, defaults and bindings in, and the workflows' own bindings. */
export type CliModel = DataModelFromSchemaDefinition<
  SchemaDefinition<typeof connectorCliTables & Pick<typeof resourceTables, "resourceBindings"> & typeof teamTables & typeof sessionSyncTables, true>
>;

/** One connection a repository or a workflow is bound to, for a provider: for one resource of it, or for all of them. */
const Binding = Schema.Struct({
  scopeKind: Schema.Literals(["repository", "workflow"]),
  scopeId: Schema.String,
  provider: Schema.String,
  maybeResource: Schema.OptionFromOptionalKey(Schema.String),
  connectionId: Schema.String,
}).pipe(Schema.encodeKeys({ maybeResource: "resource" }));

/** What the organization has said of its connections: the name of each, the default one of each provider, and what is bound to which. */
export const CliState = Schema.Struct({
  aliases: Schema.Array(Schema.Struct({ connector: Schema.String, mount: Schema.String, alias: Schema.String, connectionId: Schema.String })),
  defaults: Schema.Array(Schema.Struct({ provider: Schema.String, connectionId: Schema.String })),
  bindings: Schema.Array(Binding),
  workflowResourceBindings: Schema.Array(Schema.Struct({ workflow: Schema.String, provider: Schema.String, type: Schema.String, connection: Schema.String })),
});
export type CliState = typeof CliState.Type;
const NOTHING_SAID: CliState = { aliases: [], defaults: [], bindings: [], workflowResourceBindings: [] };

/** An organization whose schema doesn't have a table yet has said nothing there. */
const rowsOf = async <Row>(read: () => Promise<ReadonlyArray<Row>>): Promise<ReadonlyArray<Row>> => {
  try {
    return await read();
  } catch {
    return [];
  }
};

/** The state as a query or a mutation reads it. */
export const readStoredCliState = async (db: Pick<GenericDatabaseReader<CliModel>, "query">, organization: string): Promise<CliState> => {
  const [aliases, defaults, bindings, workflowResourceBindings] = await Promise.all([
    rowsOf(() =>
      db
        .query("connectorConnectionAliases")
        .withIndex("by_org", (q) => q.eq("organization", organization))
        .take(512),
    ),
    rowsOf(() =>
      db
        .query("connectorProviderDefaults")
        .withIndex("by_org", (q) => q.eq("organization", organization))
        .take(256),
    ),
    rowsOf(() =>
      db
        .query("connectorRepositoryBindings")
        .withIndex("by_org", (q) => q.eq("organization", organization))
        .take(512),
    ),
    rowsOf(() => db.query("resourceBindings").withIndex("by_creation_time").take(512)),
  ]);
  return {
    aliases: aliases.map(({ connector, mount, alias, connectionId }) => ({ connector, mount, alias, connectionId })),
    defaults: defaults.map(({ provider, connectionId }) => ({ provider, connectionId })),
    bindings: bindings.map((row) => ({
      scopeKind: row.scopeKind,
      scopeId: row.scopeId,
      provider: row.provider,
      maybeResource: Option.fromUndefinedOr(row.resource),
      connectionId: row.connectionId,
    })),
    workflowResourceBindings: workflowResourceBindings.map(({ workflow, provider, type, connection }) => ({ workflow, provider, type, connection })),
  };
};

/** The state as an action reads it, which has no database: through `_cliState` of `module`, the Convex module that exports the connector functions. */
export const readCliState = async (ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">, module: string): Promise<CliState> => {
  const reference = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`${module}:_cliState`);
  try {
    return Option.getOrElse(Schema.decodeUnknownOption(CliState)(await ctx.runQuery(reference, {})), () => NOTHING_SAID);
  } catch {
    return NOTHING_SAID;
  }
};

/** A connection of the organization's, and what a person calls it. */
export interface NamedConnection {
  readonly connector: InstalledConnector;
  /** The connection's id inside its connector's component. */
  readonly componentConnection: string;
  /** `<mount>:<componentConnection>`, as bindings name it. */
  readonly connectionId: string;
  /** The name it was given when it was connected, or the component's own id. */
  readonly id: string;
  /** `<connector>.<id>`, as a person names it. */
  readonly ref: string;
}

/** Names a connection of `connector` by what the organization calls it. */
export const nameConnections = ({ aliases }: Pick<CliState, "aliases">) => {
  const names = new Map(aliases.map(({ connectionId, alias }) => [connectionId, alias]));
  return (connector: InstalledConnector, componentConnection: string): NamedConnection => {
    const connectionId = `${connector.mount}:${componentConnection}`;
    const id = Option.getOrElse(Option.fromUndefinedOr(names.get(connectionId)), () => componentConnection);
    return { connector, componentConnection, connectionId, id, ref: `${connector.identity.system}.${id}` };
  };
};

/** The connection a person names as `<connector>.<id>`, or by its mount, its component's id, or both (`<mount>:<componentConnection>`). */
export const findNamed = <Connection extends NamedConnection>(connections: ReadonlyArray<Connection>, specifier: string): Option.Option<Connection> =>
  pipe(
    parseConnectionSpecifier(specifier),
    Option.flatMap((named) =>
      Array.findFirst(connections, ({ connector, componentConnection, id }) =>
        named.kind === "mount"
          ? connector.mount === named.mount && componentConnection === named.componentConnection
          : (connector.identity.system.toLowerCase() === named.connector.toLowerCase() || connector.mount === named.connector) &&
            (id === named.id || componentConnection === named.id),
      ),
    ),
  );
