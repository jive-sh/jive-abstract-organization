import { deriveOrgSessionToken, sha256Hex } from "../app/session-sync/index";
import { ADMIN_TEAM } from "../app/teams/index";

interface IndexRangeBuilderLike {
  eq(field: string, value: unknown): IndexRangeBuilderLike;
}

interface QueryBuilderLike {
  withIndex(name: string, range: (q: IndexRangeBuilderLike) => unknown): {
    unique(): Promise<{ _id: unknown } | null>;
    take(n: number): Promise<Array<{ _id: unknown; team?: string }>>;
  };
}

interface InsertableDb {
  query(table: string): QueryBuilderLike;
  insert(table: string, doc: Record<string, unknown>): Promise<unknown>;
  patch(id: unknown, patch: Record<string, unknown>): Promise<void>;
}

/**
 * Marker representing a person or local-daemon worker caller authenticated via push-synced session
 * (`sessionToken` argument / `Authorization: Bearer <orgToken>` header).
 */
export interface TestSyncedCaller {
  readonly _syncedSession: true;
  readonly accountId: string;
  /** Alias for `accountId` matching the Convex identity field name used in assertions. */
  readonly subject: string;
  readonly organization: string;
  readonly isAdmin: boolean;
  readonly deviceId?: string;
  readonly teams?: ReadonlyArray<string>;
}

export const syncedCaller = (input: Omit<TestSyncedCaller, "_syncedSession" | "subject">): TestSyncedCaller => ({
  _syncedSession: true,
  subject: input.accountId,
  ...input,
});

export const isTestSyncedCaller = (value: unknown): value is TestSyncedCaller =>
  typeof value === "object" && value !== null && "_syncedSession" in value && (value as { _syncedSession?: unknown })._syncedSession === true;

/**
 * Seeds a fresh synced session (and optional `admin` / extra team memberships) in a `convex-test` database and returns
 * the derived per-organization session token (`jive_org_...`). Idempotent per `(organization, sessionId)`.
 */
export async function seedSyncedSession(
  run: <T>(fn: (ctx: { db: unknown }) => Promise<T>) => Promise<T>,
  input: {
    readonly organization: string;
    readonly accountId: string;
    readonly sessionId?: string;
    readonly deviceId?: string;
    readonly isAdmin?: boolean;
    readonly teams?: ReadonlyArray<string>;
    readonly now?: number;
    readonly expiresAt?: number;
  },
): Promise<string> {
  const now = input.now ?? Date.now();
  const sessionId = input.sessionId ?? `sess_${input.accountId}_${input.deviceId ?? "web"}`;
  const rawToken = `raw_${input.organization}_${sessionId}`;
  const orgToken = await deriveOrgSessionToken(rawToken, input.organization);
  const orgTokenHash = await sha256Hex(orgToken);
  const expiresAt = input.expiresAt ?? now + 24 * 60 * 60 * 1000;

  await run(async (ctx) => {
    const db = ctx.db as InsertableDb;
    const existingState = await db
      .query("sessionSyncState")
      .withIndex("by_organization", (q) => q.eq("organization", input.organization))
      .unique();
    if (existingState) {
      await db.patch(existingState._id, { lastSyncAt: now });
    } else {
      await db.insert("sessionSyncState", { organization: input.organization, lastSyncAt: now });
    }
    const existingSession = await db
      .query("syncedSessions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", sessionId))
      .unique();
    if (!existingSession) {
      await db.insert("syncedSessions", {
        organization: input.organization,
        sessionId,
        accountId: input.accountId,
        orgTokenHash,
        ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        expiresAt,
        syncedAt: now,
      });
    }
    const desiredTeams = new Set<string>(input.teams ?? []);
    if (input.isAdmin) desiredTeams.add(ADMIN_TEAM);
    if (desiredTeams.size > 0) {
      const existingTeams = await db
        .query("organizationTeamMemberships")
        .withIndex("by_organization_account", (q) => q.eq("organization", input.organization).eq("account", input.accountId))
        .take(50);
      const present = new Set(existingTeams.map((row) => row.team).filter((t): t is string => typeof t === "string"));
      for (const team of desiredTeams) {
        if (!present.has(team)) {
          await db.insert("organizationTeamMemberships", {
            organization: input.organization,
            account: input.accountId,
            team,
            addedBy: input.accountId,
            addedAt: now,
          });
        }
      }
    }
  });
  return orgToken;
}

/**
 * Seeds a `TestSyncedCaller` into `targetOrganization` (or returns a genuine cross-org derived token when
 * `caller.organization !== targetOrganization`, so cross-org replay rejection is exercised end-to-end).
 */
export async function seedSyncedCallerToken(
  run: <T>(fn: (ctx: { db: unknown }) => Promise<T>) => Promise<T>,
  caller: TestSyncedCaller,
  targetOrganization: string,
): Promise<string> {
  const sessionId = `sess_${caller.accountId}_${caller.deviceId ?? "web"}`;
  if (caller.organization !== targetOrganization) {
    return await deriveOrgSessionToken(`raw_${caller.organization}_${sessionId}`, caller.organization);
  }
  return await seedSyncedSession(run, {
    organization: caller.organization,
    accountId: caller.accountId,
    sessionId,
    ...(caller.deviceId !== undefined ? { deviceId: caller.deviceId } : {}),
    isAdmin: caller.isAdmin,
    ...(caller.teams !== undefined ? { teams: caller.teams } : {}),
  });
}
