import {
  defineTable,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Record, Schema } from "effect";
import { componentFunction } from "./component-function";
import { ProvidedTypes } from "./connection-answers";
import type { InstalledConnector } from "./inventory";
import type { AccountModel, RepositoryAccounts } from "./repository-accounts";

const providedResource = v.object({ provider: v.string(), resourceType: v.string() });

/** A connection read sealed from a replaced connector, as a replacing connector's `connection:importSealed` takes it. */
const movedConnectionValidator = v.object({
  organization: v.string(),
  fromSystem: v.string(),
  sealed: v.string(),
  keyVersion: v.number(),
  expiresAt: v.union(v.number(), v.null()),
  refreshable: v.boolean(),
  account: v.object({ id: v.string(), name: v.string() }),
  reach: v.array(v.string()),
  uses: v.optional(v.array(v.object({ organization: v.string(), reach: v.array(v.string()) }))),
  resources: v.array(providedResource),
});

/** One grant a holder had on a replaced connector's connection, as a connector's `connection:allow` takes it. */
const movedGrantValidator = v.object({ resourceType: v.string(), instance: v.string(), permission: v.string(), immutableId: v.optional(v.string()) });

/**
 * How a connection of a connector the organization is replacing ended up: `moved` to the replacing connector with every
 * resource type its old connector provided; `needsSignIn` when it moved but the new connection lacks some of those
 * (`lacks`), which a new sign-in on the connector's page adds; `refused` when the replacing connector refused it
 * (`reason`), so it stays where it was and the next deploy tries again.
 */
export const connectionMoveValidator = v.object({
  from: v.string(),
  to: v.union(v.string(), v.null()),
  status: v.union(v.literal("moved"), v.literal("needsSignIn"), v.literal("refused")),
  lacks: v.array(providedResource),
  reason: v.optional(v.string()),
});
export type ConnectionMove = Infer<typeof connectionMoveValidator>;

/**
 * The organization's record of its moved connections, which its `schema.ts` spreads in beside `resourceTables`. A
 * connection is named `<mount>:<the component's connection id>` on both sides, as bindings name it.
 */
export const connectionMoveTables = {
  connectionMoves: defineTable({ ...connectionMoveValidator.fields, at: v.number() }).index("by_from", ["from"]),
};

/** One connector being replaced by another: what the deploy reads off the old one and imports into the new one. */
export const connectionMoveStepValidator = v.object({
  from: v.object({ mount: v.string(), system: v.string(), provides: v.array(providedResource) }),
  to: v.object({ mount: v.string(), system: v.string() }),
  covers: v.array(providedResource),
  /** The old component's connection ids already moved, which the deploy leaves alone. A refused one is tried again. */
  done: v.array(v.object({ from: v.string(), to: v.string() })),
});
export type ConnectionMoveStep = Infer<typeof connectionMoveStepValidator>;

type MoveModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof connectionMoveTables, true>>;
/** The pins move with their connection, in the tables an organization has that gives `maybeRepositoryAccounts`. */
type MoveWithPinsModel = MoveModel & AccountModel;
const internalAction: ActionBuilder<MoveModel, "internal"> = internalActionGeneric;
const internalMutation: MutationBuilder<MoveWithPinsModel, "internal"> = internalMutationGeneric;
const internalQuery: QueryBuilder<MoveModel, "internal"> = internalQueryGeneric;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/**
 * Checks that every connector a connector replaces is installed, and is neither itself nor replaced twice, so a plan
 * never names a mount `installConnectors` didn't mount.
 */
export const checkConnectionMoveSources = (installed: ReadonlyArray<InstalledConnector>): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const replaced = new Set<string>();
  for (const connector of installed) {
    for (const source of connector.movesFrom) {
      if (source.mount === connector.mount) problems.push(`${connector.mount} replaces itself`);
      else if (!installed.some(({ mount }) => mount === source.mount))
        problems.push(`${connector.mount} replaces ${source.mount}, which installed.ts doesn't install`);
      if (replaced.has(source.mount)) problems.push(`${source.mount} is replaced by more than one connector`);
      replaced.add(source.mount);
    }
  }
  return problems;
};

/**
 * The functions that move the connections of connectors the organization is replacing (`movesFrom` in `installed.ts`).
 * The organization's deploy runs the move with the deployment's key, because the sealed credential and the grants are a
 * component's internal data, which no app function can read: `connectionMovePlan` says what to move, the deploy imports
 * each connection with `importMovedConnection`, copies its grants with `allowMovedConnection` (each calling the replacing
 * connector as this app, since a deploy key runs only internal functions), and records each result with
 * `recordConnectionMove`. Bindings follow with `workflows:moveBindings`.
 */
export const connectionMoveFunctions = (input: {
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
}) => {
  /** A connector a move imports into: only one installed as replacing another, never any other mount. */
  const replacing = <Type extends "action" | "mutation">(mount: string, name: "importSealed" | "allow") => {
    if (!input.installed.some((connector) => connector.mount === mount && connector.movesFrom.length > 0)) {
      throw new Error(`${mount} replaces no installed connector, so no connection moves into it`);
    }
    return componentFunction<Type>(input.components, { mount, module: "connection", name });
  };

  return {
    /** What the deploy moves now: each replaced connector with what it provided, the replacing one, and what's already moved. */
    connectionMovePlan: internalQuery({
      args: {},
      returns: v.array(connectionMoveStepValidator),
      handler: async (ctx) => {
        const steps: Array<ConnectionMoveStep> = [];
        const recorded = await ctx.db.query("connectionMoves").withIndex("by_creation_time").take(512);
        for (const connector of input.installed) {
          for (const source of connector.movesFrom) {
            const old = Option.getOrThrowWith(
              Array.findFirst(input.installed, ({ mount }) => mount === source.mount),
              () => new Error(`${connector.mount} replaces ${source.mount}, which installed.ts doesn't install`),
            );
            const provided = Schema.decodeUnknownSync(ProvidedTypes)(
              await ctx.runQuery(componentFunction<"query">(input.components, { mount: source.mount, module: "connection", name: "types" }), {}),
            );
            const prefix = `${source.mount}:`;
            steps.push({
              from: { mount: source.mount, system: old.identity.system, provides: provided.map(({ provider, type }) => ({ provider, resourceType: type })) },
              to: { mount: connector.mount, system: connector.identity.system },
              covers: source.covers.map(({ provider, resourceType }) => ({ provider, resourceType })),
              done: recorded.flatMap((move) =>
                move.from.startsWith(prefix) && move.status !== "refused"
                  ? Array.fromOption(Option.fromNullOr(move.to)).map((to) => ({ from: move.from, to }))
                  : [],
              ),
            });
          }
        }
        return steps;
      },
    }),
    /** Records all source connections represented by one import before the deploy rewrites any workflow bindings. */
    recordConnectionMove: internalMutation({
      args: { moves: v.array(connectionMoveValidator) },
      returns: v.null(),
      handler: async (ctx, { moves }) => {
        for (const move of moves) {
          const maybeExisting = Option.fromNullOr(
            await ctx.db
              .query("connectionMoves")
              .withIndex("by_from", (q) => q.eq("from", move.from))
              .unique(),
          );
          const maybeMovedTo = Option.flatMap(maybeExisting, (existing) => Option.fromNullOr(existing.to));
          const maybeNew = Option.filter(Option.fromNullOr(move.to), (to) => !Option.contains(maybeMovedTo, to));
          if (Option.isSome(maybeNew) && Option.isSome(input.maybeRepositoryAccounts))
            await input.maybeRepositoryAccounts.value.movePins(ctx, { from: move.from, to: maybeNew.value });
          const row = { ...move, at: Date.now() };
          await Option.match(maybeExisting, { onNone: () => ctx.db.insert("connectionMoves", row), onSome: ({ _id }) => ctx.db.replace(_id, row) });
        }
        return answerNull();
      },
    }),
    /** Every recorded move, for the deploy's report and the connectors page. Internal: it names connections, never a credential. */
    connectionMoves: internalQuery({
      args: {},
      returns: v.array(connectionMoveValidator),
      handler: async (ctx) =>
        (await ctx.db.query("connectionMoves").withIndex("by_creation_time").take(512)).map(({ _id, _creationTime, at: _at, ...move }) => move),
    }),
    /** Imports one moved connection into the connector replacing its old one, as this app, and answers what it answered. */
    importMovedConnection: internalAction({
      args: { mount: v.string(), connection: movedConnectionValidator },
      handler: async (ctx, { mount, connection }): Promise<unknown> => await ctx.runAction(replacing<"action">(mount, "importSealed"), connection),
    }),
    /** Gives a holder, on a moved connection, the grants it held on the replaced connector's connection, as this app. */
    allowMovedConnection: internalMutation({
      args: { mount: v.string(), connection: v.string(), organization: v.string(), holder: v.string(), grants: v.array(movedGrantValidator) },
      handler: async (ctx, { mount, ...grant }): Promise<unknown> => await ctx.runMutation(replacing<"mutation">(mount, "allow"), grant),
    }),
  };
};
