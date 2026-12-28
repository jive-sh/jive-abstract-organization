import { describe, expect, test } from "bun:test";
import { defineSchema, httpRouter, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option } from "effect";
import { readFileSync } from "node:fs";
import path from "node:path";
import { organizationAuthConfig } from "../app/auth-config";
import { callerOf, resolvePersonCaller } from "../app/callers";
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
import { WORKER_ACCESS_DEFAULTS, workerFunctions, workerHttp, workerOf, workerTables } from "../app/worker-access/index";

const ORG = "acme";
const SYNC_SECRET = "jive_sync_test_secret_0123456789abcdef";

const schema = defineSchema({
  ...sessionSyncTables,
  ...teamTables,
  ...workerTables,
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

const makeSignedSyncRequest = async (envelope: object, options?: { readonly secret?: string; readonly timestamp?: number; readonly signature?: string }) => {
  const rawBody = JSON.stringify(envelope);
  const timestamp = options?.timestamp ?? Date.now();
  const signature =
    options?.signature ??
    (await signSessionSyncPush({
      secret: options?.secret ?? SYNC_SECRET,
      timestamp,
      rawBody,
    }));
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
  const syncMod = sessionSyncFunctions({ organization: ORG, now: () => nowRef.value });
  const teamsMod = teamFunctions({ organization: ORG, policy, connectors: [], components: {} });
  const http = httpRouter();
  installSessionSyncHttp(http, {
    organization: ORG,
    module: DEFAULT_SESSION_SYNC_MODULE,
    findSecret: () => Option.some(SYNC_SECRET),
    now: () => nowRef.value,
  });

  const modules = {
    "./sessionSync.js": () => Promise.resolve(syncMod),
    "./teams.js": () => Promise.resolve(teamsMod),
    "./http.js": () => Promise.resolve({ default: http }),
    "./_generated/api.js": () => Promise.resolve({}),
    "./_generated/server.js": () => Promise.resolve({}),
  };
  return convexTest(schema, modules);
};

describe("organization push-synced sessions and local authorization", () => {
  test("organizationAuthConfig trusts zero Jive central JWT providers", () => {
    const config = organizationAuthConfig({ organization: ORG, installed: [] });
    expect(config.providers.some((p) => p.issuer === "https://api.jive.sh")).toBe(false);
  });

  test("callerOf and workerOf reject legacy Jive-issued JWTs", () => {
    const legacyPerson = Option.some({
      issuer: "https://api.jive.sh",
      subject: "acc_1",
      organization: ORG,
      role: "owner",
    });
    expect(callerOf(legacyPerson, { organization: ORG, maybeGithubOwnerId: Option.none(), now: Date.now(), pipelineIdentities: [] }).status).toBe("refused");

    const legacyWorker = Option.some({
      issuer: "https://api.jive.sh",
      organization: ORG,
      purpose: "work",
      device: "dev_1",
      deviceName: "laptop",
      workflows: ["flow"],
    });
    expect(() => workerOf(legacyWorker, { organization: ORG, purpose: "work", maybeOwnIssuer: Option.none() })).toThrow();
  });

  test("cross-org derivation isolation and signed push-sync upsert/revoke/tombstone/snapshot", async () => {
    const nowRef = { value: Date.now() };
    const t = setupConvex(nowRef);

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
        { secret: "wrong_secret", timestamp: nowRef.value },
      ),
    );
    expect(badSigRes.status).toBe(401);

    const staleSigRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 1, sentAt: nowRef.value, event: { kind: "heartbeat" } },
        { timestamp: nowRef.value - 6 * 60_000 },
      ),
    );
    expect(staleSigRes.status).toBe(401);

    const wrongOrgRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: "other-org", seq: 1, sentAt: nowRef.value, event: { kind: "heartbeat" } },
        { timestamp: nowRef.value },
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
        { timestamp: nowRef.value },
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
        { timestamp: nowRef.value },
      ),
    );
    expect(upsertRes.status).toBe(200);

    // 3. Derived token for ORG authenticates; cross-org token and raw session token are rejected
    const okResult = await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgAToken), now: nowRef.value }));
    expect(okResult.status).toBe("authenticated");
    if (okResult.status === "authenticated") {
      expect(okResult.session.accountId).toBe("acc_1");
      expect(okResult.session.sessionId).toBe("sess_1");
      expect(Option.getOrUndefined(okResult.session.maybeDeviceId)).toBe("dev_laptop");
      expect("role" in okResult.session).toBe(false);
    }

    const crossOrgResult = await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgBToken), now: nowRef.value }));
    expect(crossOrgResult.status).toBe("unauthenticated");

    const rawResult = await t.run((ctx) =>
      resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(rawSessionToken), now: nowRef.value }),
    );
    expect(rawResult.status).toBe("unauthenticated");

    // 4. Stale-sync fail-closed cutoff (> 5 minutes without heartbeat/event)
    const beforeCutoff = await t.run((ctx) =>
      resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgAToken), now: nowRef.value + STALE_SYNC_CUTOFF_MS - 1_000 }),
    );
    expect(beforeCutoff.status).toBe("authenticated");

    const afterCutoff = await t.run((ctx) =>
      resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgAToken), now: nowRef.value + STALE_SYNC_CUTOFF_MS + 1_000 }),
    );
    expect(afterCutoff.status).toBe("unauthenticated");

    // Heartbeat restores freshness
    nowRef.value += STALE_SYNC_CUTOFF_MS + 1_000;
    const heartbeatRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest({ organization: ORG, seq: 2, sentAt: nowRef.value, event: { kind: "heartbeat" } }, { timestamp: nowRef.value }),
    );
    expect(heartbeatRes.status).toBe(200);
    const refreshed = await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgAToken), now: nowRef.value }));
    expect(refreshed.status).toBe("authenticated");

    // 5. Immediate revocation deletes syncedSessions row and prevents resurrection
    const revokeRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 3, sentAt: nowRef.value, event: { kind: "revoke", sessionId: "sess_1", revokedAt: nowRef.value } },
        { timestamp: nowRef.value },
      ),
    );
    expect(revokeRes.status).toBe(200);

    const afterRevoke = await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgAToken), now: nowRef.value }));
    expect(afterRevoke.status).toBe("unauthenticated");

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
        { timestamp: nowRef.value },
      ),
    );
    expect(replayUpsert.status).toBe(200);
    const stillRevoked = await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(orgAToken), now: nowRef.value }));
    expect(stillRevoked.status).toBe("unauthenticated");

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
        { timestamp: nowRef.value },
      ),
    );
    expect(seq5Res.status).toBe(200);
    expect((await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(newerToken), now: nowRef.value }))).status).toBe(
      "authenticated",
    );

    // Stale seq=4 empty snapshot must be ignored idempotently (HTTP 200) and MUST NOT delete sess_newer!
    const staleSnapshotRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 4, sentAt: nowRef.value, event: { kind: "snapshot", sessions: [] } },
        { timestamp: nowRef.value },
      ),
    );
    expect(staleSnapshotRes.status).toBe(200);
    expect((await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(newerToken), now: nowRef.value }))).status).toBe(
      "authenticated",
    );

    // Duplicate seq=5 empty snapshot must also be ignored idempotently.
    const dupSnapshotRes = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 5, sentAt: nowRef.value, event: { kind: "snapshot", sessions: [] } },
        { timestamp: nowRef.value },
      ),
    );
    expect(dupSnapshotRes.status).toBe(200);
    expect((await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(newerToken), now: nowRef.value }))).status).toBe(
      "authenticated",
    );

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
        { timestamp: nowRef.value },
      ),
    );
    expect(seq6Res.status).toBe(200);
    expect((await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(newerToken), now: nowRef.value }))).status).toBe(
      "unauthenticated",
    );
    expect((await t.run((ctx) => resolveSyncedSession(ctx, { organization: ORG, maybeSessionToken: Option.some(thirdToken), now: nowRef.value }))).status).toBe(
      "authenticated",
    );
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
        { timestamp: nowRef.value },
      ),
    );
    expect(snapRes.status).toBe(200);

    // Before bootstrapAdmin, nobody has teams:manage
    const setMemberTeams = makeFunctionReference<"mutation">("teams:setMemberTeams");
    const listTeams = makeFunctionReference<"query">("teams:listTeams");
    const bootstrapAdmin = makeFunctionReference<"mutation">("teams:bootstrapAdmin");

    await expect(t.mutation(setMemberTeams, { account: "acc_viewer", teams: ["viewers"], sessionToken: adminToken })).rejects.toThrow();

    // Bootstrap initial admin idempotently
    expect(await t.mutation(bootstrapAdmin, { account: "acc_admin" })).toEqual({ bootstrapped: true });
    expect(await t.mutation(bootstrapAdmin, { account: "acc_viewer" })).toEqual({ bootstrapped: false });

    // Admin can manage teams; viewer cannot
    const assigned = await t.mutation(setMemberTeams, { account: "acc_viewer", teams: ["viewers"], sessionToken: adminToken });
    expect(assigned).toEqual({ account: "acc_viewer", teams: ["viewers"] });
    await expect(t.mutation(setMemberTeams, { account: "acc_viewer", teams: [ADMIN_TEAM], sessionToken: viewerToken })).rejects.toThrow();

    const viewerList = await t.query(listTeams, { sessionToken: viewerToken });
    expect(viewerList.callerTeams).toEqual(["viewers"]);
    expect(viewerList.canManage).toBe(false);

    // Cannot remove the last admin
    await expect(t.mutation(setMemberTeams, { account: "acc_admin", teams: [], sessionToken: adminToken })).rejects.toThrow("admin");

    // revokeAccount immediately cuts off viewer's session
    const revokeAcc = await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 2, sentAt: nowRef.value, event: { kind: "revokeAccount", accountId: "acc_viewer", revokedAt: nowRef.value } },
        { timestamp: nowRef.value },
      ),
    );
    expect(revokeAcc.status).toBe(200);
    await expect(t.query(listTeams, { sessionToken: viewerToken })).rejects.toThrow();
    const viewerCaller = await t.run((ctx) => resolvePersonCaller(ctx, { organization: ORG, maybeSessionToken: Option.some(viewerToken), now: nowRef.value }));
    expect(viewerCaller.status).toBe("refused");
  });

  test("worker functions and HTTP routes authenticate synced-session local workers with zero /worker/token", async () => {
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
    };
    const workersMod = workerFunctions({
      ...WORKER_ACCESS_DEFAULTS,
      ...teamAuth(policy),
      organization: ORG,
      module: "workers",
      workflows: workflowsRef,
      maybeWorkerScopedPool: Option.none(),
      requirePackageVersionFor: [],
      maybeFeedback: Option.some({
        workflow: "skillRefinement",
        fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
        textFile: "item.md",
        earlierTriesFile: "earlier.md",
      }),
    });
    const fakeWorkflows = {
      budgets: (await import("convex/server")).internalQueryGeneric({
        args: {},
        handler: () => [{ workflow: "skillRefinement", budgets: { agents: 2, cpu: 2 } }],
      }),
      createTask: (await import("convex/server")).internalMutationGeneric({
        args: { workflow: (await import("convex/values")).v.string(), event: (await import("convex/values")).v.string(), fields: (await import("convex/values")).v.any(), files: (await import("convex/values")).v.any() },
        handler: () => "task_123",
      }),
    };
    const http = httpRouter();
    installSessionSyncHttp(http, {
      organization: ORG,
      module: DEFAULT_SESSION_SYNC_MODULE,
      findSecret: () => Option.some(SYNC_SECRET),
      now: () => nowRef.value,
    });
    const routes = workerHttp(
      {
        ...teamAuth(policy),
        organization: ORG,
        maybeFeedback: Option.some({
          workflow: "skillRefinement",
          fieldsOf: ({ item, machine, earlierTries }) => ({ item, machine, earlierTries }),
          textFile: "item.md",
          earlierTriesFile: "earlier.md",
        }),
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
              { sessionId: "s_builder", accountId: "acc_builder", orgTokenHash: await deriveOrgSessionTokenHash(builderRaw, ORG), deviceId: "dev_builder", expiresAt },
              { sessionId: "s_viewer", accountId: "acc_viewer", orgTokenHash: await deriveOrgSessionTokenHash(viewerRaw, ORG), deviceId: "dev_viewer", expiresAt },
            ],
          },
        },
        { timestamp: nowRef.value },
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

    // Revoking builder's session immediately cuts off both workers:budgets and /worker/feedback
    await t.fetch(
      SESSION_SYNC_PATH,
      await makeSignedSyncRequest(
        { organization: ORG, seq: 2, sentAt: nowRef.value, event: { kind: "revoke", sessionId: "s_builder", revokedAt: nowRef.value } },
        { timestamp: nowRef.value },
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
