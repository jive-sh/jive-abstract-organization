import { Array, Data, Effect, Option, Record, Schema, Struct } from "effect";
import { WORKFLOW_FUNCTIONS_MODULE } from "../shared/organization-workflows";

export class ConnectionMoveFailed extends Data.TaggedError("ConnectionMoveFailed")<{ readonly step: string; readonly cause: unknown }> {
  override get message() {
    return `moving the organization's connections failed while ${this.step}: ${String(this.cause)}`;
  }
}

const ProvidedResource = Schema.Struct({ provider: Schema.String, resourceType: Schema.String });
type ProvidedResource = typeof ProvidedResource.Type;

/** What the server's `connectors:connectionMovePlan` answers (`connectionMoveStepValidator`). */
const MoveSteps = Schema.Array(
  Schema.Struct({
    from: Schema.Struct({ mount: Schema.String, system: Schema.String, provides: Schema.Array(ProvidedResource) }),
    to: Schema.Struct({ mount: Schema.String, system: Schema.String }),
    covers: Schema.Array(ProvidedResource),
    done: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  }),
);
type MoveStep = (typeof MoveSteps.Type)[number];

/** A row of an old connector component's `connections` table (`connectionTables` in jive-abstract-connector 0.9). */
const OldConnection = Schema.Struct({
  _id: Schema.String,
  organization: Schema.String,
  shared: Schema.OptionFromOptionalKey(Schema.Literal(true)),
  system: Schema.String,
  account: Schema.Struct({ id: Schema.String, name: Schema.String }),
  reach: Schema.Array(Schema.String),
  expiresAt: Schema.OptionFromNullOr(Schema.Number),
  refreshable: Schema.Boolean,
});
type OldConnection = typeof OldConnection.Type;
const SealedConnection = Schema.Struct({ sealed: Schema.String, keyVersion: Schema.Number });

/** A row of its `connectionUses` table: an organization a shared sign-in serves, and the reach it has there. */
const OldUse = Schema.Struct({ connection: Schema.String, organization: Schema.String, reach: Schema.Array(Schema.String) });
type OldUse = typeof OldUse.Type;

/** What a grant lets its holder do, as `connectors:allowMovedConnection` takes it. */
const Granted = Schema.Struct({
  resourceType: Schema.String,
  instance: Schema.String,
  permission: Schema.String,
  immutableId: Schema.OptionFromOptionalKey(Schema.String),
});
type Granted = typeof Granted.Type;
const sameGranted = Schema.toEquivalence(Granted);

/** A row of its `grants` table. */
const OldGrant = Schema.Struct({
  connection: Schema.String,
  holder: Schema.String,
  organization: Schema.OptionFromOptionalKey(Schema.String),
  ...Granted.fields,
});
type OldGrant = typeof OldGrant.Type;

/** What an old connector component holds for the organization: its connections, their uses and their grants. */
export interface OldConnectorData {
  readonly connections: ReadonlyArray<OldConnection>;
  readonly uses: ReadonlyArray<OldUse>;
  readonly grants: ReadonlyArray<OldGrant>;
}

/** One old connection the import stands for, and the resource types its old connector provided that the import lacks. */
interface ImportMember {
  readonly from: string;
  readonly lacks: ReadonlyArray<ProvidedResource>;
}

/**
 * One credential imported into a replacing connector: the old connection it is read from (`keeper`), every old
 * connection of the same account it stands for (`members`, the keeper among them), and the grants they held, per holder.
 */
export interface ConnectionImport {
  readonly to: { readonly mount: string; readonly system: string };
  readonly fromMount: string;
  readonly fromSystem: string;
  readonly keeper: OldConnection;
  readonly uses: ReadonlyArray<{ readonly organization: string; readonly reach: ReadonlyArray<string> }>;
  readonly resources: ReadonlyArray<ProvidedResource>;
  readonly members: ReadonlyArray<ImportMember>;
  readonly grants: ReadonlyArray<{ readonly organization: string; readonly holder: string; readonly grants: ReadonlyArray<Granted> }>;
}

const sameResource = (a: ProvidedResource, b: ProvidedResource) => a.provider === b.provider && a.resourceType === b.resourceType;
/** The items in groups of one key, the groups and each one's items in the order they came. */
const groupInOrder = <Item>(items: ReadonlyArray<Item>, keyOf: (item: Item) => string): ReadonlyArray<Array.NonEmptyReadonlyArray<Item>> => {
  const groups = new Map<string, Array.NonEmptyReadonlyArray<Item>>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, Option.match(Option.fromUndefinedOr(groups.get(key)), { onNone: () => [item], onSome: (group) => [...group, item] }));
  }
  return [...groups.values()];
};

const coversAll = (covers: ReadonlyArray<ProvidedResource>, wanted: ReadonlyArray<ProvidedResource>) =>
  wanted.every((one) => covers.some((covered) => sameResource(covered, one)));

/**
 * Which credentials to import, from the plan and what each old connector holds. A connection serves the organization
 * when it is its own or a shared sign-in with a use for it. Old connections of one account moving to one connector
 * become one connection there, since a connector keeps one connection per account: the credential kept is the one whose
 * coverage includes every other's, or else the first in `installed.ts`'s order, and each old connection records what
 * of its old connector's resource types the kept credential lacks.
 */
export const planConnectionImports = (input: {
  readonly organization: string;
  readonly steps: ReadonlyArray<MoveStep>;
  readonly held: Readonly<Record<string, OldConnectorData>>;
}): ReadonlyArray<ConnectionImport> => {
  const candidates = input.steps.flatMap((step) =>
    Array.fromOption(Record.get(input.held, step.from.mount)).flatMap((held) =>
      held.connections.flatMap((connection) => {
        if (step.done.some(({ from }) => from === `${step.from.mount}:${connection._id}`)) return [];
        const uses = held.uses.filter((use) => use.connection === connection._id && use.organization === input.organization);
        if (Option.isSome(connection.shared) ? uses.length === 0 : connection.organization !== input.organization) return [];
        return [{ step, connection, uses, held }];
      }),
    ),
  );
  const byAccount = groupInOrder(candidates, ({ step, connection }) =>
    JSON.stringify({ to: step.to.mount, owner: connection.organization, account: connection.account.id }),
  );
  return byAccount.map((group) => {
    const keeper = Option.getOrElse(
      Array.findFirst(group, (one) => group.every((other) => coversAll(one.step.covers, other.step.covers))),
      () => Array.headNonEmpty(group),
    );
    const held = group.flatMap((member) =>
      member.held.grants.filter(
        (grant) => grant.connection === member.connection._id && Option.getOrElse(grant.organization, () => input.organization) === input.organization,
      ),
    );
    const grants = groupInOrder(held, ({ holder }) => holder).map((ofHolder) => ({
      organization: input.organization,
      holder: Array.headNonEmpty(ofHolder).holder,
      grants: Array.dedupeWith(ofHolder.map(Struct.pick(["resourceType", "instance", "permission", "immutableId"])), sameGranted),
    }));
    return {
      to: keeper.step.to,
      fromMount: keeper.step.from.mount,
      fromSystem: keeper.step.from.system,
      keeper: keeper.connection,
      uses: keeper.uses.map(({ organization, reach }) => ({ organization, reach })),
      resources: keeper.step.covers,
      members: group.map((member) => ({
        from: `${member.step.from.mount}:${member.connection._id}`,
        lacks: member.step.from.provides.filter((provided) => !keeper.step.covers.some((covered) => sameResource(covered, provided))),
      })),
      grants,
    };
  });
};

/** What a replacing connector's `connection:importSealed` answers. */
const Imported = Schema.Union([
  Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

/** How the deploy reaches the organization's server with the deployment's key: a table of a component, and any function. */
export interface DeploymentAccess {
  readTable(input: { readonly component: string; readonly table: string }): Effect.fn.Return<ReadonlyArray<unknown>, unknown>;
  /** Runs a function of the app, or of the component named, internal ones included, as the deployment's admin. */
  call(input: {
    readonly maybeComponent: Option.Option<string>;
    readonly name: string;
    readonly args: Readonly<Record<string, unknown>>;
  }): Effect.fn.Return<unknown, unknown>;
}

/** How one old connection ended up, as `connectors:recordConnectionMove` records it. */
const ConnectionMoveResult = Schema.Struct({
  from: Schema.String,
  to: Schema.OptionFromNullOr(Schema.String),
  status: Schema.Literals(["moved", "needsSignIn", "refused"]),
  lacks: Schema.Array(ProvidedResource),
  reason: Schema.OptionFromOptionalKey(Schema.String),
});
export type ConnectionMoveResult = typeof ConnectionMoveResult.Type;

const encodeMoveResults = Schema.encodeSync(Schema.Array(ConnectionMoveResult));
const encodeGranted = Schema.encodeSync(Schema.Array(Granted));
const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: OldConnection.fields.expiresAt }));

const failed = (step: string) => (cause: unknown) => new ConnectionMoveFailed({ step, cause });

/**
 * Moves every connection of a connector the organization replaces into the connector replacing it, as the server's own
 * `connectionMovePlan` says, without the credential leaving sealed form: each is read sealed from the old component,
 * imported by the new one through the app (`connectors:importMovedConnection`, which calls its `connection:importSealed`
 * to re-seal it for its own system), given the grants the old connections held (`connectors:allowMovedConnection`),
 * recorded, and its bindings moved. The deploy's key runs only the app's internal functions and reads tables: the
 * replacing connector's own functions are the app's to call. A connection the new connector refuses is recorded as refused
 * and stays where it was; the next deploy tries it again. Answers every result.
 */
export const moveConnections = function* (input: {
  readonly organization: string;
  readonly access: DeploymentAccess;
}): Effect.fn.Return<ReadonlyArray<ConnectionMoveResult>, ConnectionMoveFailed> {
  const { access } = input;
  const planned = yield* Effect.mapError(
    Effect.gen(() => access.call({ maybeComponent: Option.none(), name: "connectors:connectionMovePlan", args: {} })),
    failed("reading the plan"),
  );
  const steps = yield* Effect.mapError(Schema.decodeUnknownEffect(MoveSteps)(planned), failed("reading the plan"));
  if (steps.length === 0) return [];
  const moveBindings = ({ from, to }: { readonly from: string; readonly to: string }) =>
    Effect.mapError(
      Effect.gen(() =>
        access.call({
          maybeComponent: Option.none(),
          name: `${WORKFLOW_FUNCTIONS_MODULE}:moveBindings`,
          args: { from, to },
        }),
      ),
      failed(`moving the bindings on ${from}`),
    );
  // A previous deploy may have stopped after recording the import, or the manifest may have bound the old id again.
  for (const step of steps) {
    for (const moved of step.done) yield* moveBindings(moved);
  }
  const reading: Array<readonly [string, OldConnectorData]> = [];
  for (const mount of new Set(steps.map((step) => step.from.mount))) {
    const read = <S extends Schema.Top>(table: string, schema: S) =>
      Effect.flatMap(
        Effect.mapError(
          Effect.gen(() => access.readTable({ component: mount, table })),
          failed(`reading ${mount}'s ${table}`),
        ),
        (rows) =>
          Effect.mapError(Schema.decodeUnknownEffect(Schema.Array(schema))(rows), () =>
            failed(`reading ${mount}'s ${table}`)("the connector returned an unexpected row"),
          ),
      );
    reading.push([
      mount,
      { connections: yield* read("connections", OldConnection), uses: yield* read("connectionUses", OldUse), grants: yield* read("grants", OldGrant) },
    ]);
  }
  const held = Object.fromEntries(reading);
  const results: Array<ConnectionMoveResult> = [];
  for (const one of planConnectionImports({ organization: input.organization, steps, held })) {
    const old = yield* Effect.mapError(
      Effect.gen(() =>
        access.call({
          maybeComponent: Option.some(one.fromMount),
          name: "connection:sealedOf",
          args: { connection: one.keeper._id, organization: input.organization },
        }),
      ),
      failed(`reading a sealed connection from ${one.fromMount}`),
    );
    const sealed = yield* Effect.mapError(Schema.decodeUnknownEffect(SealedConnection)(old), () =>
      failed(`reading a sealed connection from ${one.fromMount}`)("the connection is missing or cannot be read"),
    );
    // Through the app's own internal function: a deploy key may run only internal functions, and `importSealed` is a
    // connector's public function, which only the installing app calls.
    const answer = yield* Effect.mapError(
      Effect.gen(() =>
        access.call({
          maybeComponent: Option.none(),
          name: "connectors:importMovedConnection",
          args: {
            mount: one.to.mount,
            connection: {
              organization: one.keeper.organization,
              fromSystem: one.fromSystem,
              ...sealed,
              ...encodeExpiry({ expiresAt: one.keeper.expiresAt }),
              refreshable: one.keeper.refreshable,
              account: one.keeper.account,
              reach: [...one.keeper.reach],
              ...(Option.isSome(one.keeper.shared) ? { uses: one.uses.map(({ organization, reach }) => ({ organization, reach: [...reach] })) } : {}),
              resources: one.resources.map(({ provider, resourceType }) => ({ provider, resourceType })),
            },
          },
        }),
      ),
      failed(`importing a connection into ${one.to.mount}`),
    );
    const imported = yield* Effect.mapError(Schema.decodeUnknownEffect(Imported)(answer), failed(`importing a connection into ${one.to.mount}`));
    const moved: ReadonlyArray<ConnectionMoveResult> =
      imported.status === "refused"
        ? one.members.map((member) => ({ from: member.from, to: Option.none(), status: "refused", lacks: member.lacks, reason: Option.some(imported.reason) }))
        : one.members.map((member) => ({
            from: member.from,
            to: Option.some(`${one.to.mount}:${imported.connection}`),
            status: member.lacks.length === 0 ? "moved" : "needsSignIn",
            lacks: member.lacks,
            reason: Option.none(),
          }));
    if (imported.status === "connected") {
      for (const { organization, holder, grants } of one.grants) {
        yield* Effect.mapError(
          Effect.gen(() =>
            access.call({
              maybeComponent: Option.none(),
              name: "connectors:allowMovedConnection",
              args: { mount: one.to.mount, connection: imported.connection, organization, holder, grants: encodeGranted(grants) },
            }),
          ),
          failed(`copying ${holder}'s grants into ${one.to.mount}`),
        );
      }
    }
    yield* Effect.mapError(
      Effect.gen(() =>
        access.call({
          maybeComponent: Option.none(),
          name: "connectors:recordConnectionMove",
          args: { moves: encodeMoveResults(moved) },
        }),
      ),
      failed(`recording the move from ${one.fromMount}`),
    );
    for (const result of moved) {
      if (Option.isSome(result.to)) yield* moveBindings({ from: result.from, to: result.to.value });
      results.push(result);
    }
  }
  return results;
};
