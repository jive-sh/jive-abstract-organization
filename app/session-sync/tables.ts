import {
  defineTable,
  type DataModelFromSchemaDefinition,
  type GenericActionCtx,
  type GenericDatabaseReader,
  type GenericDataModel,
  type SchemaDefinition,
} from "convex/server";
import { v } from "convex/values";

/** Default Convex module name exporting `sessionSyncFunctions` (`src/convex/sessionSync.ts`). */
export const DEFAULT_SESSION_SYNC_MODULE = "sessionSync";

/**
 * Organization-local synced sessions pushed from `@jive-sh/server`.
 *
 * Strictly stores ONLY identity/session metadata (`sessionId`, `accountId`, `orgTokenHash`, optional `deviceId`,
 * optional `deviceName`, `expiresAt`, `syncedAt`). Never stores `role` or resource permissions — the organization's
 * own `organizationTeamMemberships` and IaC team policy own authorization locally.
 */
export const sessionSyncTables = {
  syncedSessions: defineTable({
    organization: v.string(),
    sessionId: v.string(),
    accountId: v.string(),
    orgTokenHash: v.string(),
    deviceId: v.optional(v.string()),
    deviceName: v.optional(v.string()),
    expiresAt: v.number(),
    syncedAt: v.number(),
  })
    .index("by_token_hash", ["orgTokenHash"])
    .index("by_session_id", ["sessionId"])
    .index("by_organization_and_account", ["organization", "accountId"])
    .index("by_organization_and_synced_at", ["organization", "syncedAt"])
    .index("by_expires_at", ["expiresAt"]),
  revokedSyncedSessions: defineTable({
    organization: v.string(),
    sessionId: v.string(),
    revokedAt: v.number(),
  })
    .index("by_session_id", ["sessionId"])
    .index("by_revoked_at", ["revokedAt"]),
  sessionSyncState: defineTable({
    organization: v.string(),
    lastSyncAt: v.number(),
    lastEventAt: v.optional(v.number()),
    lastSnapshotAt: v.optional(v.number()),
    lastAppliedSeq: v.optional(v.number()),
  }).index("by_organization", ["organization"]),
  /**
   * Public passkey credentials synced from `@jive-sh/server` per account (`credentialId` + COSE/SPKI `publicKey`).
   * Used locally by `twoFactor:approve` to cryptographically verify WebAuthn assertions with zero network round-trip.
   */
  syncedPasskeys: defineTable({
    organization: v.string(),
    accountId: v.string(),
    credentialId: v.string(),
    publicKey: v.string(),
    syncedAt: v.number(),
  })
    .index("by_organization_account", ["organization", "accountId"])
    .index("by_organization_credential", ["organization", "credentialId"]),
};

export type SessionSyncModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof sessionSyncTables, true>>;

export interface SessionSyncDbReader {
  readonly db: Pick<GenericDatabaseReader<SessionSyncModel>, "query">;
}

export interface SessionSyncActionReader {
  readonly runQuery: GenericActionCtx<GenericDataModel>["runQuery"];
}

export type SessionSyncAuthCtx = SessionSyncDbReader | SessionSyncActionReader;
