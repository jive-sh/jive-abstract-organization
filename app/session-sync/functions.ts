import {
  internalMutationGeneric,
  internalQueryGeneric,
  type GenericDatabaseWriter,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Record } from "effect";
import { resolveSyncedSessionHashInDb } from "./auth";
import type { SessionSyncModel } from "./tables";

const internalQuery: QueryBuilder<SessionSyncModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<SessionSyncModel, "internal"> = internalMutationGeneric;

const TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH_SIZE = 50;
const REVOKE_ACCOUNT_BATCH_SIZE = 100;
const SNAPSHOT_PAGE_SIZE = 200;

/** Wire shape of a synced session pushed from `@jive-sh/server` (strictly zero `role` or permissions). */
export const syncedSessionPayloadValidator = v.object({
  sessionId: v.string(),
  accountId: v.string(),
  orgTokenHash: v.string(),
  deviceId: v.optional(v.string()),
  expiresAt: v.number(),
});

export type SyncedSessionPayload = Infer<typeof syncedSessionPayloadValidator>;

export const sessionSyncEventValidator = v.union(
  v.object({ kind: v.literal("upsert"), session: syncedSessionPayloadValidator }),
  v.object({ kind: v.literal("revoke"), sessionId: v.string(), revokedAt: v.number() }),
  v.object({ kind: v.literal("revokeAccount"), accountId: v.string(), revokedAt: v.number() }),
  v.object({ kind: v.literal("heartbeat") }),
  v.object({ kind: v.literal("snapshot"), sessions: v.array(syncedSessionPayloadValidator) }),
);

export type SessionSyncEvent = Infer<typeof sessionSyncEventValidator>;

const resolvedSessionValidator = v.union(
  v.object({
    status: v.literal("authenticated"),
    session: v.object({
      sessionId: v.string(),
      accountId: v.string(),
      deviceId: v.optional(v.string()),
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
  input: { readonly organization: string; readonly now: number; readonly eventKind: SessionSyncEvent["kind"] },
) => {
  const maybeExisting = Option.fromNullOr(
    await db
      .query("sessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organization", input.organization))
      .unique(),
  );
  const patch = {
    lastSyncAt: input.now,
    ...(input.eventKind !== "heartbeat" ? { lastEventAt: input.now } : {}),
    ...(input.eventKind === "snapshot" ? { lastSnapshotAt: input.now } : {}),
  };
  if (Option.isNone(maybeExisting)) {
    await db.insert("sessionSyncState", { organization: input.organization, ...patch });
  } else {
    await db.patch(maybeExisting.value._id, patch);
  }
};

const upsertSessionRow = async (
  db: GenericDatabaseWriter<SessionSyncModel>,
  organization: string,
  session: SyncedSessionPayload,
  now: number,
) => {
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
  const row = {
    organization,
    sessionId: session.sessionId,
    accountId: session.accountId,
    orgTokenHash: session.orgTokenHash,
    ...Record.getSomes({ deviceId: Option.fromUndefinedOr(session.deviceId) }),
    expiresAt: session.expiresAt,
    syncedAt: now,
  };
  if (Option.isNone(maybeExisting)) {
    await db.insert("syncedSessions", row);
  } else {
    await db.replace(maybeExisting.value._id, row);
  }
};

const recordTombstone = async (
  db: GenericDatabaseWriter<SessionSyncModel>,
  organization: string,
  sessionId: string,
  revokedAt: number,
) => {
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
 * Every database read uses an explicit index with bounded `.take(...)` or `.paginate(...)` (zero unbounded table scans).
 */
export const sessionSyncFunctions = ({ organization, now: clock = Date.now }: { readonly organization: string; readonly now?: () => number }) => ({
  /** Applies a verified push-sync event from `@jive-sh/server`. */
  _applyEvent: internalMutation({
    args: {
      seq: v.number(),
      sentAt: v.number(),
      event: sessionSyncEventValidator,
    },
    returns: v.null(),
    handler: async (ctx, { event }) => {
      const now = clock();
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
          while (true) {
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
          const keepIds = new Set(event.sessions.map((session) => session.sessionId));
          for (const session of event.sessions) {
            await upsertSessionRow(ctx.db, organization, session, now);
          }
          let cursor: string | null = null;
          while (true) {
            const page = await ctx.db
              .query("syncedSessions")
              .withIndex("by_organization_and_account", (q) => q.eq("organization", organization))
              .paginate({ cursor, numItems: SNAPSHOT_PAGE_SIZE });
            for (const row of page.page) {
              if (!keepIds.has(row.sessionId)) {
                await ctx.db.delete(row._id);
              }
            }
            if (page.isDone) break;
            cursor = page.continueCursor;
          }
          break;
        }
      }
      await touchSyncState(ctx.db, { organization, now, eventKind: event.kind });
      await pruneBounded(ctx.db, now, PRUNE_BATCH_SIZE);
      return answerNull();
    },
  }),

  /** O(1) internal lookup used by org actions and HTTP actions to authenticate a hashed per-organization session token. */
  _resolveSession: internalQuery({
    args: { orgTokenHash: v.string(), now: v.optional(v.number()) },
    returns: resolvedSessionValidator,
    handler: async (ctx, { orgTokenHash, now }) => {
      const resolved = await resolveSyncedSessionHashInDb(ctx, {
        organization,
        orgTokenHash,
        ...Record.getSomes({ now: Option.fromUndefinedOr(now) }),
      });
      if (resolved.status !== "authenticated") return resolved;
      return {
        status: "authenticated" as const,
        session: {
          sessionId: resolved.session.sessionId,
          accountId: resolved.session.accountId,
          ...Record.getSomes({ deviceId: resolved.session.maybeDeviceId }),
          expiresAt: resolved.session.expiresAt,
        },
      };
    },
  }),

  /** Bounded cleanup of expired synced sessions and old revocation tombstones. */
  pruneExpired: internalMutation({
    args: { now: v.optional(v.number()) },
    returns: v.object({ expiredDeleted: v.number(), tombstonesDeleted: v.number() }),
    handler: async (ctx, { now }) => pruneBounded(ctx.db, now ?? Date.now(), 200),
  }),
});
