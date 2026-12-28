import {
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type GenericDataModel,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Schema } from "effect";
import type { CliModel } from "./cli-state";

const internalMutation: MutationBuilder<CliModel, "internal"> = internalMutationGeneric;
const internalQuery: QueryBuilder<CliModel, "internal"> = internalQueryGeneric;

/** The sign-in a request id belongs to: the name its connection gets, and the owner who started it. */
const PendingConnect = Schema.OptionFromNullOr(Schema.Struct({ alias: Schema.String, owner: Schema.String }));

const aliasFields = { connector: v.string(), mount: v.string(), alias: v.string(), connectionId: v.string() };
const pendingFields = { mount: v.string(), connector: v.string(), alias: v.string(), requestId: v.string(), owner: v.string(), expiresAt: v.number() };
const requestFields = { mount: v.string(), requestId: v.string() };
type ArgsOf<Fields extends Parameters<typeof v.object>[0]> = Infer<ReturnType<typeof v.object<Fields>>>;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

type Context = GenericActionCtx<GenericDataModel>;

/** What this server keeps of its connections' names, and of each device sign-in until it ends. An action reaches it through internal functions. */
export const connectRecords = (input: {
  readonly organization: string;
  /** The Convex module that exports these functions. */
  readonly module: string;
}) => {
  const { organization, module } = input;
  const own = {
    recordAlias: makeFunctionReference<"mutation", ArgsOf<typeof aliasFields>, unknown>(`${module}:_recordConnectionAlias`),
    deleteAlias: makeFunctionReference<"mutation", { connectionId: string }, unknown>(`${module}:_deleteConnectionAlias`),
    recordPending: makeFunctionReference<"mutation", ArgsOf<typeof pendingFields>, unknown>(`${module}:_recordPendingConnect`),
    readPending: makeFunctionReference<"query", ArgsOf<typeof requestFields>, unknown>(`${module}:_readPendingConnect`),
    clearPending: makeFunctionReference<"mutation", ArgsOf<typeof requestFields>, unknown>(`${module}:_clearPendingConnect`),
  };
  const findRequest = async ({ db }: { readonly db: GenericDatabaseReader<CliModel> }, { mount, requestId }: ArgsOf<typeof requestFields>) =>
    Option.fromNullOr(
      await db
        .query("connectorPendingConnects")
        .withIndex("by_org_request", (q) => q.eq("organization", organization).eq("mount", mount).eq("requestId", requestId))
        .unique(),
    );

  return {
    functions: {
      /** Names a connection. A name belongs to one connection and a connection has one name, so what either had before goes. */
      _recordConnectionAlias: internalMutation({
        args: aliasFields,
        returns: v.null(),
        handler: async ({ db }, args) => {
          const { connector, mount, alias, connectionId } = args;
          const maybeNamed = Option.fromNullOr(
            await db
              .query("connectorConnectionAliases")
              .withIndex("by_org_connector_alias", (q) => q.eq("organization", organization).eq("connector", connector).eq("alias", alias))
              .unique(),
          );
          const maybeEarlier = Option.fromNullOr(
            await db
              .query("connectorConnectionAliases")
              .withIndex("by_org_connection", (q) => q.eq("organization", organization).eq("connectionId", connectionId))
              .unique(),
          );
          if (Option.isSome(maybeEarlier) && !Option.exists(maybeNamed, ({ _id }) => _id === maybeEarlier.value._id)) await db.delete(maybeEarlier.value._id);
          const createdAt = Date.now();
          if (Option.isSome(maybeNamed)) await db.patch(maybeNamed.value._id, { mount, connectionId, createdAt });
          else await db.insert("connectorConnectionAliases", { organization, connector, mount, alias, connectionId, createdAt });
          return answerNull();
        },
      }),

      /** Forgets what a connection was called, and that it was a provider's default. */
      _deleteConnectionAlias: internalMutation({
        args: { connectionId: v.string() },
        returns: v.null(),
        handler: async ({ db }, { connectionId }) => {
          for (;;) {
            const aliases = await db
              .query("connectorConnectionAliases")
              .withIndex("by_org_connection", (q) => q.eq("organization", organization).eq("connectionId", connectionId))
              .take(256);
            if (aliases.length === 0) break;
            for (const { _id } of aliases) await db.delete(_id);
          }
          for (;;) {
            const defaults = await db
              .query("connectorProviderDefaults")
              .withIndex("by_org_connection", (q) => q.eq("organization", organization).eq("connectionId", connectionId))
              .take(256);
            if (defaults.length === 0) break;
            for (const { _id } of defaults) await db.delete(_id);
          }
          return answerNull();
        },
      }),

      _recordPendingConnect: internalMutation({
        args: pendingFields,
        returns: v.null(),
        handler: async (ctx, args) => {
          const maybeExisting = await findRequest(ctx, args);
          const row = { organization, ...args };
          if (Option.isSome(maybeExisting)) await ctx.db.patch(maybeExisting.value._id, row);
          else await ctx.db.insert("connectorPendingConnects", row);
          return answerNull();
        },
      }),

      _readPendingConnect: internalQuery({
        args: requestFields,
        handler: async (ctx, args) => {
          const maybeRequest = await findRequest(ctx, args);
          if (Option.isNone(maybeRequest)) return answerNull();
          const { alias, owner } = maybeRequest.value;
          return { alias, owner };
        },
      }),

      _clearPendingConnect: internalMutation({
        args: requestFields,
        returns: v.null(),
        handler: async (ctx, args) => {
          const maybeExisting = await findRequest(ctx, args);
          if (Option.isSome(maybeExisting)) await ctx.db.delete(maybeExisting.value._id);
          return answerNull();
        },
      }),
    },
    nameConnection: (ctx: Context, named: ArgsOf<typeof aliasFields>) => ctx.runMutation(own.recordAlias, named),
    keepPending: (ctx: Context, pending: ArgsOf<typeof pendingFields>) => ctx.runMutation(own.recordPending, pending),
    /** The sign-in a request id belongs to. A server without the table yet kept none, and the connector itself knows its owner. */
    findPending: async (ctx: Context, request: ArgsOf<typeof requestFields>) => {
      try {
        return Schema.decodeUnknownSync(PendingConnect)(await ctx.runQuery(own.readPending, request));
      } catch {
        return Option.none();
      }
    },
    forgetPending: async (ctx: Context, request: ArgsOf<typeof requestFields>): Promise<void> => {
      try {
        await ctx.runMutation(own.clearPending, request);
      } catch {
        // A server without the table yet has none to forget.
      }
    },
    /** Forgets the name and default of a connection that was disconnected. */
    forgetConnection: async (ctx: Context, connectionId: string): Promise<void> => {
      try {
        await ctx.runMutation(own.deleteAlias, { connectionId });
      } catch {
        // A server without the tables yet has nothing to forget.
      }
    },
  };
};
export type ConnectRecords = ReturnType<typeof connectRecords>;
