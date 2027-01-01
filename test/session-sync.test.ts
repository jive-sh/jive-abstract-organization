import { describe, expect, test } from "bun:test";
import { WORKER_ACCESS_DEFAULTS, computeLauncherTables, workerFunctions, workerHttp, workerTables } from "@jive-sh/workflow-platform";
import { defineSchema, httpRouter, internalMutationGeneric, internalQueryGeneric, makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolvePersonCaller } from "../app/callers";
import {
  DEFAULT_SESSION_SYNC_MODULE,
  SESSION_SYNC_PATH,
  SESSION_SYNC_SIGNATURE_HEADER,
  SESSION_SYNC_TIMESTAMP_HEADER,
  STALE_SYNC_CUTOFF_MS,
  deriveOrgSessionToken,
  deriveOrgSessionTokenHash,
  installSessionSyncHttp,
  resolveSyncedSession,
  sessionSyncFunctions,
  sessionSyncTables,
  signSessionSyncPush,
} from "../app/session-sync/index";
import { ADMIN_TEAM, createTeamPolicy, defineTeam, orgPermissions, TEAM_DEFAULTS, teamAuth, teamFunctions, teamTables } from "../app/teams/index";
import { authorizeWorkerSession } from "../app/workflows/person";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORG = "acme";
const SYNC_SECRET = "jive_sync_test_secret_0123456789abcdef";

const schema = defineSchema({
  ...sessionSyncTables,
  ...teamTables,
  ...workerTables,
  ...computeLauncherTables,
});

const policy = createTeamPolicy(ORG, [
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "builders",
    permissions: [orgPermissions.workflows.read, orgPermissions.workflows.work, orgPermissions.workflows.intake],
  }),
  defineTeam({
    ...TEAM_DEFAULTS,
    name: "viewers",
    permissions: [orgPermissions.workflows.read, orgPermissions.teams.read],
  }),
]);

interface SyncRequestOptions {
  readonly secret: string;
  readonly maybeTimestamp: Option.Option<number>;
  readonly maybeSignature: Option.Option<string>;
}

const SYNC_REQUEST_DEFAULTS: SyncRequestOptions = {
  secret: SYNC_SECRET,
  maybeTimestamp: Option.none(),
  maybeSignature: Option.none(),
};

const makeSignedSyncRequest = async (envelope: object, options: SyncRequestOptions = SYNC_REQUEST_DEFAULTS) => {
  const rawBody = JSON.stringify(envelope);
  const timestamp = Option.getOrElse(options.maybeTimestamp, () => Date.now());
  const signature = Option.isSome(options.maybeSignature)
    ? options.maybeSignature.value
    : await signSessionSyncPush({ secret: options.secret, timestamp, rawBody });
  return new Request(`https://acme.convex.site${SESSION_SYNC_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [SESSION_SYNC_TIMESTAMP_HEADER]: String(timestamp),
      [SESSION_SYNC_SIGNATURE_HEADER]: signature,
    },
    body: rawBody,
  });
};

const setupConvex = (nowRef: { value: number }) => {
  const syncMod = sessionSyncFunctions({ organization: ORG }, { module: DEFAULT_SESSION_SYNC_MODULE, now: () => nowRef.value });
  const teamsMod = teamFunctions({ organization: ORG, policy, connectors: [], components: {} });
  const http = httpRouter();
  installSessionSyncHttp(
    http,
    { organization: ORG },
    {
      module: DEFAULT_SESSION_SYNC_MODULE,
      findSecret: () => Option.some(SYNC_SECRET),
      now: () => nowRef.value,
    },
  );

  const modules = {
    "./sessionSync.js": () => Promise.resolve(syncMod),
    "./teams.js": () => Promise.resolve(teamsMod),
    "./http.js": () => Promise.resolve({ default: http }),
    "./_generated/api.js": () => Promise.resolve({}),
    "./_generated/server.js": () => Promise.resolve({}),
  };
  return convexTest(schema, modules);
};

interface ListTeamsResult {
  readonly teams: ReadonlyArray<unknown>;
  readonly callerTeams: ReadonlyArray<string>;
  readonly canManage: boolean;
}

const listTeamsRef = makeFunctionReference<"query", Record<string, unknown>, ListTeamsResult>("teams:listTeams");

describe("Phase 1 dual-accept push-synced sessions and local authorization", () => {
  test("Convex identity cannot substitute for a missing, invalid or revoked session", async () => {
    const legacyOwner = {
      issuer: "https://api.jive.sh",
      subject: "acc_legacy_owner",
      organization: ORG,
      role: "owner",
    };
    const nowRef = { value: Date.now() };
    const t = setupConvex(nowRef);
    const validToken = await seedSyncedSession(t.run, {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORG,
      accountId: "acc_synced",
      isAdmin: true,
      maybeNow: Option.some(nowRef.value),
    });

    const asLegacyOwner = t.withIdentity(legacyOwner);

    await expect(asLegacyOwner.query(listTeamsRef, {})).rejects.toThrow();
    const syncedResult = await asLegacyOwner.query(listTeamsRef, {
      sessionToken: validToken,
    });
    expect(syncedResult.callerTeams).toEqual([ADMIN_TEAM]);
    expect(syncedResult.canManage).toBe(true);

    // 3. Explicit invalid sessionToken -> MUST REFUSE immediately, NEVER fall back to legacyOwner JWT!
    await expect(asLegacyOwner.query(listTeamsRef, { sessionToken: "jive_org_invalid_token_should_never_fallback" })).rejects.toThrow();

    // 4. Explicit revoked sessionToken -> MUST REFUSE immediately, NEVER fall back to legacyOwner JWT!
    const revokedToken = await seedSyncedSession(t.run, {
      ...SEED_SYNCED_SESSION_DEFAULTS,
      organization: ORG,
      accountId: "acc_revoked",
      maybeSessionId: Option.some("sess_to_revoke"),
      isAdmin: true,
      maybeNow: Option.some(nowRef.value),
    });
    await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 10, sentAt: nowRef.value, event: { kind: "revoke", sessionId: "sess_to_revoke", revokedAt: nowRef.value } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    await expect(asLegacyOwner.query(listTeamsRef, { sessionToken: revokedToken })).rejects.toThrow();
  });

  test("cross-org derivation isolation and signed push-sync upsert/revoke/tombstone/snapshot", async () => {
    const nowRef = { value: Date.now() };
    const t = setupConvex(nowRef);
    const resolveAt = (token: string, at: number) =>
      t.run((ctx) =>
        resolveSyncedSession(
          ctx,
          { organization: ORG, sessionToken: token },
          {
            sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE,
            maybeNow: Option.some(at),
          },
        ),
      );

    const rawSessionToken = "jive_session_raw_secret_token_alpha";
    const orgAToken = await deriveOrgSessionToken(rawSessionToken, ORG);
    const orgBToken = await deriveOrgSessionToken(rawSessionToken, "other-org");
    expect(orgAToken.startsWith("jive_org_")).toBe(true);
    expect(orgBToken.startsWith("jive_org_")).toBe(true);
    expect(orgAToken).not.toBe(orgBToken);
    expect(orgAToken).not.toBe(rawSessionToken);

    const orgAHash = await deriveOrgSessionTokenHash(rawSessionToken, ORG);
    const expiresAt = nowRef.value + 3_600_000;

    // 1. Reject bad signature, stale timestamp, wrong org, and forbidden `role` claim
    const badSigRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 1, sentAt: nowRef.value, event: { kind: "heartbeat" } },
        { ...SYNC_REQUEST_DEFAULTS, secret: "wrong_secret", maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(badSigRes.status).toBe(401);

    const staleSigRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 1, sentAt: nowRef.value, event: { kind: "heartbeat" } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value - 6 * 60_000) },
      ),
    );
    expect(staleSigRes.status).toBe(401);

    const wrongOrgRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: "other-org", seq: 1, sentAt: nowRef.value, event: { kind: "heartbeat" } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(wrongOrgRes.status).toBe(403);

    const roleRejectedRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 1,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: { sessionId: "sess_1", accountId: "acc_1", orgTokenHash: orgAHash, expiresAt, role: "owner" },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(roleRejectedRes.status).toBe(400);

    // 2. Valid upsert succeeds (strictly zero `role` field)
    const upsertRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 1,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: { sessionId: "sess_1", accountId: "acc_1", orgTokenHash: orgAHash, deviceId: "dev_laptop", expiresAt },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(upsertRes.status).toBe(200);

    // 3. Derived token for ORG authenticates; cross-org token and raw session token are rejected
    const okResult = await resolveAt(orgAToken, nowRef.value);
    expect(okResult.status).toBe("authenticated");
    if (okResult.status === "authenticated") {
      expect(okResult.session.accountId).toBe("acc_1");
      expect(okResult.session.sessionId).toBe("sess_1");
      expect(okResult.session.maybeDeviceId).toEqual(Option.some("dev_laptop"));
      expect("role" in okResult.session).toBe(false);
    }

    expect((await resolveAt(orgBToken, nowRef.value)).status).toBe("unauthenticated");
    expect((await resolveAt(rawSessionToken, nowRef.value)).status).toBe("unauthenticated");

    // 4. Stale-sync fail-closed cutoff (> 5 minutes without heartbeat/event)
    expect((await resolveAt(orgAToken, nowRef.value + STALE_SYNC_CUTOFF_MS - 1_000)).status).toBe("authenticated");
    expect((await resolveAt(orgAToken, nowRef.value + STALE_SYNC_CUTOFF_MS + 1_000)).status).toBe("unauthenticated");

    // Heartbeat restores freshness
    nowRef.value += STALE_SYNC_CUTOFF_MS + 1_000;
    const heartbeatRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 2, sentAt: nowRef.value, event: { kind: "heartbeat" } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(heartbeatRes.status).toBe(200);
    expect((await resolveAt(orgAToken, nowRef.value)).status).toBe("authenticated");

    // 5. Immediate revocation deletes syncedSessions row and prevents resurrection
    const revokeRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 3, sentAt: nowRef.value, event: { kind: "revoke", sessionId: "sess_1", revokedAt: nowRef.value } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(revokeRes.status).toBe(200);
    expect((await resolveAt(orgAToken, nowRef.value)).status).toBe("unauthenticated");

    // Late upsert replay for the revoked session must NOT resurrect it
    const replayUpsert = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 4,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: { sessionId: "sess_1", accountId: "acc_1", orgTokenHash: orgAHash, deviceId: "dev_laptop", expiresAt },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(replayUpsert.status).toBe(200);
    expect((await resolveAt(orgAToken, nowRef.value)).status).toBe("unauthenticated");

    // 6. Strict seq monotonicity: a newer session added at seq=5 cannot be overwritten or deleted by a stale seq<=5 snapshot/upsert,
    //    while a newer seq=6 snapshot removes sessions absent from it (even within the same millisecond).
    const newerRaw = "jive_session_newer_beta";
    const newerToken = await deriveOrgSessionToken(newerRaw, ORG);
    const newerHash = await deriveOrgSessionTokenHash(newerRaw, ORG);
    const seq5Res = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 5,
          sentAt: nowRef.value,
          event: { kind: "upsert", session: { sessionId: "sess_newer", accountId: "acc_2", orgTokenHash: newerHash, expiresAt } },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(seq5Res.status).toBe(200);
    expect((await resolveAt(newerToken, nowRef.value)).status).toBe("authenticated");

    // Stale seq=4 empty snapshot must be ignored idempotently (HTTP 200) and MUST NOT delete sess_newer!
    const staleSnapshotRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 4, sentAt: nowRef.value, event: { kind: "snapshot", sessions: [] } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(staleSnapshotRes.status).toBe(200);
    expect((await resolveAt(newerToken, nowRef.value)).status).toBe("authenticated");

    // Duplicate seq=5 empty snapshot must also be ignored idempotently.
    const dupSnapshotRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 5, sentAt: nowRef.value, event: { kind: "snapshot", sessions: [] } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(dupSnapshotRes.status).toBe(200);
    expect((await resolveAt(newerToken, nowRef.value)).status).toBe("authenticated");

    // Newer seq=6 snapshot replacing sess_newer with sess_third deletes sess_newer via by_organization_and_synced_at (even at same nowRef.value!).
    const thirdRaw = "jive_session_third_gamma";
    const thirdToken = await deriveOrgSessionToken(thirdRaw, ORG);
    const thirdHash = await deriveOrgSessionTokenHash(thirdRaw, ORG);
    const seq6Res = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 6,
          sentAt: nowRef.value,
          event: { kind: "snapshot", sessions: [{ sessionId: "sess_third", accountId: "acc_3", orgTokenHash: thirdHash, expiresAt }] },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(seq6Res.status).toBe(200);
    expect((await resolveAt(newerToken, nowRef.value)).status).toBe("unauthenticated");
    expect((await resolveAt(thirdToken, nowRef.value)).status).toBe("authenticated");
  });

  test("org-side team authorization enforces bootstrapAdmin and team memberships without central role", async () => {
    const nowRef = { value: Date.now() };
    const t = setupConvex(nowRef);

    const adminRaw = "jive_session_admin";
    const viewerRaw = "jive_session_viewer";
    const adminToken = await deriveOrgSessionToken(adminRaw, ORG);
    const viewerToken = await deriveOrgSessionToken(viewerRaw, ORG);
    const expiresAt = nowRef.value + 3_600_000;

    // Push both sessions via snapshot (neither carries a role!)
    const snapRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 1,
          sentAt: nowRef.value,
          event: {
            kind: "snapshot",
            sessions: [
              { sessionId: "s_admin", accountId: "acc_admin", orgTokenHash: await deriveOrgSessionTokenHash(adminRaw, ORG), expiresAt },
              { sessionId: "s_viewer", accountId: "acc_viewer", orgTokenHash: await deriveOrgSessionTokenHash(viewerRaw, ORG), expiresAt },
            ],
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(snapRes.status).toBe(200);

    // Before bootstrapAdmin, nobody has teams:manage
    const setMemberTeams = makeFunctionReference<"mutation">("teams:setMemberTeams");
    const bootstrapAdmin = makeFunctionReference<"mutation">("teams:bootstrapAdmin");

    await expect(t.mutation(setMemberTeams, { account: "acc_viewer", teams: ["viewers"], sessionToken: adminToken })).rejects.toThrow();

    // Bootstrap initial admin idempotently
    expect(await t.mutation(bootstrapAdmin, { account: "acc_admin" })).toEqual({ bootstrapped: true });
    expect(await t.mutation(bootstrapAdmin, { account: "acc_viewer" })).toEqual({ bootstrapped: false });

    // Admin can manage teams; viewer cannot
    const assigned = await t.mutation(setMemberTeams, { account: "acc_viewer", teams: ["viewers"], sessionToken: adminToken });
    expect(assigned).toEqual({ account: "acc_viewer", teams: ["viewers"] });
    await expect(t.mutation(setMemberTeams, { account: "acc_viewer", teams: [ADMIN_TEAM], sessionToken: viewerToken })).rejects.toThrow();

    const viewerList = await t.query(listTeamsRef, { sessionToken: viewerToken });
    expect(viewerList.callerTeams).toEqual(["viewers"]);
    expect(viewerList.canManage).toBe(false);

    // Cannot remove the last admin
    await expect(t.mutation(setMemberTeams, { account: "acc_admin", teams: [], sessionToken: adminToken })).rejects.toThrow("admin");

    // revokeAccount immediately cuts off viewer's session
    const revokeAcc = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 2, sentAt: nowRef.value, event: { kind: "revokeAccount", accountId: "acc_viewer", revokedAt: nowRef.value } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(revokeAcc.status).toBe(200);
    await expect(t.query(listTeamsRef, { sessionToken: viewerToken })).rejects.toThrow();
    const viewerCaller = await t.run((ctx) =>
      resolvePersonCaller(
        ctx,
        { organization: ORG, sessionToken: viewerToken },
        {
          sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE,
          maybeNow: Option.some(nowRef.value),
        },
      ),
    );
    expect(viewerCaller.status).toBe("refused");
  });

  test("workerFunctions and workerHttp wired with authorizeWorkerSession authenticate synced-session local workers and fail closed without JWT fallback", async () => {
    const nowRef = { value: Date.now() };
    const syncMod = sessionSyncFunctions({ organization: ORG });
    const teamsMod = teamFunctions({ organization: ORG, policy, connectors: [], components: {} });
    const workflowsRef = {
      take: makeFunctionReference<"mutation">("fakeWorkflows:take"),
      complete: makeFunctionReference<"mutation">("fakeWorkflows:complete"),
      fail: makeFunctionReference<"mutation">("fakeWorkflows:fail"),
      heartbeat: makeFunctionReference<"mutation">("fakeWorkflows:heartbeat"),
      findTasks: makeFunctionReference<"query">("fakeWorkflows:findTasks"),
      budgets: makeFunctionReference<"query">("fakeWorkflows:budgets"),
      createTask: makeFunctionReference<"mutation">("fakeWorkflows:createTask"),
      workflow: makeFunctionReference<"query">("fakeWorkflows:workflow"),
      task: makeFunctionReference<"query">("fakeWorkflows:task"),
      maybeCallResource: Option.none(),
      maybeWithdrawTask: Option.none(),
      maybeTaskStatus: Option.none(),
      maybeWaiting: Option.none(),
      maybeReportModels: Option.none(),
    };
    const maybeAuthorizeSession = Option.some(authorizeWorkerSession(teamAuth(policy)));
    const maybeFeedback = Option.some({
      workflow: "skillRefinement",
      fieldsOf: ({ item, machine, earlierTries }: { readonly item: string; readonly machine: string; readonly earlierTries: boolean }) => ({
        item,
        machine,
        earlierTries,
      }),
      textFile: "item.md",
      earlierTriesFile: "earlier.md",
      maybeRetraction: Option.none(),
    });
    const workersMod = workerFunctions({
      ...WORKER_ACCESS_DEFAULTS,
      organization: ORG,
      module: "workers",
      workflows: workflowsRef,
      maybeWorkerScopedPool: Option.none(),
      requirePackageVersionFor: [],
      maybeFeedback,
      maybeAuthorizeSession,
    });
    const fakeWorkflows = {
      budgets: internalQueryGeneric({
        args: {},
        handler: () => [{ workflow: "skillRefinement", budgets: { agents: 2, cpu: 2 } }],
      }),
      createTask: internalMutationGeneric({
        args: { workflow: v.string(), event: v.string(), fields: v.any(), files: v.any() },
        handler: () => "task_123",
      }),
    };
    const http = httpRouter();
    installSessionSyncHttp(
      http,
      { organization: ORG },
      {
        module: DEFAULT_SESSION_SYNC_MODULE,
        findSecret: () => Option.some(SYNC_SECRET),
        now: () => nowRef.value,
      },
    );
    const routes = workerHttp(
      {
        organization: ORG,
        maybeFeedback,
        maybeAuthorizeSession,
        maybeWorkerWorkflows: Option.none(),
      },
      workersMod.references,
    );
    http.route({ path: "/worker/feedback", method: "POST", handler: routes.addFeedback });

    const t = convexTest(schema, {
      "./sessionSync.js": () => Promise.resolve(syncMod),
      "./teams.js": () => Promise.resolve(teamsMod),
      "./workers.js": () => Promise.resolve(workersMod),
      "./fakeWorkflows.js": () => Promise.resolve(fakeWorkflows),
      "./http.js": () => Promise.resolve({ default: http }),
      "./_generated/api.js": () => Promise.resolve({}),
      "./_generated/server.js": () => Promise.resolve({}),
    });

    const builderRaw = "jive_session_builder";
    const viewerRaw = "jive_session_viewer_worker";
    const builderToken = await deriveOrgSessionToken(builderRaw, ORG);
    const viewerToken = await deriveOrgSessionToken(viewerRaw, ORG);
    const otherOrgToken = await deriveOrgSessionToken(builderRaw, "other-org");
    const expiresAt = nowRef.value + 3_600_000;

    await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 1,
          sentAt: nowRef.value,
          event: {
            kind: "snapshot",
            sessions: [
              {
                sessionId: "s_builder",
                accountId: "acc_builder",
                orgTokenHash: await deriveOrgSessionTokenHash(builderRaw, ORG),
                deviceId: "dev_builder",
                expiresAt,
              },
              {
                sessionId: "s_viewer",
                accountId: "acc_viewer",
                orgTokenHash: await deriveOrgSessionTokenHash(viewerRaw, ORG),
                deviceId: "dev_viewer",
                expiresAt,
              },
            ],
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    await t.mutation(makeFunctionReference<"mutation">("teams:bootstrapAdmin"), { account: "acc_builder" });

    // Builder (admin) can call workers:budgets and POST /worker/feedback via derived org token
    const budgets = await t.query(makeFunctionReference<"query">("workers:budgets"), { sessionToken: builderToken });
    expect(budgets).toEqual([{ workflow: "skillRefinement", budgets: { agents: 2, cpu: 2 } }]);

    const feedbackRes = await t.fetch("/worker/feedback", {
      method: "POST",
      headers: { authorization: `Bearer ${builderToken}`, "content-type": "application/json" },
      body: JSON.stringify({ item: "item-1", text: "feedback body" }),
    });
    expect(feedbackRes.status).toBe(200);
    expect(await feedbackRes.json()).toEqual({ task: "task_123", added: true });

    // Viewer (no workflows:work / workflows:intake capability) and cross-org token are refused
    await expect(t.query(makeFunctionReference<"query">("workers:budgets"), { sessionToken: viewerToken })).rejects.toThrow();
    await expect(t.query(makeFunctionReference<"query">("workers:budgets"), { sessionToken: otherOrgToken })).rejects.toThrow();
    const viewerFeedback = await t.fetch("/worker/feedback", {
      method: "POST",
      headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ item: "item-2", text: "feedback body" }),
    });
    expect(viewerFeedback.status).toBe(403);

    const asLegacyWorker = t.withIdentity({
      issuer: "https://api.jive.sh",
      subject: "acc_legacy",
      organization: ORG,
      purpose: "work",
      device: "dev_legacy",
      deviceName: "legacy-laptop",
      workflows: ["skillRefinement"],
    });
    await expect(asLegacyWorker.query(makeFunctionReference<"query">("workers:budgets"), {})).rejects.toThrow();
    await expect(
      asLegacyWorker.query(makeFunctionReference<"query">("workers:budgets"), {
        sessionToken: "jive_org_invalid_no_fallback",
      }),
    ).rejects.toThrow();

    // Revoking builder's session immediately cuts off both workers:budgets and /worker/feedback
    await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 2, sentAt: nowRef.value, event: { kind: "revoke", sessionId: "s_builder", revokedAt: nowRef.value } },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    await expect(t.query(makeFunctionReference<"query">("workers:budgets"), { sessionToken: builderToken })).rejects.toThrow();
    const revokedFeedback = await t.fetch("/worker/feedback", {
      method: "POST",
      headers: { authorization: `Bearer ${builderToken}`, "content-type": "application/json" },
      body: JSON.stringify({ item: "item-3", text: "feedback body" }),
    });
    expect(revokedFeedback.status).toBe(403);
  });

  test("stores, updates, clears, and omits optional deviceName across upsert, snapshot, and session resolution", async () => {
    const nowRef = { value: Date.now() };
    const t = setupConvex(nowRef);
    const resolveSessionRef = makeFunctionReference<"query">(`${DEFAULT_SESSION_SYNC_MODULE}:_resolveSession`);
    const resolveInDb = (token: string) =>
      t.run((ctx) =>
        resolveSyncedSession(
          ctx,
          { organization: ORG, sessionToken: token },
          {
            sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE,
            maybeNow: Option.some(nowRef.value),
          },
        ),
      );
    const resolveCallerInDb = (token: string) =>
      t.run((ctx) =>
        resolvePersonCaller(
          ctx,
          { organization: ORG, sessionToken: token },
          {
            sessionSyncModule: DEFAULT_SESSION_SYNC_MODULE,
            maybeNow: Option.some(nowRef.value),
          },
        ),
      );

    const alphaRaw = "jive_session_device_name_alpha";
    const betaRaw = "jive_session_device_name_beta";
    const alphaToken = await deriveOrgSessionToken(alphaRaw, ORG);
    const betaToken = await deriveOrgSessionToken(betaRaw, ORG);
    const alphaHash = await deriveOrgSessionTokenHash(alphaRaw, ORG);
    const betaHash = await deriveOrgSessionTokenHash(betaRaw, ORG);
    const expiresAt = nowRef.value + 3_600_000;

    // 1. Upsert with deviceName stores and exposes it across DB resolution, internal _resolveSession, and PersonCaller.
    const upsertNamed = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 1,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: {
              sessionId: "sess_alpha",
              accountId: "acc_alpha",
              orgTokenHash: alphaHash,
              deviceId: "dev_alpha",
              deviceName: "Alex's MacBook Pro",
              expiresAt,
            },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(upsertNamed.status).toBe(200);

    const alphaNamed = await resolveInDb(alphaToken);
    expect(alphaNamed.status).toBe("authenticated");
    if (alphaNamed.status === "authenticated") {
      expect(alphaNamed.session.maybeDeviceId).toEqual(Option.some("dev_alpha"));
      expect(alphaNamed.session.maybeDeviceName).toEqual(Option.some("Alex's MacBook Pro"));
    }
    const alphaCaller = await resolveCallerInDb(alphaToken);
    expect(alphaCaller.status).toBe("allowed");
    if (alphaCaller.status === "allowed") {
      expect(alphaCaller.caller.maybeDeviceId).toEqual(Option.some("dev_alpha"));
      expect(alphaCaller.caller.maybeDeviceName).toEqual(Option.some("Alex's MacBook Pro"));
    }
    expect(await t.query(resolveSessionRef, { orgTokenHash: alphaHash, now: nowRef.value })).toEqual({
      status: "authenticated",
      session: {
        sessionId: "sess_alpha",
        accountId: "acc_alpha",
        deviceId: "dev_alpha",
        deviceName: "Alex's MacBook Pro",
        expiresAt,
      },
    });

    // 2. Upsert updating deviceName replaces the stored deviceName cleanly.
    const upsertRenamed = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 2,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: {
              sessionId: "sess_alpha",
              accountId: "acc_alpha",
              orgTokenHash: alphaHash,
              deviceId: "dev_alpha",
              deviceName: "Work MacBook",
              expiresAt,
            },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(upsertRenamed.status).toBe(200);
    const alphaRenamed = await resolveInDb(alphaToken);
    expect(alphaRenamed.status).toBe("authenticated");
    if (alphaRenamed.status === "authenticated") {
      expect(alphaRenamed.session.maybeDeviceName).toEqual(Option.some("Work MacBook"));
    }

    // 3. Upsert omitting deviceName clears the stale deviceName rather than preserving it.
    const upsertCleared = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 3,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: {
              sessionId: "sess_alpha",
              accountId: "acc_alpha",
              orgTokenHash: alphaHash,
              deviceId: "dev_alpha",
              expiresAt,
            },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(upsertCleared.status).toBe(200);
    const alphaCleared = await resolveInDb(alphaToken);
    expect(alphaCleared.status).toBe("authenticated");
    if (alphaCleared.status === "authenticated") {
      expect(alphaCleared.session.maybeDeviceId).toEqual(Option.some("dev_alpha"));
      expect(alphaCleared.session.maybeDeviceName).toEqual(Option.none());
    }
    expect(await t.query(resolveSessionRef, { orgTokenHash: alphaHash, now: nowRef.value })).toEqual({
      status: "authenticated",
      session: {
        sessionId: "sess_alpha",
        accountId: "acc_alpha",
        deviceId: "dev_alpha",
        expiresAt,
      },
    });
    const maybeClearedRow = Option.fromNullOr(
      await t.run((ctx) =>
        ctx.db
          .query("syncedSessions")
          .withIndex("by_session_id", (q) => q.eq("sessionId", "sess_alpha"))
          .unique(),
      ),
    );
    expect(Option.isSome(maybeClearedRow)).toBe(true);
    if (Option.isSome(maybeClearedRow)) {
      expect("deviceName" in maybeClearedRow.value).toBe(false);
    }

    // 4. Backwards-compatible upsert omitting both deviceId and deviceName succeeds cleanly.
    const upsertUnnamed = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 4,
          sentAt: nowRef.value,
          event: {
            kind: "upsert",
            session: {
              sessionId: "sess_beta",
              accountId: "acc_beta",
              orgTokenHash: betaHash,
              expiresAt,
            },
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(upsertUnnamed.status).toBe(200);
    const betaUnnamed = await resolveInDb(betaToken);
    expect(betaUnnamed.status).toBe("authenticated");
    if (betaUnnamed.status === "authenticated") {
      expect(betaUnnamed.session.maybeDeviceId).toEqual(Option.none());
      expect(betaUnnamed.session.maybeDeviceName).toEqual(Option.none());
    }
    expect(await t.query(resolveSessionRef, { orgTokenHash: betaHash, now: nowRef.value })).toEqual({
      status: "authenticated",
      session: {
        sessionId: "sess_beta",
        accountId: "acc_beta",
        expiresAt,
      },
    });

    // 5. Snapshot persists deviceName when present and omits it cleanly when absent.
    const snap1 = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 5,
          sentAt: nowRef.value,
          event: {
            kind: "snapshot",
            sessions: [
              {
                sessionId: "sess_alpha",
                accountId: "acc_alpha",
                orgTokenHash: alphaHash,
                deviceId: "dev_alpha",
                deviceName: "Studio Desktop",
                expiresAt,
              },
              {
                sessionId: "sess_beta",
                accountId: "acc_beta",
                orgTokenHash: betaHash,
                deviceId: "dev_beta",
                expiresAt,
              },
            ],
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(snap1.status).toBe(200);
    const alphaSnap1 = await resolveInDb(alphaToken);
    const betaSnap1 = await resolveInDb(betaToken);
    expect(alphaSnap1.status).toBe("authenticated");
    expect(betaSnap1.status).toBe("authenticated");
    if (alphaSnap1.status === "authenticated") {
      expect(alphaSnap1.session.maybeDeviceName).toEqual(Option.some("Studio Desktop"));
    }
    if (betaSnap1.status === "authenticated") {
      expect(betaSnap1.session.maybeDeviceId).toEqual(Option.some("dev_beta"));
      expect(betaSnap1.session.maybeDeviceName).toEqual(Option.none());
    }

    // 6. Follow-up snapshot clears deviceName when omitted and sets deviceName when newly provided.
    const snap2 = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        {
          organization: ORG,
          seq: 6,
          sentAt: nowRef.value,
          event: {
            kind: "snapshot",
            sessions: [
              {
                sessionId: "sess_alpha",
                accountId: "acc_alpha",
                orgTokenHash: alphaHash,
                deviceId: "dev_alpha",
                expiresAt,
              },
              {
                sessionId: "sess_beta",
                accountId: "acc_beta",
                orgTokenHash: betaHash,
                deviceId: "dev_beta",
                deviceName: "Linux Box",
                expiresAt,
              },
            ],
          },
        },
        { ...SYNC_REQUEST_DEFAULTS, maybeTimestamp: Option.some(nowRef.value) },
      ),
    );
    expect(snap2.status).toBe(200);
    expect(await t.query(resolveSessionRef, { orgTokenHash: alphaHash, now: nowRef.value })).toEqual({
      status: "authenticated",
      session: {
        sessionId: "sess_alpha",
        accountId: "acc_alpha",
        deviceId: "dev_alpha",
        expiresAt,
      },
    });
    expect(await t.query(resolveSessionRef, { orgTokenHash: betaHash, now: nowRef.value })).toEqual({
      status: "authenticated",
      session: {
        sessionId: "sess_beta",
        accountId: "acc_beta",
        deviceId: "dev_beta",
        deviceName: "Linux Box",
        expiresAt,
      },
    });
  });

  test("session-sync and teams Convex code contain zero unbounded .collect() or multi-call .paginate() loops", () => {
    const files = [
      "app/session-sync/tables.ts",
      "app/session-sync/auth.ts",
      "app/session-sync/functions.ts",
      "app/session-sync/http.ts",
      "app/teams/auth.ts",
      "app/teams/functions.ts",
    ];
    for (const rel of files) {
      const source = readFileSync(path.resolve(import.meta.dir, "..", rel), "utf8");
      expect(source).not.toContain(".collect()");
      expect(source).not.toContain(".paginate(");
    }
  });
});
