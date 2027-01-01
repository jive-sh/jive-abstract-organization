import {
  defineTable,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  type DataModelFromSchemaDefinition,
  type GenericDatabaseReader,
  type GenericDatabaseWriter,
  type MutationBuilder,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Record } from "effect";
import type { GatewayNonceRecord } from "./auth";
import { decodeConnectionProjectionDelta, type ConnectionProjectionDelta, type ConnectionProjectionRecord, type GatewaySetupStepState } from "./protocol";

/**
 * Reactive local connection metadata projection tables and functions in Convex (`#82`).
 *
 * Maintains compact, secret-free connection metadata (`connectorProjections`), per-connector schema/cursor metadata
 * (`connectorProjectionSchemas`), and atomic replay nonces (`gatewayCallbackNonces`) so `connectors:discover`,
 * `connectors:groups`, and UI views read purely from Convex with zero outbound Cloudflare Worker fan-out.
 *
 * Every Convex query in this module is strictly indexed and bounded with `.take(...)`, `.unique()`, or `.first()`
 * (never unbounded table scans).
 */

/** Default Convex module name exporting `connectorProjectionFunctions`. */
export const DEFAULT_GATEWAY_PROJECTION_MODULE = "gatewayProjection";

/** Default bounded page size for projected connection queries. */
export const DEFAULT_PROJECTION_LIST_LIMIT = 128;

/** Hard upper bound on items returned by a single projected connection query. */
export const MAX_PROJECTION_LIST_LIMIT = 512;

const MAX_SNAPSHOT_RECONCILE_ROWS = 512;
const MAX_CONNECTOR_SCHEMA_ROWS = 256;
const NONCE_PRUNE_BATCH_SIZE = 32;

export const gatewayResourceTypeRefValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
});
export type ProjectedResourceTypeRef = Infer<typeof gatewayResourceTypeRefValidator>;

export const gatewayAccountStatusValidator = v.union(
  v.object({ _tag: v.literal("Connected") }),
  v.object({ _tag: v.literal("SetupIncomplete"), missing: v.array(v.string()) }),
  v.object({ _tag: v.literal("SignInExpired") }),
);
export type ProjectedAccountStatus = Infer<typeof gatewayAccountStatusValidator>;

export const gatewaySetupStepStateValidator = v.union(
  v.object({
    _tag: v.literal("OrganizationPasskey"),
    step: v.string(),
    rpId: v.string(),
    instructions: v.string(),
    url: v.optional(v.string()),
    signerConfigured: v.boolean(),
    completedAt: v.optional(v.number()),
  }),
  v.object({
    _tag: v.literal("OrganizationSshKey"),
    step: v.string(),
    keyTitle: v.string(),
    instructions: v.string(),
    url: v.optional(v.string()),
    sshPublicKey: v.optional(v.string()),
    canAutomate: v.optional(v.boolean()),
    completedAt: v.optional(v.number()),
  }),
);
export type ProjectedSetupStepState = Infer<typeof gatewaySetupStepStateValidator>;

export const projectedConnectionFields = {
  organization: v.string(),
  connector: v.string(),
  mount: v.string(),
  system: v.string(),
  connection: v.string(),
  connectionId: v.string(),
  account: v.object({
    id: v.string(),
    name: v.string(),
  }),
  method: v.optional(v.string()),
  reach: v.array(v.string()),
  enabledResources: v.array(gatewayResourceTypeRefValidator),
  status: gatewayAccountStatusValidator,
  setupSteps: v.array(gatewaySetupStepStateValidator),
  connectedAt: v.number(),
  updatedAt: v.number(),
  expiresAt: v.optional(v.number()),
  version: v.number(),
  sequence: v.number(),
  schemaVersion: v.optional(v.number()),
};

export const projectedConnectionValidator = v.object(projectedConnectionFields);
export type ProjectedConnection = Infer<typeof projectedConnectionValidator>;

export const projectedProviderSummaryValidator = v.object({
  provider: v.string(),
  resourceTypes: v.array(v.string()),
});
export type ProjectedProviderSummary = Infer<typeof projectedProviderSummaryValidator>;

export const projectedSchemaFields = {
  organization: v.string(),
  connector: v.string(),
  mount: v.string(),
  system: v.string(),
  schemaVersion: v.number(),
  headSequence: v.number(),
  providers: v.array(projectedProviderSummaryValidator),
  schemaJson: v.optional(v.string()),
  updatedAt: v.number(),
};

export const projectedSchemaValidator = v.object(projectedSchemaFields);
export type ProjectedConnectorSchema = Infer<typeof projectedSchemaValidator>;

export const connectionProjectionRecordValidator = v.object({
  connection: v.string(),
  connector: v.string(),
  organization: v.string(),
  account: v.object({
    id: v.string(),
    name: v.string(),
  }),
  method: v.optional(v.string()),
  reach: v.array(v.string()),
  resources: v.array(gatewayResourceTypeRefValidator),
  status: gatewayAccountStatusValidator,
  setup: v.array(gatewaySetupStepStateValidator),
  connectedAt: v.number(),
  updatedAt: v.number(),
  expiresAt: v.optional(v.number()),
  version: v.number(),
});

export const connectionProjectionDeltaValidator = v.union(
  v.object({
    kind: v.literal("upsert"),
    sequence: v.number(),
    record: connectionProjectionRecordValidator,
  }),
  v.object({
    kind: v.literal("delete"),
    sequence: v.number(),
    connector: v.string(),
    organization: v.string(),
    connection: v.string(),
    deletedAt: v.number(),
  }),
  v.object({
    kind: v.literal("snapshot"),
    sequence: v.number(),
    organization: v.string(),
    connector: v.optional(v.string()),
    records: v.array(connectionProjectionRecordValidator),
  }),
);
export type WireConnectionProjectionDelta = Infer<typeof connectionProjectionDeltaValidator>;

export const applyProjectionDeltaResultValidator = v.union(
  v.object({
    status: v.literal("applied"),
    applied: v.number(),
    skipped: v.number(),
    deleted: v.number(),
  }),
  v.object({
    status: v.literal("stale"),
    applied: v.number(),
    skipped: v.number(),
    deleted: v.number(),
  }),
  v.object({
    status: v.literal("rejected"),
    reason: v.string(),
  }),
);
export type ApplyProjectionDeltaResult = Infer<typeof applyProjectionDeltaResultValidator>;

export const applyProjectionDeltasResultValidator = v.object({
  applied: v.number(),
  skipped: v.number(),
  deleted: v.number(),
  rejected: v.number(),
});
export type ApplyProjectionDeltasResult = Infer<typeof applyProjectionDeltasResultValidator>;

export const listProjectedConnectionsResultValidator = v.object({
  connections: v.array(projectedConnectionValidator),
  hasMore: v.boolean(),
});
export type ListProjectedConnectionsResult = Infer<typeof listProjectedConnectionsResultValidator>;

export const upsertProjectionSchemaResultValidator = v.union(
  v.object({
    status: v.literal("applied"),
    schemaVersion: v.number(),
  }),
  v.object({
    status: v.literal("stale"),
    currentSchemaVersion: v.number(),
  }),
);
export type UpsertProjectionSchemaResult = Infer<typeof upsertProjectionSchemaResultValidator>;

/**
 * Convex tables backing reactive zero-fanout connection metadata projections and inbound callback replay protection.
 */
export const connectorProjectionTables = {
  connectorProjections: defineTable(projectedConnectionFields)
    .index("by_organization", ["organization"])
    .index("by_organization_connector", ["organization", "connector"])
    .index("by_organization_connection_id", ["organization", "connectionId"])
    .index("by_organization_connector_connection", ["organization", "connector", "connection"]),
  connectorProjectionSchemas: defineTable(projectedSchemaFields)
    .index("by_organization", ["organization"])
    .index("by_organization_connector", ["organization", "connector"]),
  gatewayCallbackNonces: defineTable({
    orgUuid: v.string(),
    direction: v.union(v.literal("org->gateway"), v.literal("gateway->org")),
    keyId: v.string(),
    nonce: v.string(),
    expiresAtMs: v.number(),
    recordedAtMs: v.number(),
  })
    .index("by_org_direction_nonce", ["orgUuid", "direction", "nonce"])
    .index("by_expires_at", ["expiresAtMs"]),
};

export type ConnectorProjectionModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof connectorProjectionTables, true>>;

export type ConnectorProjectionDbReader = GenericDatabaseReader<ConnectorProjectionModel>;
export type ConnectorProjectionDbWriter = GenericDatabaseWriter<ConnectorProjectionModel>;

const internalQuery: QueryBuilder<ConnectorProjectionModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<ConnectorProjectionModel, "internal"> = internalMutationGeneric;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

const toProjectedSetupStep = (step: GatewaySetupStepState): ProjectedSetupStepState => {
  if (step._tag === "OrganizationPasskey") {
    return {
      _tag: "OrganizationPasskey",
      step: step.step,
      rpId: step.rpId,
      instructions: step.instructions,
      signerConfigured: step.signerConfigured,
      ...Record.getSomes({ url: step.url }),
      ...Record.getSomes({ completedAt: step.completedAt }),
    };
  }
  return {
    _tag: "OrganizationSshKey",
    step: step.step,
    keyTitle: step.keyTitle,
    instructions: step.instructions,
    ...Record.getSomes({ url: step.url, sshPublicKey: step.sshPublicKey }),
    ...Record.getSomes({ canAutomate: step.canAutomate }),
    ...Record.getSomes({ completedAt: step.completedAt }),
  };
};

const toProjectedAccountStatus = (status: ConnectionProjectionRecord["status"]): ProjectedAccountStatus => {
  if (status._tag === "SetupIncomplete") {
    return { _tag: "SetupIncomplete", missing: [...status.missing] };
  }
  return status._tag === "Connected" ? { _tag: "Connected" } : { _tag: "SignInExpired" };
};

const stripSystemFields = (doc: ProjectedConnection): ProjectedConnection => ({
  organization: doc.organization,
  connector: doc.connector,
  mount: doc.mount,
  system: doc.system,
  connection: doc.connection,
  connectionId: doc.connectionId,
  account: doc.account,
  ...Record.getSomes({ method: Option.fromUndefinedOr(doc.method) }),
  reach: [...doc.reach],
  enabledResources: doc.enabledResources.map(({ provider, resourceType }) => ({ provider, resourceType })),
  status: doc.status,
  setupSteps: [...doc.setupSteps],
  connectedAt: doc.connectedAt,
  updatedAt: doc.updatedAt,
  ...Record.getSomes({ expiresAt: Option.fromUndefinedOr(doc.expiresAt) }),
  version: doc.version,
  sequence: doc.sequence,
  ...Record.getSomes({ schemaVersion: Option.fromUndefinedOr(doc.schemaVersion) }),
});

const stripSchemaSystemFields = (doc: ProjectedConnectorSchema): ProjectedConnectorSchema => ({
  organization: doc.organization,
  connector: doc.connector,
  mount: doc.mount,
  system: doc.system,
  schemaVersion: doc.schemaVersion,
  headSequence: doc.headSequence,
  providers: doc.providers.map(({ provider, resourceTypes }) => ({ provider, resourceTypes: [...resourceTypes] })),
  ...Record.getSomes({ schemaJson: Option.fromUndefinedOr(doc.schemaJson) }),
  updatedAt: doc.updatedAt,
});

const clampLimit = (maybeLimit: Option.Option<number>): number => {
  const raw = Option.getOrElse(maybeLimit, () => DEFAULT_PROJECTION_LIST_LIMIT);
  if (!Number.isFinite(raw) || raw < 1) {
    return 1;
  }
  return Math.min(Math.floor(raw), MAX_PROJECTION_LIST_LIMIT);
};

const buildProjectionRow = (
  record: ConnectionProjectionRecord,
  sequence: number,
  maybeSchemaVersion: Option.Option<number>,
  maybeMountOverride: Option.Option<string>,
): ProjectedConnection => {
  const mount = Option.getOrElse(maybeMountOverride, () => record.connector);
  return {
    organization: record.organization,
    connector: record.connector,
    mount,
    system: record.connector,
    connection: record.connection,
    connectionId: `${mount}:${record.connection}`,
    account: { id: record.account.id, name: record.account.name },
    ...Record.getSomes({ method: record.method }),
    reach: [...record.reach],
    enabledResources: record.resources.map(({ provider, resourceType }) => ({ provider, resourceType })),
    status: toProjectedAccountStatus(record.status),
    setupSteps: record.setup.map(toProjectedSetupStep),
    connectedAt: record.connectedAt,
    updatedAt: record.updatedAt,
    ...Record.getSomes({ expiresAt: record.expiresAt }),
    version: record.version,
    sequence,
    ...Record.getSomes({ schemaVersion: maybeSchemaVersion }),
  };
};

interface AdvanceConnectorCursorInput {
  readonly organization: string;
  readonly connector: string;
  readonly mount: string;
  readonly sequence: number;
  readonly maybeSchemaVersion: Option.Option<number>;
  readonly nowMs: number;
}

const advanceConnectorCursor = async (db: ConnectorProjectionDbWriter, input: AdvanceConnectorCursorInput): Promise<Option.Option<number>> => {
  const maybeExisting = Option.fromNullOr(
    await db
      .query("connectorProjectionSchemas")
      .withIndex("by_organization_connector", (q) => q.eq("organization", input.organization).eq("connector", input.connector))
      .unique(),
  );
  if (Option.isNone(maybeExisting)) {
    const schemaVersion = Option.getOrElse(input.maybeSchemaVersion, () => 0);
    await db.insert("connectorProjectionSchemas", {
      organization: input.organization,
      connector: input.connector,
      mount: input.mount,
      system: input.connector,
      schemaVersion,
      headSequence: input.sequence,
      providers: [],
      updatedAt: input.nowMs,
    });
    return Option.some(schemaVersion);
  }
  const existing = maybeExisting.value;
  const nextHeadSequence = Math.max(existing.headSequence, input.sequence);
  const nextSchemaVersion = Option.match(input.maybeSchemaVersion, {
    onNone: () => existing.schemaVersion,
    onSome: (incoming) => Math.max(existing.schemaVersion, incoming),
  });
  if (nextHeadSequence !== existing.headSequence || nextSchemaVersion !== existing.schemaVersion) {
    await db.patch(existing._id, {
      headSequence: nextHeadSequence,
      schemaVersion: nextSchemaVersion,
      updatedAt: input.nowMs,
    });
  }
  return Option.some(nextSchemaVersion);
};

const queryProjectedConnections = async (db: ConnectorProjectionDbReader, organization: string, maybeConnector: Option.Option<string>, limit: number) => {
  if (Option.isSome(maybeConnector)) {
    const connector = maybeConnector.value;
    return await db
      .query("connectorProjections")
      .withIndex("by_organization_connector", (q) => q.eq("organization", organization).eq("connector", connector))
      .take(limit);
  }
  return await db
    .query("connectorProjections")
    .withIndex("by_organization", (q) => q.eq("organization", organization))
    .take(limit);
};

export interface ApplyProjectionDeltaDbInput {
  readonly organization: string;
  readonly delta: ConnectionProjectionDelta;
  readonly maybeSchemaVersion: Option.Option<number>;
  readonly maybeMountByConnector: Option.Option<Readonly<Record<string, string>>>;
  readonly nowMs: number;
}

const mountOverrideFor = (maybeMountByConnector: Option.Option<Readonly<Record<string, string>>>, connector: string): Option.Option<string> => {
  return Option.flatMap(maybeMountByConnector, (mapping) => Option.fromUndefinedOr(mapping[connector]));
};

/**
 * Atomically applies one `ConnectionProjectionDelta` (`upsert`, `delete`, or `snapshot`) inside a Convex mutation
 * transaction, enforcing strict organization scoping and monotonic `sequence` / `version` / `schemaVersion` guards.
 */
export async function applyProjectionDeltaInDb(db: ConnectorProjectionDbWriter, input: ApplyProjectionDeltaDbInput): Promise<ApplyProjectionDeltaResult> {
  const { organization, delta, maybeSchemaVersion, maybeMountByConnector, nowMs } = input;

  if (delta.kind === "upsert") {
    const { record } = delta;
    if (record.organization !== organization) {
      return { status: "rejected", reason: "organization_mismatch" };
    }
    const maybeExisting = Option.fromNullOr(
      await db
        .query("connectorProjections")
        .withIndex("by_organization_connector_connection", (q) => {
          return q.eq("organization", organization).eq("connector", record.connector).eq("connection", record.connection);
        })
        .unique(),
    );
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      const maybeExistingSchemaVersion = Option.fromUndefinedOr(existing.schemaVersion);
      const isStaleSequence = existing.sequence > delta.sequence;
      const isStaleVersion = existing.sequence === delta.sequence && existing.version > record.version;
      const isStaleSchema =
        Option.isSome(maybeSchemaVersion) &&
        Option.isSome(maybeExistingSchemaVersion) &&
        existing.sequence >= delta.sequence &&
        maybeExistingSchemaVersion.value > maybeSchemaVersion.value;
      if (isStaleSequence || isStaleVersion || isStaleSchema) {
        return { status: "stale", applied: 0, skipped: 1, deleted: 0 };
      }
    }

    const maybeMountOverride = mountOverrideFor(maybeMountByConnector, record.connector);
    const mount = Option.getOrElse(maybeMountOverride, () => record.connector);
    const maybeEffectiveSchemaVersion = await advanceConnectorCursor(db, {
      organization,
      connector: record.connector,
      mount,
      sequence: delta.sequence,
      maybeSchemaVersion,
      nowMs,
    });
    const maybeRowSchemaVersion = Option.orElse(maybeSchemaVersion, () => maybeEffectiveSchemaVersion);
    const row = buildProjectionRow(record, delta.sequence, maybeRowSchemaVersion, maybeMountOverride);
    if (Option.isNone(maybeExisting)) {
      await db.insert("connectorProjections", row);
    } else {
      await db.replace(maybeExisting.value._id, row);
    }
    return { status: "applied", applied: 1, skipped: 0, deleted: 0 };
  }

  if (delta.kind === "delete") {
    if (delta.organization !== organization) {
      return { status: "rejected", reason: "organization_mismatch" };
    }
    const maybeExisting = Option.fromNullOr(
      await db
        .query("connectorProjections")
        .withIndex("by_organization_connector_connection", (q) => {
          return q.eq("organization", organization).eq("connector", delta.connector).eq("connection", delta.connection);
        })
        .unique(),
    );
    if (Option.isSome(maybeExisting) && maybeExisting.value.sequence > delta.sequence) {
      return { status: "stale", applied: 0, skipped: 1, deleted: 0 };
    }
    const mount = Option.getOrElse(mountOverrideFor(maybeMountByConnector, delta.connector), () => delta.connector);
    await advanceConnectorCursor(db, {
      organization,
      connector: delta.connector,
      mount,
      sequence: delta.sequence,
      maybeSchemaVersion,
      nowMs,
    });
    if (Option.isSome(maybeExisting)) {
      await db.delete(maybeExisting.value._id);
      return { status: "applied", applied: 1, skipped: 0, deleted: 1 };
    }
    return { status: "applied", applied: 1, skipped: 0, deleted: 0 };
  }

  // Authoritative snapshot replace (scoped to one connector when `delta.connector` is Some, or org-wide when None).
  if (delta.organization !== organization) {
    return { status: "rejected", reason: "organization_mismatch" };
  }
  for (const record of delta.records) {
    if (record.organization !== organization) {
      return { status: "rejected", reason: "organization_mismatch" };
    }
    if (Option.isSome(delta.connector) && record.connector !== delta.connector.value) {
      return { status: "rejected", reason: "connector_scope_mismatch" };
    }
  }

  if (Option.isSome(delta.connector)) {
    const scopedConnector = delta.connector.value;
    const maybeSchemaRow = Option.fromNullOr(
      await db
        .query("connectorProjectionSchemas")
        .withIndex("by_organization_connector", (q) => q.eq("organization", organization).eq("connector", scopedConnector))
        .unique(),
    );
    if (Option.isSome(maybeSchemaRow) && maybeSchemaRow.value.headSequence > delta.sequence) {
      return { status: "stale", applied: 0, skipped: 1, deleted: 0 };
    }
  } else {
    const schemaRows = await db
      .query("connectorProjectionSchemas")
      .withIndex("by_organization", (q) => q.eq("organization", organization))
      .take(MAX_CONNECTOR_SCHEMA_ROWS);
    const hasNewerHead = schemaRows.some((row) => row.headSequence > delta.sequence);
    if (hasNewerHead) {
      return { status: "stale", applied: 0, skipped: 1, deleted: 0 };
    }
  }

  const existingRows = await queryProjectedConnections(db, organization, delta.connector, MAX_SNAPSHOT_RECONCILE_ROWS);

  const incomingKeys = new Set<string>();
  const touchedConnectors = new Set<string>();
  if (Option.isSome(delta.connector)) {
    touchedConnectors.add(delta.connector.value);
  }

  const existingByKey = new Map<string, (typeof existingRows)[number]>();
  for (const existing of existingRows) {
    existingByKey.set(`${existing.connector}:${existing.connection}`, existing);
    touchedConnectors.add(existing.connector);
  }

  let applied = 0;
  let skipped = 0;
  let deleted = 0;

  for (const record of delta.records) {
    const key = `${record.connector}:${record.connection}`;
    incomingKeys.add(key);
    touchedConnectors.add(record.connector);
    const maybeMountOverride = mountOverrideFor(maybeMountByConnector, record.connector);
    const maybeExisting = Option.fromUndefinedOr(existingByKey.get(key));
    if (Option.isSome(maybeExisting) && maybeExisting.value.sequence > delta.sequence) {
      skipped += 1;
      continue;
    }
    const row = buildProjectionRow(record, delta.sequence, maybeSchemaVersion, maybeMountOverride);
    if (Option.isNone(maybeExisting)) {
      await db.insert("connectorProjections", row);
    } else {
      await db.replace(maybeExisting.value._id, row);
    }
    applied += 1;
  }

  for (const existing of existingRows) {
    const key = `${existing.connector}:${existing.connection}`;
    if (!incomingKeys.has(key) && existing.sequence <= delta.sequence) {
      await db.delete(existing._id);
      deleted += 1;
    }
  }

  for (const connector of touchedConnectors) {
    const mount = Option.getOrElse(mountOverrideFor(maybeMountByConnector, connector), () => connector);
    await advanceConnectorCursor(db, {
      organization,
      connector,
      mount,
      sequence: delta.sequence,
      maybeSchemaVersion,
      nowMs,
    });
  }

  return { status: "applied", applied, skipped, deleted };
}

export interface UpsertProjectionSchemaDbInput {
  readonly organization: string;
  readonly connector: string;
  readonly mount: string;
  readonly system: string;
  readonly schemaVersion: number;
  readonly providers: ReadonlyArray<ProjectedProviderSummary>;
  readonly maybeSchemaJson: Option.Option<string>;
  readonly nowMs: number;
}

type ProjectionDbWriter = ConnectorProjectionDbWriter;

/**
 * Updates cached connector provider schema metadata in `connectorProjectionSchemas`, enforcing a monotonic
 * `schemaVersion` guard so stale updates can never regress the schema cache.
 */
export async function upsertProjectionSchemaInDb(db: ProjectionDbWriter, input: UpsertProjectionSchemaDbInput): Promise<UpsertProjectionSchemaResult> {
  const maybeExisting = Option.fromNullOr(
    await db
      .query("connectorProjectionSchemas")
      .withIndex("by_organization_connector", (q) => q.eq("organization", input.organization).eq("connector", input.connector))
      .unique(),
  );
  if (Option.isSome(maybeExisting) && maybeExisting.value.schemaVersion > input.schemaVersion) {
    return { status: "stale", currentSchemaVersion: maybeExisting.value.schemaVersion };
  }
  const providers = input.providers.map(({ provider, resourceTypes }) => ({ provider, resourceTypes: [...resourceTypes] }));
  const row = {
    organization: input.organization,
    connector: input.connector,
    mount: input.mount,
    system: input.system,
    schemaVersion: input.schemaVersion,
    headSequence: Option.match(maybeExisting, { onNone: () => 0, onSome: (existing) => existing.headSequence }),
    providers,
    ...Record.getSomes({ schemaJson: input.maybeSchemaJson }),
    updatedAt: input.nowMs,
  };
  if (Option.isNone(maybeExisting)) {
    await db.insert("connectorProjectionSchemas", row);
  } else {
    await db.replace(maybeExisting.value._id, row);
  }
  return { status: "applied", schemaVersion: input.schemaVersion };
}

export interface ListProjectedConnectionsDbInput {
  readonly organization: string;
  readonly maybeConnector: Option.Option<string>;
  readonly maybeLimit: Option.Option<number>;
}

/**
 * Zero-fanout reactive read of projected connections for `organization` (optionally scoped to one connector).
 * Strictly uses indexed `.take(...)` queries (never unbounded table scans).
 */
export async function listProjectedConnectionsInDb(
  db: ConnectorProjectionDbReader,
  input: ListProjectedConnectionsDbInput,
): Promise<ListProjectedConnectionsResult> {
  const limit = clampLimit(input.maybeLimit);
  const fetchCount = limit + 1;
  const rows = await queryProjectedConnections(db, input.organization, input.maybeConnector, fetchCount);

  const hasMore = rows.length > limit;
  const trimmed = hasMore ? rows.slice(0, limit) : rows;
  const connections = trimmed.map(stripSystemFields).sort((left, right) => left.connectionId.localeCompare(right.connectionId));
  return { connections, hasMore };
}

export interface GetProjectedConnectionDbInput {
  readonly organization: string;
  readonly connectionId: string;
}

/** Zero-fanout reactive point lookup for a single projected connection by `(organization, connectionId)`. */
export async function getProjectedConnectionInDb(
  db: ConnectorProjectionDbReader,
  input: GetProjectedConnectionDbInput,
): Promise<Option.Option<ProjectedConnection>> {
  const maybeRow = Option.fromNullOr(
    await db
      .query("connectorProjections")
      .withIndex("by_organization_connection_id", (q) => q.eq("organization", input.organization).eq("connectionId", input.connectionId))
      .unique(),
  );
  return Option.map(maybeRow, stripSystemFields);
}

/** Zero-fanout reactive list of projected connector schemas for `organization` using indexed `.take(...)`. */
export async function listProjectionSchemasInDb(db: ConnectorProjectionDbReader, organization: string): Promise<Array<ProjectedConnectorSchema>> {
  const rows = await db
    .query("connectorProjectionSchemas")
    .withIndex("by_organization", (q) => q.eq("organization", organization))
    .take(MAX_CONNECTOR_SCHEMA_ROWS);
  return rows.map(stripSchemaSystemFields).sort((left, right) => left.connector.localeCompare(right.connector));
}

/**
 * Atomically checks and records a signed Gateway callback nonce in `gatewayCallbackNonces`.
 * Returns `true` if fresh and recorded; returns `false` if an unexpired matching nonce already exists (replay).
 */
export async function recordGatewayNonceInDb(db: ConnectorProjectionDbWriter, record: GatewayNonceRecord): Promise<boolean> {
  const maybeExisting = Option.fromNullOr(
    await db
      .query("gatewayCallbackNonces")
      .withIndex("by_org_direction_nonce", (q) => {
        return q.eq("orgUuid", record.orgUuid).eq("direction", record.direction).eq("nonce", record.nonce);
      })
      .unique(),
  );
  if (Option.isSome(maybeExisting)) {
    if (maybeExisting.value.expiresAtMs > record.nowMs) {
      return false;
    }
    await db.patch(maybeExisting.value._id, {
      keyId: record.keyId,
      expiresAtMs: record.expiresAtMs,
      recordedAtMs: record.nowMs,
    });
  } else {
    await db.insert("gatewayCallbackNonces", {
      orgUuid: record.orgUuid,
      direction: record.direction,
      keyId: record.keyId,
      nonce: record.nonce,
      expiresAtMs: record.expiresAtMs,
      recordedAtMs: record.nowMs,
    });
  }

  const expired = await db
    .query("gatewayCallbackNonces")
    .withIndex("by_expires_at", (q) => q.lte("expiresAtMs", record.nowMs))
    .take(NONCE_PRUNE_BATCH_SIZE);
  for (const row of expired) {
    await db.delete(row._id);
  }
  return true;
}

export type GetProjectedConnectionQueryArgs = {
  readonly connectionId: string;
};

type GatewayQueryArgs = Record<string, unknown>;

/** Builds typed Convex function references for the gateway projection module (`DEFAULT_GATEWAY_PROJECTION_MODULE`). */
export function gatewayProjectionReferences(moduleName: string = DEFAULT_GATEWAY_PROJECTION_MODULE) {
  return {
    applyProjectionDelta: makeFunctionReference<"mutation", GatewayQueryArgs, ApplyProjectionDeltaResult>(`${moduleName}:applyProjectionDelta`),
    applyProjectionDeltas: makeFunctionReference<"mutation", GatewayQueryArgs, ApplyProjectionDeltasResult>(`${moduleName}:applyProjectionDeltas`),
    upsertProjectionSchema: makeFunctionReference<"mutation", GatewayQueryArgs, UpsertProjectionSchemaResult>(`${moduleName}:upsertProjectionSchema`),
    recordCallbackNonce: makeFunctionReference<"mutation", GatewayNonceRecord, boolean>(`${moduleName}:recordCallbackNonce`),
    listProjectedConnections: makeFunctionReference<"query", GatewayQueryArgs, ListProjectedConnectionsResult>(`${moduleName}:listProjectedConnections`),
    getProjectedConnection: makeFunctionReference<"query", GetProjectedConnectionQueryArgs, unknown>(`${moduleName}:getProjectedConnection`),
    listProjectionSchemas: makeFunctionReference<"query", Record<string, never>, Array<ProjectedConnectorSchema>>(`${moduleName}:listProjectionSchemas`),
  };
}

export type GatewayProjectionReferences = ReturnType<typeof gatewayProjectionReferences>;

export interface ConnectorProjectionFunctionsInput {
  /** Lowercase organization UUID owning these projected connection rows. */
  readonly organizationUuid: string;
  /** Convex module name exporting these functions (defaults to `DEFAULT_GATEWAY_PROJECTION_MODULE`). */
  readonly module: string;
  /** Optional map from connector slug to local mount name when they differ. */
  readonly maybeMountByConnector: Option.Option<Readonly<Record<string, string>>>;
  /** Clock provider in epoch milliseconds (defaults to `Date.now`). */
  readonly nowMs: () => number;
}

export const CONNECTOR_PROJECTION_FUNCTIONS_DEFAULTS: Pick<ConnectorProjectionFunctionsInput, "module" | "maybeMountByConnector" | "nowMs"> = {
  module: DEFAULT_GATEWAY_PROJECTION_MODULE,
  maybeMountByConnector: Option.none(),
  nowMs: () => Date.now(),
};

/**
 * Convex internal mutations and reactive read queries for maintaining and reading an organization's local connection
 * metadata projection (`connectorProjections`, `connectorProjectionSchemas`, `gatewayCallbackNonces`).
 */
export function connectorProjectionFunctions(input: ConnectorProjectionFunctionsInput) {
  const { organizationUuid, module: moduleName, maybeMountByConnector, nowMs } = input;

  return {
    references: gatewayProjectionReferences(moduleName),

    applyProjectionDelta: internalMutation({
      args: {
        delta: connectionProjectionDeltaValidator,
        schemaVersion: v.optional(v.number()),
      },
      returns: applyProjectionDeltaResultValidator,
      handler: async (ctx, args): Promise<ApplyProjectionDeltaResult> => {
        let decodedDelta: ConnectionProjectionDelta;
        try {
          decodedDelta = decodeConnectionProjectionDelta(args.delta);
        } catch {
          return { status: "rejected", reason: "invalid_delta" };
        }
        return await applyProjectionDeltaInDb(ctx.db, {
          organization: organizationUuid,
          delta: decodedDelta,
          maybeSchemaVersion: Option.fromUndefinedOr(args.schemaVersion),
          maybeMountByConnector,
          nowMs: nowMs(),
        });
      },
    }),

    applyProjectionDeltas: internalMutation({
      args: {
        deltas: v.array(connectionProjectionDeltaValidator),
        schemaVersion: v.optional(v.number()),
      },
      returns: applyProjectionDeltasResultValidator,
      handler: async (ctx, args): Promise<ApplyProjectionDeltasResult> => {
        let applied = 0;
        let skipped = 0;
        let deleted = 0;
        let rejected = 0;
        const currentTimeMs = nowMs();
        const maybeSchemaVersion = Option.fromUndefinedOr(args.schemaVersion);

        for (const rawDelta of args.deltas) {
          let decodedDelta: ConnectionProjectionDelta;
          try {
            decodedDelta = decodeConnectionProjectionDelta(rawDelta);
          } catch {
            rejected += 1;
            continue;
          }
          const outcome = await applyProjectionDeltaInDb(ctx.db, {
            organization: organizationUuid,
            delta: decodedDelta,
            maybeSchemaVersion,
            maybeMountByConnector,
            nowMs: currentTimeMs,
          });
          if (outcome.status === "rejected") {
            rejected += 1;
          } else {
            applied += outcome.applied;
            skipped += outcome.skipped;
            deleted += outcome.deleted;
          }
        }
        return { applied, skipped, deleted, rejected };
      },
    }),

    upsertProjectionSchema: internalMutation({
      args: {
        connector: v.string(),
        mount: v.optional(v.string()),
        system: v.optional(v.string()),
        schemaVersion: v.number(),
        providers: v.array(projectedProviderSummaryValidator),
        schemaJson: v.optional(v.string()),
      },
      returns: upsertProjectionSchemaResultValidator,
      handler: async (ctx, args): Promise<UpsertProjectionSchemaResult> => {
        const mount = Option.getOrElse(Option.fromUndefinedOr(args.mount), () => {
          return Option.getOrElse(mountOverrideFor(maybeMountByConnector, args.connector), () => args.connector);
        });
        const system = Option.getOrElse(Option.fromUndefinedOr(args.system), () => args.connector);
        return await upsertProjectionSchemaInDb(ctx.db, {
          organization: organizationUuid,
          connector: args.connector,
          mount,
          system,
          schemaVersion: args.schemaVersion,
          providers: args.providers,
          maybeSchemaJson: Option.fromUndefinedOr(args.schemaJson),
          nowMs: nowMs(),
        });
      },
    }),

    recordCallbackNonce: internalMutation({
      args: {
        orgUuid: v.string(),
        direction: v.union(v.literal("org->gateway"), v.literal("gateway->org")),
        keyId: v.string(),
        nonce: v.string(),
        expiresAtMs: v.number(),
        nowMs: v.number(),
      },
      returns: v.boolean(),
      handler: async (ctx, args): Promise<boolean> => {
        return await recordGatewayNonceInDb(ctx.db, args);
      },
    }),

    listProjectedConnections: internalQuery({
      args: {
        connector: v.optional(v.string()),
        limit: v.optional(v.number()),
      },
      returns: listProjectedConnectionsResultValidator,
      handler: async (ctx, args): Promise<ListProjectedConnectionsResult> => {
        return await listProjectedConnectionsInDb(ctx.db, {
          organization: organizationUuid,
          maybeConnector: Option.fromUndefinedOr(args.connector),
          maybeLimit: Option.fromUndefinedOr(args.limit),
        });
      },
    }),

    getProjectedConnection: internalQuery({
      args: {
        connectionId: v.string(),
      },
      returns: v.union(projectedConnectionValidator, v.null()),
      handler: async (ctx, args) => {
        const maybeProjected = await getProjectedConnectionInDb(ctx.db, {
          organization: organizationUuid,
          connectionId: args.connectionId,
        });
        return Option.match(maybeProjected, {
          onNone: answerNull,
          onSome: (connection) => connection,
        });
      },
    }),

    listProjectionSchemas: internalQuery({
      args: {},
      returns: v.array(projectedSchemaValidator),
      handler: async (ctx): Promise<Array<ProjectedConnectorSchema>> => {
        return await listProjectionSchemasInDb(ctx.db, organizationUuid);
      },
    }),
  };
}
