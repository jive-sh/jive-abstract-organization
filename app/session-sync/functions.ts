import { resolveWorkerSessionQuery } from "./worker";
import {
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  type GenericDatabaseWriter,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Record } from "effect";
import { resolveSyncedSessionHashInDb } from "./auth";
import { DEFAULT_SESSION_SYNC_MODULE, type SessionSyncModel } from "./tables";

const internalQuery: QueryBuilder<SessionSyncModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<SessionSyncModel, "internal"> = internalMutationGeneric;

const TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH_SIZE = 50;
const REVOKE_ACCOUNT_BATCH_SIZE = 100;
const SNAPSHOT_CLEANUP_BATCH_SIZE = 200;
const MAX_SNAPSHOT_CLEANUP_BATCHES = 10;
const MAX_ACCOUNT_PASSKEYS = 64;

export interface SessionSyncFunctionsOptions {
  readonly module: string;
  readonly now: () => number;
}

export const SESSION_SYNC_FUNCTIONS_DEFAULTS: SessionSyncFunctionsOptions = {
  module: DEFAULT_SESSION_SYNC_MODULE,
  now: Date.now,
};

/** Wire shape of a synced account passkey pushed from `@jive-sh/server` (public metadata only). */
export const syncedPasskeyPayloadValidator = v.object({
  credentialId: v.string(),
  publicKey: v.string(),
});

export type SyncedPasskeyPayload = Infer<typeof syncedPasskeyPayloadValidator>;

/** Wire shape of a synced session pushed from `@jive-sh/server` (strictly zero `role` or permissions). */
export const syncedSessionPayloadValidator = v.object({
  sessionId: v.string(),
  accountId: v.string(),
  orgTokenHash: v.string(),
  deviceId: v.optional(v.string()),
  deviceName: v.optional(v.string()),
  expiresAt: v.number(),
  passkeys: v.optional(v.array(syncedPasskeyPayloadValidator)),
});

export type SyncedSessionPayload = Infer<typeof syncedSessionPayloadValidator>;

export const sessionSyncEventValidator = v.union(
  v.object({ kind: v.literal("upsert"), session: syncedSessionPayloadValidator }),
  v.object({ kind: v.literal("revoke"), sessionId: v.string(), revokedAt: v.number() }),
  v.object({ kind: v.literal("revokeAccount"), accountId: v.string(), revokedAt: v.number() }),
  v.object({ kind: v.literal("heartbeat") }),
  v.object({ kind: v.literal("snapshot"), sessions: v.array(syncedSessionPayloadValidator) }),
  v.object({ kind: v.literal("syncPasskeys"), accountId: v.string(), passkeys: v.array(syncedPasskeyPayloadValidator) }),
);

export type SessionSyncEvent = Infer<typeof sessionSyncEventValidator>;

const resolvedSessionValidator = v.union(
  v.object({
    status: v.literal("authenticated"),
    session: v.object({
      sessionId: v.string(),
      accountId: v.string(),
      deviceId: v.optional(v.string()),
      deviceName: v.optional(v.string()),
      expiresAt: v.number(),
    }),
  }),
  v.object({
    status: v.literal("unauthenticated"),
    reason: v.string(),
  }),
);

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

const touchSyncState = async (
  db: GenericDatabaseWriter<SessionSyncModel>,
  input: {
    readonly organization: string;
    readonly now: number;
    readonly seq: number;
    readonly eventKind: SessionSyncEvent["kind"];
  },
) => {
  const maybeExisting = Option.fromNullOr(
    await db
      .query("sessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organization", input.organization))
      .unique(),
  );
  const patch = {
    lastSyncAt: input.now,
    lastAppliedSeq: input.seq,
    ...(input.eventKind !== "heartbeat" ? { lastEventAt: input.now } : {}),
    ...(input.eventKind === "snapshot" ? { lastSnapshotAt: input.now } : {}),
  };
  if (Option.isNone(maybeExisting)) {
    await db.insert("sessionSyncState", { organization: input.organization, ...patch });
  } else {
    await db.patch(maybeExisting.value._id, patch);
  }
};

const replaceAccountPasskeys = async (
  db: GenericDatabaseWriter<SessionSyncModel>,
  organization: string,
  accountId: string,
  passkeys: ReadonlyArray<SyncedPasskeyPayload>,
  syncedAt: number,
): Promise<void> => {
  const incomingById = new Map<string, string>();
  for (const passkey of passkeys.slice(0, MAX_ACCOUNT_PASSKEYS)) {
    if (passkey.credentialId.length > 0 && passkey.publicKey.length > 0) {
      incomingById.set(passkey.credentialId, passkey.publicKey);
    }
  }
  const existing = await db
    .query("syncedPasskeys")
    .withIndex("by_organization_account", (q) => q.eq("organization", organization).eq("accountId", accountId))
    .take(MAX_ACCOUNT_PASSKEYS);
  const kept = new Set<string>();
  for (const row of existing) {
    const maybeNextKey = Option.fromUndefinedOr(incomingById.get(row.credentialId));
    if (Option.isNone(maybeNextKey)) {
      await db.delete(row._id);
    } else {
      kept.add(row.credentialId);
      if (row.publicKey !== maybeNextKey.value) {
        await db.patch(row._id, { publicKey: maybeNextKey.value, syncedAt });
      }
    }
  }
  for (const [credentialId, publicKey] of incomingById) {
    if (kept.has(credentialId)) continue;
    const maybeOwner = Option.fromNullOr(
      await db
        .query("syncedPasskeys")
        .withIndex("by_organization_credential", (q) => q.eq("organization", organization).eq("credentialId", credentialId))
        .first(),
    );
    if (Option.isNone(maybeOwner)) {
      await db.insert("syncedPasskeys", { organization, accountId, credentialId, publicKey, syncedAt });
    } else if (maybeOwner.value.accountId === accountId) {
      await db.patch(maybeOwner.value._id, { publicKey, syncedAt });
    }
  }
};

const upsertSessionRow = async (db: GenericDatabaseWriter<SessionSyncModel>, organization: string, session: SyncedSessionPayload, syncedAt: number) => {
  // Never resurrect a session that was already revoked.
  const maybeTombstone = Option.fromNullOr(
    await db
      .query("revokedSyncedSessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", session.sessionId))
      .unique(),
  );
  if (Option.isSome(maybeTombstone)) return;

  const maybeExisting = Option.fromNullOr(
    await db
      .query("syncedSessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", session.sessionId))
      .unique(),
  );
  const maybeTrimmedDeviceName = Option.map(Option.fromUndefinedOr(session.deviceName), (s) => s.trim());
  const maybeDeviceName = Option.filter(maybeTrimmedDeviceName, (s) => s.length > 0);
  const row = {
    organization,
    sessionId: session.sessionId,
    accountId: session.accountId,
    orgTokenHash: session.orgTokenHash,
    ...Record.getSomes({ deviceId: Option.fromUndefinedOr(session.deviceId), deviceName: maybeDeviceName }),
    expiresAt: session.expiresAt,
    syncedAt,
  };
  if (Option.isNone(maybeExisting)) {
    await db.insert("syncedSessions", row);
  } else {
    await db.replace(maybeExisting.value._id, row);
  }
  const maybePasskeys = Option.fromUndefinedOr(session.passkeys);
  if (Option.isSome(maybePasskeys)) {
    await replaceAccountPasskeys(db, organization, session.accountId, maybePasskeys.value, syncedAt);
  }
};

const recordTombstone = async (db: GenericDatabaseWriter<SessionSyncModel>, organization: string, sessionId: string, revokedAt: number) => {
  const maybeExisting = Option.fromNullOr(
    await db
      .query("revokedSyncedSessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", sessionId))
      .unique(),
  );
  if (Option.isNone(maybeExisting)) {
    await db.insert("revokedSyncedSessions", { organization, sessionId, revokedAt });
  }
};

const pruneStaleSnapshotBatches = async (
  db: GenericDatabaseWriter<SessionSyncModel>,
  organization: string,
  syncedBefore: number,
): Promise<{ readonly deleted: number; readonly hasMore: boolean }> => {
  let deleted = 0;
  let hasMore = false;
  for (let batchIndex = 0; batchIndex < MAX_SNAPSHOT_CLEANUP_BATCHES; batchIndex += 1) {
    const stale = await db
      .query("syncedSessions")
      .withIndex("by_organization_and_synced_at", (q) => q.eq("organization", organization).lt("syncedAt", syncedBefore))
      .take(SNAPSHOT_CLEANUP_BATCH_SIZE);
    for (const row of stale) {
      await db.delete(row._id);
    }
    deleted += stale.length;
    if (stale.length < SNAPSHOT_CLEANUP_BATCH_SIZE) {
      return { deleted, hasMore: false };
    }
    hasMore = true;
  }
  return { deleted, hasMore };
};

const pruneBounded = async (db: GenericDatabaseWriter<SessionSyncModel>, now: number, limit: number) => {
  const expired = await db
    .query("syncedSessions")
    .withIndex("by_expires_at", (q) => q.lt("expiresAt", now))
    .take(limit);
  for (const row of expired) await db.delete(row._id);

  const tombstoneCutoff = now - TOMBSTONE_RETENTION_MS;
  const staleTombstones = await db
    .query("revokedSyncedSessions")
    .withIndex("by_revoked_at", (q) => q.lt("revokedAt", tombstoneCutoff))
    .take(limit);
  for (const row of staleTombstones) await db.delete(row._id);
  return { expiredDeleted: expired.length, tombstonesDeleted: staleTombstones.length };
};

/**
 * Internal Convex functions powering push-synced sessions on an organization server (`src/convex/sessionSync.ts`).
 *
 * Every database read uses an explicit index with bounded `.take(...)` (zero unbounded table scans and zero
 * multi-call pagination loops inside a single Convex mutation).
 */
export const sessionSyncFunctions = (input: { readonly organization: string }, options: SessionSyncFunctionsOptions = SESSION_SYNC_FUNCTIONS_DEFAULTS) => {
  const { organization } = input;
  const { module, now: clock } = options;
  const pruneStaleRef = makeFunctionReference<"mutation", { readonly syncedBefore: number }>(`${module}:_pruneStaleSnapshotSessions`);

  return {
    /** Applies a verified push-sync event from `@jive-sh/server`, enforcing strict `seq` monotonicity. */
    _applyEvent: internalMutation({
      args: {
        seq: v.number(),
        sentAt: v.number(),
        event: sessionSyncEventValidator,
      },
      returns: v.null(),
      handler: async (ctx, { seq, event }) => {
        const maybeState = Option.fromNullOr(
          await ctx.db
            .query("sessionSyncState")
            .withIndex("by_organization", (q) => q.eq("organization", organization))
            .unique(),
        );
        if (
          Option.exists(
            Option.flatMap(maybeState, (state) => Option.fromUndefinedOr(state.lastAppliedSeq)),
            (last) => seq <= last,
          )
        ) {
          // Idempotently ignore duplicate or stale out-of-order events so they never overwrite or delete newer state.
          return answerNull();
        }

        const now = clock();
        let effectiveNow = now;
        switch (event.kind) {
          case "upsert": {
            await upsertSessionRow(ctx.db, organization, event.session, now);
            break;
          }
          case "revoke": {
            const maybeExisting = Option.fromNullOr(
              await ctx.db
                .query("syncedSessions")
                .withIndex("by_session_id", (q) => q.eq("sessionId", event.sessionId))
                .unique(),
            );
            if (Option.isSome(maybeExisting) && maybeExisting.value.organization === organization) {
              await ctx.db.delete(maybeExisting.value._id);
            }
            await recordTombstone(ctx.db, organization, event.sessionId, event.revokedAt);
            break;
          }
          case "revokeAccount": {
            for (;;) {
              const batch = await ctx.db
                .query("syncedSessions")
                .withIndex("by_organization_and_account", (q) => q.eq("organization", organization).eq("accountId", event.accountId))
                .take(REVOKE_ACCOUNT_BATCH_SIZE);
              if (batch.length === 0) break;
              for (const row of batch) {
                await ctx.db.delete(row._id);
                await recordTombstone(ctx.db, organization, row.sessionId, event.revokedAt);
              }
              if (batch.length < REVOKE_ACCOUNT_BATCH_SIZE) break;
            }
            break;
          }
          case "heartbeat": {
            break;
          }
          case "snapshot": {
            const priorSyncAt = Option.getOrElse(
              Option.map(maybeState, (state) => state.lastSyncAt),
              () => 0,
            );
            const snapshotSyncedAt = Math.max(now, priorSyncAt + 1);
            effectiveNow = snapshotSyncedAt;
            for (const session of event.sessions) {
              await upsertSessionRow(ctx.db, organization, session, snapshotSyncedAt);
            }
            const { hasMore } = await pruneStaleSnapshotBatches(ctx.db, organization, snapshotSyncedAt);
            if (hasMore) {
              await ctx.scheduler.runAfter(0, pruneStaleRef, { syncedBefore: snapshotSyncedAt });
            }
            break;
          }
          case "syncPasskeys": {
            await replaceAccountPasskeys(ctx.db, organization, event.accountId, event.passkeys, now);
            break;
          }
        }
        await touchSyncState(ctx.db, { organization, now: effectiveNow, seq, eventKind: event.kind });
        await pruneBounded(ctx.db, now, PRUNE_BATCH_SIZE);
        return answerNull();
      },
    }),

    /** Bounded follow-up deletion for snapshots that drop more than `MAX_SNAPSHOT_CLEANUP_BATCHES * SNAPSHOT_CLEANUP_BATCH_SIZE` rows. */
    _pruneStaleSnapshotSessions: internalMutation({
      args: { syncedBefore: v.number() },
      returns: v.null(),
      handler: async (ctx, { syncedBefore }) => {
        const { hasMore } = await pruneStaleSnapshotBatches(ctx.db, organization, syncedBefore);
        if (hasMore) {
          await ctx.scheduler.runAfter(0, pruneStaleRef, { syncedBefore });
        }
        return answerNull();
      },
    }),

    /** O(1) internal lookup used by org actions and HTTP actions to authenticate a hashed per-organization session token. */
    _resolveWorkerSession: resolveWorkerSessionQuery(organization),
    _resolveSession: internalQuery({
      args: { orgTokenHash: v.string(), now: v.optional(v.number()) },
      returns: resolvedSessionValidator,
      handler: async (ctx, args) => {
        const resolved = await resolveSyncedSessionHashInDb(ctx, {
          organization,
          orgTokenHash: args.orgTokenHash,
          now: Option.getOrElse(Option.fromUndefinedOr(args.now), clock),
        });
        if (resolved.status !== "authenticated") return resolved;
        return {
          status: "authenticated" as const,
          session: {
            sessionId: resolved.session.sessionId,
            accountId: resolved.session.accountId,
            ...Record.getSomes({ deviceId: resolved.session.maybeDeviceId, deviceName: resolved.session.maybeDeviceName }),
            expiresAt: resolved.session.expiresAt,
          },
        };
      },
    }),

    /** Bounded cleanup of expired synced sessions and old revocation tombstones. */
    pruneExpired: internalMutation({
      args: { now: v.optional(v.number()) },
      returns: v.object({ expiredDeleted: v.number(), tombstonesDeleted: v.number() }),
      handler: async (ctx, args) => pruneBounded(ctx.db, Option.getOrElse(Option.fromUndefinedOr(args.now), clock), 200),
    }),
  };
};
