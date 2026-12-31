import { Option, Predicate, Record, Schema } from "effect";
import { deriveOrgSessionToken, sha256Hex } from "../app/session-sync/index";
import { ADMIN_TEAM } from "../app/teams/index";

interface IndexRangeBuilderLike {
  eq(field: string, value: unknown): IndexRangeBuilderLike;
}

interface QueryBuilderLike {
  withIndex(
    name: string,
    range: (q: IndexRangeBuilderLike) => unknown,
  ): {
    unique(): Promise<unknown>;
    take(n: number): Promise<ReadonlyArray<unknown>>;
  };
}

interface InsertableDb {
  query(table: string): QueryBuilderLike;
  insert(table: string, doc: Readonly<Record<string, unknown>>): Promise<unknown>;
  patch(id: unknown, patch: Readonly<Record<string, unknown>>): Promise<void>;
}

const RowWithId = Schema.Struct({ _id: Schema.Unknown });
const TeamMembershipRow = Schema.Struct({ _id: Schema.Unknown, team: Schema.OptionFromOptionalKey(Schema.String) });

const isInsertableDb = (value: unknown): value is InsertableDb =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "query") &&
  Predicate.isFunction(value.query) &&
  Predicate.hasProperty(value, "insert") &&
  Predicate.isFunction(value.insert) &&
  Predicate.hasProperty(value, "patch") &&
  Predicate.isFunction(value.patch);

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
  readonly maybeDeviceId: Option.Option<string>;
  readonly maybeDeviceName: Option.Option<string>;
  readonly teams: ReadonlyArray<string>;
}

export const SYNCED_CALLER_DEFAULTS: Pick<TestSyncedCaller, "maybeDeviceId" | "maybeDeviceName" | "teams"> = {
  maybeDeviceId: Option.none(),
  maybeDeviceName: Option.none(),
  teams: [],
};

export const syncedCaller = (input: Omit<TestSyncedCaller, "_syncedSession" | "subject">): TestSyncedCaller => ({
  _syncedSession: true,
  subject: input.accountId,
  ...input,
});

export const isTestSyncedCaller = (value: unknown): value is TestSyncedCaller =>
  Predicate.isObject(value) && Predicate.hasProperty(value, "_syncedSession") && value._syncedSession === true;

export interface SeedSyncedSessionInput {
  readonly organization: string;
  readonly accountId: string;
  readonly maybeSessionId: Option.Option<string>;
  readonly maybeDeviceId: Option.Option<string>;
  readonly maybeDeviceName: Option.Option<string>;
  readonly isAdmin: boolean;
  readonly teams: ReadonlyArray<string>;
  readonly maybeNow: Option.Option<number>;
  readonly maybeExpiresAt: Option.Option<number>;
}

export const SEED_SYNCED_SESSION_DEFAULTS: Omit<SeedSyncedSessionInput, "organization" | "accountId"> = {
  maybeSessionId: Option.none(),
  maybeDeviceId: Option.none(),
  maybeDeviceName: Option.none(),
  isAdmin: false,
  teams: [],
  maybeNow: Option.none(),
  maybeExpiresAt: Option.none(),
};

/**
 * Seeds a fresh synced session (and optional `admin` / extra team memberships) in a `convex-test` database and returns
 * the derived per-organization session token (`jive_org_...`). Idempotent per `(organization, sessionId)`.
 */
export async function seedSyncedSession(
  run: <T>(fn: (ctx: { readonly db: unknown }) => Promise<T>) => Promise<T>,
  input: SeedSyncedSessionInput,
): Promise<string> {
  const now = Option.getOrElse(input.maybeNow, () => Date.now());
  const sessionId = Option.getOrElse(input.maybeSessionId, () => `sess_${input.accountId}_${Option.getOrElse(input.maybeDeviceId, () => "web")}`);
  const rawToken = `raw_${input.organization}_${sessionId}`;
  const orgToken = await deriveOrgSessionToken(rawToken, input.organization);
  const orgTokenHash = await sha256Hex(orgToken);
  const expiresAt = Option.getOrElse(input.maybeExpiresAt, () => now + 24 * 60 * 60 * 1000);

  await run(async (ctx) => {
    if (!isInsertableDb(ctx.db)) throw new Error("Expected convex-test database writer");
    const db = ctx.db;
    const maybeExistingState = Schema.decodeUnknownOption(RowWithId)(
      await db
        .query("sessionSyncState")
        .withIndex("by_organization", (q) => q.eq("organization", input.organization))
        .unique(),
    );
    if (Option.isSome(maybeExistingState)) {
      await db.patch(maybeExistingState.value._id, { lastSyncAt: now });
    } else {
      await db.insert("sessionSyncState", { organization: input.organization, lastSyncAt: now });
    }
    const maybeExistingSession = Schema.decodeUnknownOption(RowWithId)(
      await db
        .query("syncedSessions")
        .withIndex("by_session_id", (q) => q.eq("sessionId", sessionId))
        .unique(),
    );
    if (Option.isNone(maybeExistingSession)) {
      await db.insert("syncedSessions", {
        organization: input.organization,
        sessionId,
        accountId: input.accountId,
        orgTokenHash,
        ...Record.getSomes({ deviceId: input.maybeDeviceId, deviceName: input.maybeDeviceName }),
        expiresAt,
        syncedAt: now,
      });
    }
    const desiredTeams = new Set<string>(input.teams);
    if (input.isAdmin) desiredTeams.add(ADMIN_TEAM);
    if (desiredTeams.size > 0) {
      const existingTeams = await db
        .query("organizationTeamMemberships")
        .withIndex("by_organization_account", (q) => q.eq("organization", input.organization).eq("account", input.accountId))
        .take(50);
      const present = new Set(
        existingTeams.flatMap((row) => Option.toArray(Option.flatMap(Schema.decodeUnknownOption(TeamMembershipRow)(row), ({ team }) => team))),
      );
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
  run: <T>(fn: (ctx: { readonly db: unknown }) => Promise<T>) => Promise<T>,
  caller: TestSyncedCaller,
  targetOrganization: string,
): Promise<string> {
  const sessionId = `sess_${caller.accountId}_${Option.getOrElse(caller.maybeDeviceId, () => "web")}`;
  if (caller.organization !== targetOrganization) {
    return await deriveOrgSessionToken(`raw_${caller.organization}_${sessionId}`, caller.organization);
  }
  return await seedSyncedSession(run, {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: caller.organization,
    accountId: caller.accountId,
    maybeSessionId: Option.some(sessionId),
    maybeDeviceId: caller.maybeDeviceId,
    maybeDeviceName: caller.maybeDeviceName,
    isAdmin: caller.isAdmin,
    teams: caller.teams,
  });
}
