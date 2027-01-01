import { describe, expect, test } from "bun:test";
import {
  TaskSchema,
  Workflow,
  computeLauncherTables,
  resourceTables,
  spendingLimitTables,
  workflowAdmissionTables,
  type DeliverResourceEventResult,
} from "@jive-sh/workflow-platform";
import { componentsGeneric, defineSchema, httpRouter, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { DeliverResourceEventArgs } from "../app/connectors/events";
import {
  CF_ACCESS_HEADERS,
  CONNECTOR_GATEWAY_CLIENT_DEFAULTS,
  CONNECTOR_PROJECTION_FUNCTIONS_DEFAULTS,
  ConnectorGatewayRpcClient,
  DEFAULT_GATEWAY_PROJECTION_MODULE,
  GATEWAY_AUTH_VERSION,
  GATEWAY_CALLBACKS_DEFAULTS,
  GATEWAY_CALLBACK_EVENTS_PATH,
  GATEWAY_CALLBACK_PASSKEY_SIGN_PATH,
  GATEWAY_CALLBACK_PROJECTION_SYNC_PATH,
  GATEWAY_HEADERS,
  GATEWAY_INVOKE_DEFAULTS,
  GATEWAY_MAX_CLOCK_SKEW_MS,
  GATEWAY_NO_CONNECTION_REFUSAL,
  GATEWAY_PROTOCOL_VERSION,
  GATEWAY_RPC_INVOKE_PATH,
  GATEWAY_RPC_SYNC_PROJECTION_PATH,
  GATEWAY_SYNC_PROJECTION_DEFAULTS,
  canonicalPathAndQuery,
  canonicalSigningString,
  connectorProjectionFunctions,
  connectorProjectionTables,
  decodeGatewayPasskeySignCallbackResponse,
  encodeConnectionProjectionDelta,
  encodeGatewayEventsCallbackRequest,
  encodeGatewayPasskeySignCallbackRequest,
  encodeGatewayProjectionSyncCallbackRequest,
  encodeGatewayRpcResponse,
  encodeGatewaySyncProjectionResponse,
  gatewayEncodeBase64Url,
  gatewayProjectionReferences,
  gatewaySha256Hex,
  inMemoryGatewayNonceStore,
  installGatewayCallbacks,
  signGatewayRequest,
  verifyGatewayRequest,
  type ConnectionProjectionDelta,
  type ConnectionProjectionRecord,
  type GatewayFetchRequestInit,
  type GatewayKeyResolver,
  type GatewayPasskeySignInput,
  type GatewaySigningKey,
  type GatewayVerificationKey,
} from "../app/gateway/index";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { workflowFunctions } from "../app/workflows/functions";
import { platformModules, platformSchema } from "./platform-component";

const ORG_SLUG = "acme";
const ORG_UUID = "550e8400-e29b-41d4-a716-446655440000";
const OTHER_ORG_UUID = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";
const BASE_TIME_MS = 1_767_120_000_000;
const TEST_NONCE = "nonce_0123456789abcdef";
const HMAC_SECRET_TEXT = "super-secret-gateway-hmac-key-32-bytes!";
const HMAC_SECRET = new TextEncoder().encode(HMAC_SECRET_TEXT);
const HMAC_SECRET_V2 = new TextEncoder().encode("rotated-next-gateway-hmac-key-32-bytes!");
const CF_CLIENT_ID = "cf-access-client-id-acme.access";
const CF_CLIENT_SECRET = "cf-access-super-secret-token-value-987654";

const isCryptoKeyPair = (value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair => "privateKey" in value && "publicKey" in value;

const generateEd25519KeyPair = async (): Promise<CryptoKeyPair> => {
  const generated = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  if (!isCryptoKeyPair(generated)) {
    throw new Error("Expected Ed25519 CryptoKeyPair");
  }
  return generated;
};

const makeKeyResolver = (keys: ReadonlyArray<GatewayVerificationKey>): GatewayKeyResolver => {
  return ({ keyId }) => {
    for (const candidate of keys) {
      if (candidate.keyId === keyId) {
        return Option.some(candidate);
      }
    }
    return Option.none();
  };
};

interface RecordOverrides {
  readonly maybeConnection: Option.Option<string>;
  readonly maybeConnector: Option.Option<string>;
  readonly maybeOrganization: Option.Option<string>;
  readonly maybeAccountName: Option.Option<string>;
  readonly maybeVersion: Option.Option<number>;
  readonly maybeStatus: Option.Option<ConnectionProjectionRecord["status"]>;
  readonly maybeExpiresAt: Option.Option<number>;
}

const RECORD_OVERRIDES_DEFAULTS: RecordOverrides = {
  maybeConnection: Option.none(),
  maybeConnector: Option.none(),
  maybeOrganization: Option.none(),
  maybeAccountName: Option.none(),
  maybeVersion: Option.none(),
  maybeStatus: Option.none(),
  maybeExpiresAt: Option.none(),
};

const makeProjectionRecord = (overrides: RecordOverrides = RECORD_OVERRIDES_DEFAULTS): ConnectionProjectionRecord => ({
  connection: Option.getOrElse(overrides.maybeConnection, () => "conn-1"),
  connector: Option.getOrElse(overrides.maybeConnector, () => "tracker"),
  organization: Option.getOrElse(overrides.maybeOrganization, () => ORG_UUID),
  account: {
    id: "acct-1",
    name: Option.getOrElse(overrides.maybeAccountName, () => "Acme Workspace"),
  },
  method: Option.some("oauth-app"),
  reach: ["org:acme"],
  resources: [{ provider: "tracker", resourceType: "board" }],
  status: Option.getOrElse(overrides.maybeStatus, () => ({ _tag: "Connected" as const })),
  setup: [
    {
      _tag: "OrganizationPasskey",
      step: "passkey",
      rpId: "tracker.example.com",
      instructions: "Register the organization passkey.",
      url: Option.some("https://tracker.example.com/settings/security"),
      signerConfigured: true,
      completedAt: Option.none(),
    },
  ],
  connectedAt: BASE_TIME_MS - 60_000,
  updatedAt: BASE_TIME_MS,
  expiresAt: overrides.maybeExpiresAt,
  version: Option.getOrElse(overrides.maybeVersion, () => 1),
});

const noopStep = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const trackerWorkflow = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "gatewayItemAudit",
  task: TaskSchema.make({
    fields: Schema.Struct({
      itemId: Schema.String,
    }),
  }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: {
    opened: {
      ...Workflow.EVENT_DEFAULTS,
      kind: "task",
      maybeSource: Option.some({ resource: "tracker.board", eventTypes: ["item.opened"] }),
    },
  },
  steps: (steps) => ({
    record: steps.code(noopStep),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "opened" }, to: { step: "record" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "record", endState: "done" }, to: { end: "done" } },
  ],
});

type WorkflowCountsArgs = {
  readonly workflow: string;
};

interface WorkflowCountsLine {
  readonly line: string;
  readonly tasks: number;
}

interface WorkflowCountsResult {
  readonly lines: ReadonlyArray<WorkflowCountsLine>;
}

interface MutableClockRef {
  value: number;
}

interface CapturedGatewayRequest {
  readonly url: string;
  readonly init: GatewayFetchRequestInit;
}

const deliverResourceEventRef = makeFunctionReference<"mutation", DeliverResourceEventArgs, DeliverResourceEventResult>("workflows:deliverResourceEvent");
const registerWorkflowsRef = makeFunctionReference<"action", Record<string, never>, unknown>("workflows:register");
const workflowCountsRef = makeFunctionReference<"query", WorkflowCountsArgs, WorkflowCountsResult>("workflows:counts");

interface HarnessOptions {
  readonly keys: ReadonlyArray<GatewayVerificationKey>;
  readonly nowRef: MutableClockRef;
  readonly allowedPasskeySitesForConnector: (connector: string) => ReadonlyArray<string>;
}

const setupConvexHarness = async (options: HarnessOptions) => {
  const passkeyCalls: Array<GatewayPasskeySignInput> = [];
  const workflows = [trackerWorkflow];
  const workflowNames = workflows.map((workflow) => workflow.name);
  const components = componentsGeneric();

  const workflowsMod = workflowFunctions({
    workflowNames,
    workflows,
    components,
    workerModelResources: {},
    connectors: { organization: ORG_SLUG, installed: [] },
    otherUses: [],
  });

  const projectionMod = connectorProjectionFunctions({
    ...CONNECTOR_PROJECTION_FUNCTIONS_DEFAULTS,
    organizationUuid: ORG_UUID,
    nowMs: () => options.nowRef.value,
  });

  const http = httpRouter();
  const registeredPaths = installGatewayCallbacks(http, {
    ...GATEWAY_CALLBACKS_DEFAULTS,
    organizationUuid: ORG_UUID,
    resolveKey: makeKeyResolver(options.keys),
    workflows,
    deliverResourceEvent: deliverResourceEventRef,
    allowedPasskeySitesForConnector: options.allowedPasskeySitesForConnector,
    signPasskey: (_ctx, input) => {
      passkeyCalls.push(input);
      const fakeSignature = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      return Promise.resolve({
        status: "signed",
        credentialId: Option.getOrElse(input.maybeCredentialId, () => "cred-org-1"),
        signature: fakeSignature.slice().buffer,
      });
    },
    nowMs: () => options.nowRef.value,
  });

  const app = convexTest(
    defineSchema({
      ...resourceTables,
      ...computeLauncherTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...sessionSyncTables,
      ...teamTables,
      ...connectorProjectionTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflows.ts": () => Promise.resolve(workflowsMod),
      "./convex/http.ts": () => Promise.resolve({ default: http }),
      [`./convex/${DEFAULT_GATEWAY_PROJECTION_MODULE}.ts`]: () => Promise.resolve(projectionMod),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORG_SLUG })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization: ORG_SLUG,
            policy: createTeamPolicy(ORG_SLUG, []),
            connectors: [],
            components: {},
          }),
        ),
    },
  );

  for (const name of workflowNames) {
    app.registerComponent(name, platformSchema, platformModules);
  }
  await app.action(registerWorkflowsRef, {});

  const taskCount = async (workflow: string): Promise<number> => {
    const counts = await app.query(workflowCountsRef, { workflow });
    return counts.lines.reduce((sum, line) => sum + line.tasks, 0);
  };

  return {
    app,
    registeredPaths,
    passkeyCalls,
    projectionRefs: gatewayProjectionReferences(DEFAULT_GATEWAY_PROJECTION_MODULE),
    taskCount,
  };
};

describe("mutual-auth v1 signing and verification (hmac-sha256 & ed25519)", () => {
  const hmacSigningKey: GatewaySigningKey = { keyId: "hmac-k1", scheme: "hmac-sha256", key: HMAC_SECRET };
  const hmacVerificationKey: GatewayVerificationKey = {
    keyId: "hmac-k1",
    scheme: "hmac-sha256",
    key: HMAC_SECRET,
    status: "active",
    maybeExpiresAtMs: Option.none(),
  };

  test("canonicalizes path/query and builds the exact 9-line v1 signing string matching jive-abstract-connector", async () => {
    expect(GATEWAY_AUTH_VERSION).toBe("1");
    expect(GATEWAY_MAX_CLOCK_SKEW_MS).toBe(300_000);
    expect(canonicalPathAndQuery("https://gateway.jive.sh/rpc/v1/invoke?z=9&a=2&a=1")).toBe("/rpc/v1/invoke?a=1&a=2&z=9");

    const bodyHash = await gatewaySha256Hex("hello world");
    expect(bodyHash).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");

    const canonical = canonicalSigningString({
      version: GATEWAY_AUTH_VERSION,
      direction: "org->gateway",
      method: "post",
      pathAndQuery: "/rpc/v1/invoke?a=1&z=9",
      orgUuid: ORG_UUID,
      keyId: "hmac-k1",
      timestampMs: BASE_TIME_MS,
      nonce: TEST_NONCE,
      bodySha256: bodyHash,
    });
    const lines = canonical.split("\n");
    expect(lines).toEqual(["1", "org->gateway", "POST", "/rpc/v1/invoke?a=1&z=9", ORG_UUID, "hmac-k1", String(BASE_TIME_MS), TEST_NONCE, bodyHash]);
  });

  test("round-trips HMAC-SHA256 and Ed25519 (raw & SPKI public keys) with direction separation", async () => {
    const body = JSON.stringify({ version: 1, requestId: "req-1" });
    const url = "https://gateway.jive.sh/rpc/v1/invoke?b=2&a=1";
    const reorderedUrl = "https://gateway.jive.sh/rpc/v1/invoke?a=1&b=2";

    const hmacHeaders = await signGatewayRequest({
      direction: "org->gateway",
      method: "POST",
      url,
      orgUuid: ORG_UUID,
      body,
      signingKey: hmacSigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some(TEST_NONCE),
    });

    const hmacVerified = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url: reorderedUrl,
      headers: hmacHeaders,
      body,
      resolveKey: makeKeyResolver([hmacVerificationKey]),
      nonceStore: inMemoryGatewayNonceStore(),
      maybeNowMs: Option.some(BASE_TIME_MS + 10_000),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(hmacVerified).toEqual({
      status: "verified",
      orgUuid: ORG_UUID,
      keyId: "hmac-k1",
      direction: "org->gateway",
      scheme: "hmac-sha256",
      timestampMs: BASE_TIME_MS,
      nonce: TEST_NONCE,
    });

    const keyPair = await generateEd25519KeyPair();
    const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    const spkiBytes = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));
    const rawPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));

    const edHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: "https://acme.convex.site/internal/connectors/events",
      orgUuid: ORG_UUID,
      body,
      signingKey: { keyId: "ed-k1", scheme: "ed25519", key: pkcs8Bytes },
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("ed_nonce_0123456789"),
    });

    for (const publicKeyMaterial of [rawPublicBytes, spkiBytes, keyPair.publicKey]) {
      const edVerified = await verifyGatewayRequest({
        expectedDirection: "gateway->org",
        method: "POST",
        url: "https://acme.convex.site/internal/connectors/events",
        headers: new Headers(edHeaders),
        body,
        resolveKey: makeKeyResolver([
          {
            keyId: "ed-k1",
            scheme: "ed25519",
            key: publicKeyMaterial,
            status: "active",
            maybeExpiresAtMs: Option.none(),
          },
        ]),
        nonceStore: inMemoryGatewayNonceStore(),
        maybeNowMs: Option.some(BASE_TIME_MS),
        maybeMaxClockSkewMs: Option.none(),
        maybeNonceTtlMs: Option.none(),
      });
      expect(edVerified.status).toBe("verified");
    }
  });

  test("rejects wrong direction, stale timestamp, body tamper, replayed nonce, revoked/expired keys, without polluting nonce store", async () => {
    const body = JSON.stringify({ version: 1, requestId: "req-sec" });
    const url = "https://gateway.jive.sh/rpc/v1/invoke";
    const headers = await signGatewayRequest({
      direction: "org->gateway",
      method: "POST",
      url,
      orgUuid: ORG_UUID,
      body,
      signingKey: hmacSigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some(TEST_NONCE),
    });

    const nonceStore = inMemoryGatewayNonceStore();
    const resolveKey = makeKeyResolver([hmacVerificationKey]);

    // Wrong direction (reflection attack) -> rejected as invalid_signature, nonce NOT burned.
    const wrongDirection = await verifyGatewayRequest({
      expectedDirection: "gateway->org",
      method: "POST",
      url,
      headers,
      body,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(wrongDirection.status).toBe("rejected");
    if (wrongDirection.status === "rejected") {
      expect(wrongDirection.code).toBe("invalid_signature");
    }

    // Body tamper -> body_hash_mismatch.
    const tamperedBody = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url,
      headers,
      body: `${body} `,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(tamperedBody.status).toBe("rejected");
    if (tamperedBody.status === "rejected") {
      expect(tamperedBody.code).toBe("body_hash_mismatch");
    }

    // Stale timestamp (> ±5m) -> timestamp_out_of_range.
    const stale = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url,
      headers,
      body,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS + GATEWAY_MAX_CLOCK_SKEW_MS + 1),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(stale.status).toBe("rejected");
    if (stale.status === "rejected") {
      expect(stale.code).toBe("timestamp_out_of_range");
    }

    // Revoked key -> key_revoked.
    const revoked = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url,
      headers,
      body,
      resolveKey: makeKeyResolver([{ ...hmacVerificationKey, status: "revoked" }]),
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(revoked.status).toBe("rejected");
    if (revoked.status === "rejected") {
      expect(revoked.code).toBe("key_revoked");
    }

    // Expired retiring key -> key_expired.
    const expired = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url,
      headers,
      body,
      resolveKey: makeKeyResolver([{ ...hmacVerificationKey, status: "retiring", maybeExpiresAtMs: Option.some(BASE_TIME_MS) }]),
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(expired.status).toBe("rejected");
    if (expired.status === "rejected") {
      expect(expired.code).toBe("key_expired");
    }

    // Legitimate request still succeeds (proving prior failed checks did NOT pollute nonceStore).
    const firstValid = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url,
      headers,
      body,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(firstValid.status).toBe("verified");

    // Exact replay -> replayed_nonce.
    const replayed = await verifyGatewayRequest({
      expectedDirection: "org->gateway",
      method: "POST",
      url,
      headers,
      body,
      resolveKey,
      nonceStore,
      maybeNowMs: Option.some(BASE_TIME_MS + 1_000),
      maybeMaxClockSkewMs: Option.none(),
      maybeNonceTtlMs: Option.none(),
    });
    expect(replayed.status).toBe("rejected");
    if (replayed.status === "rejected") {
      expect(replayed.code).toBe("replayed_nonce");
    }
  });
});

describe("ConnectorGatewayRpcClient (/rpc/v1/invoke & /rpc/v1/sync-projection) + synchronous #82 projection", () => {
  test("signs /rpc/v1/invoke with CF-Access headers + redirect:error and synchronously applies returned projectionDelta into Convex", async () => {
    const nowRef = { value: BASE_TIME_MS };
    const hmacKey: GatewayVerificationKey = {
      keyId: "org-k1",
      scheme: "hmac-sha256",
      key: HMAC_SECRET,
      status: "active",
      maybeExpiresAtMs: Option.none(),
    };
    const { app, projectionRefs } = await setupConvexHarness({
      keys: [hmacKey],
      nowRef,
      allowedPasskeySitesForConnector: () => [],
    });

    const gatewayNonceStore = inMemoryGatewayNonceStore();
    const capturedRequests: Array<CapturedGatewayRequest> = [];
    const inlineDelta: ConnectionProjectionDelta = {
      kind: "upsert",
      sequence: 10,
      record: makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeAccountName: Option.some("Synced Inline") }),
    };

    const client = new ConnectorGatewayRpcClient({
      ...CONNECTOR_GATEWAY_CLIENT_DEFAULTS,
      baseUrl: "https://gateway.jive.sh",
      organizationUuid: ORG_UUID,
      signingKey: { keyId: "org-k1", scheme: "hmac-sha256", key: HMAC_SECRET },
      maybeCfAccessToken: Option.some({ clientId: CF_CLIENT_ID, clientSecret: CF_CLIENT_SECRET }),
      maybeOnProjectionDelta: Option.some(async ({ deltas, maybeSchemaVersion }) => {
        await app.mutation(projectionRefs.applyProjectionDeltas, {
          deltas: deltas.map((delta) => encodeConnectionProjectionDelta(delta)),
          ...(Option.isSome(maybeSchemaVersion) ? { schemaVersion: maybeSchemaVersion.value } : {}),
        });
      }),
      nowMs: () => nowRef.value,
      fetchImpl: async (url, init) => {
        capturedRequests.push({ url, init });
        const verified = await verifyGatewayRequest({
          expectedDirection: "org->gateway",
          method: init.method,
          url,
          headers: init.headers,
          body: init.body,
          resolveKey: makeKeyResolver([hmacKey]),
          nonceStore: gatewayNonceStore,
          maybeNowMs: Option.some(nowRef.value),
          maybeMaxClockSkewMs: Option.none(),
          maybeNonceTtlMs: Option.none(),
        });
        expect(verified.status).toBe("verified");
        return Response.json(
          encodeGatewayRpcResponse({
            version: GATEWAY_PROTOCOL_VERSION,
            requestId: "req-connect-1",
            status: "ok",
            result: { connection: "conn-1" },
            projectionVersion: Option.some(10),
            projectionDelta: Option.some(inlineDelta),
            projectionDeltas: Option.none(),
            schemaVersion: Option.some(3),
          }),
          { status: 200 },
        );
      },
    });

    const invokeResult = await client.invoke({
      ...GATEWAY_INVOKE_DEFAULTS,
      connector: "tracker",
      target: { kind: "connection", action: "connect" },
      args: { code: "abc" },
      maybeRequestId: Option.some("req-connect-1"),
    });

    expect(invokeResult.status).toBe("ok");
    if (invokeResult.status === "ok") {
      expect(invokeResult.result).toEqual({ connection: "conn-1" });
      expect(Option.getOrElse(invokeResult.maybeSchemaVersion, () => 0)).toBe(3);
      expect(invokeResult.projectionDeltas).toHaveLength(1);
    }

    expect(capturedRequests).toHaveLength(1);
    const firstCapture = Option.getOrThrow(Option.fromUndefinedOr(capturedRequests[0]));
    expect(firstCapture.url).toBe(`https://gateway.jive.sh${GATEWAY_RPC_INVOKE_PATH}`);
    expect(firstCapture.init.redirect).toBe("error");
    expect(Option.fromUndefinedOr(firstCapture.init.headers[CF_ACCESS_HEADERS.clientId])).toEqual(Option.some(CF_CLIENT_ID));
    expect(Option.fromUndefinedOr(firstCapture.init.headers[CF_ACCESS_HEADERS.clientSecret])).toEqual(Option.some(CF_CLIENT_SECRET));

    // Local Convex projection was updated synchronously with zero extra round-trip.
    const listed = await app.query(projectionRefs.listProjectedConnections, {});
    expect(listed.hasMore).toBe(false);
    expect(listed.connections).toHaveLength(1);
    const projected = Option.getOrThrow(Option.fromUndefinedOr(listed.connections[0]));
    expect(projected.connectionId).toBe("tracker:conn-1");
    expect(projected.account.name).toBe("Synced Inline");
    expect(Option.fromUndefinedOr(projected.schemaVersion)).toEqual(Option.some(3));
    expect(projected.sequence).toBe(10);
  });

  test("bootstraps and reconciles projections via /rpc/v1/sync-projection and refuses cross-org/leaked errors", async () => {
    const nowRef = { value: BASE_TIME_MS };
    const hmacKey: GatewayVerificationKey = {
      keyId: "org-k1",
      scheme: "hmac-sha256",
      key: HMAC_SECRET,
      status: "active",
      maybeExpiresAtMs: Option.none(),
    };
    const { app, projectionRefs } = await setupConvexHarness({
      keys: [hmacKey],
      nowRef,
      allowedPasskeySitesForConnector: () => [],
    });

    const snapshotDelta: ConnectionProjectionDelta = {
      kind: "snapshot",
      sequence: 25,
      organization: ORG_UUID,
      connector: Option.some("tracker"),
      records: [
        makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeConnection: Option.some("conn-a"), maybeAccountName: Option.some("Alpha") }),
        makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeConnection: Option.some("conn-b"), maybeAccountName: Option.some("Beta") }),
      ],
    };

    const client = new ConnectorGatewayRpcClient({
      ...CONNECTOR_GATEWAY_CLIENT_DEFAULTS,
      baseUrl: "https://selfhosted-gateway.example.com",
      organizationUuid: ORG_UUID,
      signingKey: { keyId: "org-k1", scheme: "hmac-sha256", key: HMAC_SECRET },
      maybeCfAccessToken: Option.some({ clientId: CF_CLIENT_ID, clientSecret: CF_CLIENT_SECRET }),
      maybeOnProjectionDelta: Option.some(async ({ deltas }) => {
        await app.mutation(projectionRefs.applyProjectionDeltas, {
          deltas: deltas.map((delta) => encodeConnectionProjectionDelta(delta)),
        });
      }),
      nowMs: () => nowRef.value,
      fetchImpl: (url) => {
        if (url.endsWith(GATEWAY_RPC_SYNC_PROJECTION_PATH)) {
          return Promise.resolve(
            Response.json(
              encodeGatewaySyncProjectionResponse({
                version: GATEWAY_PROTOCOL_VERSION,
                requestId: "sync-1",
                organization: ORG_UUID,
                mode: "snapshot",
                deltas: [snapshotDelta],
                headSequence: 25,
                hasMore: false,
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(`upstream error echoing ${HMAC_SECRET_TEXT} and ${CF_CLIENT_SECRET}`, {
            status: 502,
          }),
        );
      },
    });

    const syncResult = await client.syncProjection({
      ...GATEWAY_SYNC_PROJECTION_DEFAULTS,
      maybeConnector: Option.some("tracker"),
      maybeRequestId: Option.some("sync-1"),
    });
    expect(syncResult.status).toBe("ok");

    // Zero-fanout reactive queries return bootstrapped rows immediately.
    const page1 = await app.query(projectionRefs.listProjectedConnections, { connector: "tracker", limit: 1 });
    expect(page1.hasMore).toBe(true);
    expect(page1.connections).toHaveLength(1);

    const single = await app.query(projectionRefs.getProjectedConnection, { connectionId: "tracker:conn-b" });
    expect(single).toEqual(expect.objectContaining({ connectionId: "tracker:conn-b", account: { id: "acct-1", name: "Beta" } }));

    // Error responses NEVER leak secrets or raw upstream bodies.
    const failedInvoke = await client.invoke({
      ...GATEWAY_INVOKE_DEFAULTS,
      connector: "tracker",
      target: { kind: "resource", resourceType: "board", operation: "list" },
      maybeRequestId: Option.some("req-err-1"),
    });
    expect(failedInvoke.status).toBe("error");
    if (failedInvoke.status === "error") {
      expect(failedInvoke.code).toBe("upstream_unavailable");
      expect(failedInvoke.message).not.toContain(HMAC_SECRET_TEXT);
      expect(failedInvoke.message).not.toContain(CF_CLIENT_SECRET);
    }

    // Refusal response propagates exact uniform refusal.
    const refusalClient = new ConnectorGatewayRpcClient({
      ...CONNECTOR_GATEWAY_CLIENT_DEFAULTS,
      baseUrl: "https://gateway.jive.sh",
      organizationUuid: ORG_UUID,
      signingKey: { keyId: "org-k1", scheme: "hmac-sha256", key: HMAC_SECRET },
      fetchImpl: () => {
        return Promise.resolve(
          Response.json(
            encodeGatewayRpcResponse({
              version: GATEWAY_PROTOCOL_VERSION,
              requestId: "req-refused",
              ...GATEWAY_NO_CONNECTION_REFUSAL,
            }),
            { status: 200 },
          ),
        );
      },
    });
    const refused = await refusalClient.invoke({
      ...GATEWAY_INVOKE_DEFAULTS,
      connector: "unmapped",
      target: { kind: "resource", resourceType: "board", operation: "get" },
      maybeRequestId: Option.some("req-refused"),
    });
    expect(refused).toEqual({
      status: "refused",
      requestId: "req-refused",
      reason: "the connection doesn't exist",
    });

    // Transport failures also leak zero secrets.
    const throwingClient = new ConnectorGatewayRpcClient({
      ...CONNECTOR_GATEWAY_CLIENT_DEFAULTS,
      baseUrl: "https://gateway.jive.sh",
      organizationUuid: ORG_UUID,
      signingKey: { keyId: "org-k1", scheme: "hmac-sha256", key: HMAC_SECRET },
      maybeCfAccessToken: Option.some({ clientId: CF_CLIENT_ID, clientSecret: CF_CLIENT_SECRET }),
      fetchImpl: () => Promise.reject(new Error(`redirect failed with ${CF_CLIENT_SECRET} and ${HMAC_SECRET_TEXT}`)),
    });
    const transportFailure = await throwingClient.invoke({
      ...GATEWAY_INVOKE_DEFAULTS,
      connector: "tracker",
      target: { kind: "connection", action: "forOrganization" },
      maybeRequestId: Option.some("req-redirect-fail"),
    });
    expect(transportFailure.status).toBe("error");
    if (transportFailure.status === "error") {
      expect(transportFailure.message).not.toContain(CF_CLIENT_SECRET);
      expect(transportFailure.message).not.toContain(HMAC_SECRET_TEXT);
    }
  });
});

describe("Convex projection monotonic guards & zero-fanout reads (#82)", () => {
  test("enforces monotonic sequence, revision, and schemaVersion guards across upsert, delete, snapshot, and schema updates", async () => {
    const nowRef = { value: BASE_TIME_MS };
    const { app, projectionRefs } = await setupConvexHarness({
      keys: [],
      nowRef,
      allowedPasskeySitesForConnector: () => [],
    });

    // 1. Apply initial upsert at sequence 5, version 2, schemaVersion 4.
    const initial = await app.mutation(projectionRefs.applyProjectionDelta, {
      delta: encodeConnectionProjectionDelta({
        kind: "upsert",
        sequence: 5,
        record: makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeVersion: Option.some(2), maybeAccountName: Option.some("Fresh Name") }),
      }),
      schemaVersion: 4,
    });
    expect(initial).toEqual({ status: "applied", applied: 1, skipped: 0, deleted: 0 });

    // 2. Stale lower sequence (4) is ignored without clobbering.
    const staleSeq = await app.mutation(projectionRefs.applyProjectionDelta, {
      delta: encodeConnectionProjectionDelta({
        kind: "upsert",
        sequence: 4,
        record: makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeVersion: Option.some(9), maybeAccountName: Option.some("Stale Seq") }),
      }),
    });
    expect(staleSeq.status).toBe("stale");

    // 3. Same sequence (5) with lower version (1 < 2) is ignored.
    const staleVersion = await app.mutation(projectionRefs.applyProjectionDelta, {
      delta: encodeConnectionProjectionDelta({
        kind: "upsert",
        sequence: 5,
        record: makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeVersion: Option.some(1), maybeAccountName: Option.some("Stale Ver") }),
      }),
    });
    expect(staleVersion.status).toBe("stale");

    // 4. Stale delete at sequence 4 is ignored.
    const staleDelete = await app.mutation(projectionRefs.applyProjectionDelta, {
      delta: encodeConnectionProjectionDelta({
        kind: "delete",
        sequence: 4,
        connector: "tracker",
        organization: ORG_UUID,
        connection: "conn-1",
        deletedAt: BASE_TIME_MS,
      }),
    });
    expect(staleDelete.status).toBe("stale");

    const stillFresh = await app.query(projectionRefs.getProjectedConnection, { connectionId: "tracker:conn-1" });
    expect(stillFresh).toEqual(expect.objectContaining({ account: { id: "acct-1", name: "Fresh Name" }, version: 2, sequence: 5 }));

    // 5. Cross-org delta is rejected.
    const crossOrg = await app.mutation(projectionRefs.applyProjectionDelta, {
      delta: encodeConnectionProjectionDelta({
        kind: "upsert",
        sequence: 99,
        record: makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeOrganization: Option.some(OTHER_ORG_UUID) }),
      }),
    });
    expect(crossOrg).toEqual({ status: "rejected", reason: "organization_mismatch" });

    // 6. Schema version monotonic guard.
    const schemaV5 = await app.mutation(projectionRefs.upsertProjectionSchema, {
      connector: "tracker",
      schemaVersion: 5,
      providers: [{ provider: "tracker", resourceTypes: ["board", "issue"] }],
    });
    expect(schemaV5).toEqual({ status: "applied", schemaVersion: 5 });

    const schemaV3 = await app.mutation(projectionRefs.upsertProjectionSchema, {
      connector: "tracker",
      schemaVersion: 3,
      providers: [{ provider: "tracker", resourceTypes: ["board"] }],
    });
    expect(schemaV3).toEqual({ status: "stale", currentSchemaVersion: 5 });

    const schemas = await app.query(projectionRefs.listProjectionSchemas, {});
    expect(schemas).toHaveLength(1);
    const firstSchema = Option.getOrThrow(Option.fromUndefinedOr(schemas[0]));
    expect(firstSchema).toEqual(expect.objectContaining({ connector: "tracker", schemaVersion: 5 }));

    // 7. Newer delete at sequence 6 removes the connection cleanly.
    const validDelete = await app.mutation(projectionRefs.applyProjectionDelta, {
      delta: encodeConnectionProjectionDelta({
        kind: "delete",
        sequence: 6,
        connector: "tracker",
        organization: ORG_UUID,
        connection: "conn-1",
        deletedAt: BASE_TIME_MS + 1_000,
      }),
    });
    expect(validDelete).toEqual({ status: "applied", applied: 1, skipped: 0, deleted: 1 });

    const afterDelete = await app.query(projectionRefs.getProjectedConnection, { connectionId: "tracker:conn-1" });
    expect(afterDelete).toBeNull();
  });

  test("app/gateway/projection.ts never calls .collect() on Convex queries", () => {
    const source = readFileSync(path.resolve(import.meta.dir, "..", "app/gateway/projection.ts"), "utf8");
    expect(source).not.toContain(".collect(");
  });
});

describe("signed gateway->org HTTP callback routes (installGatewayCallbacks)", () => {
  test("verifies direction, body, timestamp, and Convex nonce replay across /events, /projection-sync, and /passkey-sign", async () => {
    const nowRef = { value: BASE_TIME_MS };
    const keyPair = await generateEd25519KeyPair();
    const pkcs8Bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
    const spkiBytes = new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey));

    const gatewaySigningKey: GatewaySigningKey = { keyId: "gw-ed-1", scheme: "ed25519", key: pkcs8Bytes };
    const gatewayVerificationKey: GatewayVerificationKey = {
      keyId: "gw-ed-1",
      scheme: "ed25519",
      key: spkiBytes,
      status: "active",
      maybeExpiresAtMs: Option.none(),
    };
    const hmacFallbackKey: GatewayVerificationKey = {
      keyId: "gw-hmac-1",
      scheme: "hmac-sha256",
      key: HMAC_SECRET_V2,
      status: "active",
      maybeExpiresAtMs: Option.none(),
    };

    const { app, registeredPaths, passkeyCalls, projectionRefs, taskCount } = await setupConvexHarness({
      keys: [gatewayVerificationKey, hmacFallbackKey],
      nowRef,
      allowedPasskeySitesForConnector: (connector) => (connector === "tracker" ? ["tracker.example.com"] : []),
    });

    expect(registeredPaths).toEqual([GATEWAY_CALLBACK_EVENTS_PATH, GATEWAY_CALLBACK_PROJECTION_SYNC_PATH, GATEWAY_CALLBACK_PASSKEY_SIGN_PATH]);

    // 1. /internal/connectors/events dispatches verified ResourceEventEnvelope[] -> workflows:deliverResourceEvent.
    const eventsBody = JSON.stringify(
      encodeGatewayEventsCallbackRequest({
        version: GATEWAY_PROTOCOL_VERSION,
        deliveryId: "deliv-evt-1",
        connector: "tracker",
        organization: ORG_UUID,
        connection: Option.some("conn-1"),
        source: "webhook",
        events: [
          {
            provider: "tracker",
            resourceType: "board",
            instance: "board-42",
            eventType: "item.opened",
            eventId: "evt-gw-1",
            occurredAt: BASE_TIME_MS,
            payload: { itemId: "ITEM-42" },
          },
        ],
        sentAt: BASE_TIME_MS,
      }),
    );

    const eventsUrl = `https://acme.convex.site${GATEWAY_CALLBACK_EVENTS_PATH}`;
    const wrongDirHeaders = await signGatewayRequest({
      direction: "org->gateway",
      method: "POST",
      url: eventsUrl,
      orgUuid: ORG_UUID,
      body: eventsBody,
      signingKey: gatewaySigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("cb_nonce_wrong_dir_1"),
    });
    const wrongDirRes = await app.fetch(GATEWAY_CALLBACK_EVENTS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...wrongDirHeaders },
      body: eventsBody,
    });
    expect(wrongDirRes.status).toBe(401);
    expect(await taskCount("gatewayItemAudit")).toBe(0);

    const validEventsHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: eventsUrl,
      orgUuid: ORG_UUID,
      body: eventsBody,
      signingKey: gatewaySigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("cb_nonce_events_0001"),
    });
    const eventsRes = await app.fetch(GATEWAY_CALLBACK_EVENTS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...validEventsHeaders },
      body: eventsBody,
    });
    expect(eventsRes.status).toBe(200);
    expect(await eventsRes.json()).toEqual({
      status: "received",
      deliveryId: "deliv-evt-1",
      delivered: 1,
      duplicates: 0,
      ignored: 0,
      refused: 0,
    });
    expect(await taskCount("gatewayItemAudit")).toBe(1);

    // Replaying exact same signed callback is rejected by Convex gatewayCallbackNonces -> 401.
    const replayEventsRes = await app.fetch(GATEWAY_CALLBACK_EVENTS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...validEventsHeaders },
      body: eventsBody,
    });
    expect(replayEventsRes.status).toBe(401);
    expect(await taskCount("gatewayItemAudit")).toBe(1);

    // 2. /internal/connectors/projection-sync updates Convex projection tables atomically.
    const syncBody = JSON.stringify(
      encodeGatewayProjectionSyncCallbackRequest({
        version: GATEWAY_PROTOCOL_VERSION,
        deliveryId: "deliv-sync-1",
        organization: ORG_UUID,
        deltas: [
          {
            kind: "upsert",
            sequence: 12,
            record: makeProjectionRecord({
              ...RECORD_OVERRIDES_DEFAULTS,
              maybeConnection: Option.some("conn-pushed"),
              maybeStatus: Option.some({ _tag: "SignInExpired" }),
            }),
          },
        ],
        headSequence: 12,
        sentAt: BASE_TIME_MS,
      }),
    );
    const syncUrl = `https://acme.convex.site${GATEWAY_CALLBACK_PROJECTION_SYNC_PATH}`;
    const syncHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: syncUrl,
      orgUuid: ORG_UUID,
      body: syncBody,
      signingKey: { keyId: "gw-hmac-1", scheme: "hmac-sha256", key: HMAC_SECRET_V2 },
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("cb_nonce_sync_000001"),
    });
    const syncRes = await app.fetch(GATEWAY_CALLBACK_PROJECTION_SYNC_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncHeaders },
      body: syncBody,
    });
    expect(syncRes.status).toBe(200);
    expect(await syncRes.json()).toEqual({
      status: "synced",
      deliveryId: "deliv-sync-1",
      headSequence: 12,
      applied: 1,
      skipped: 0,
      deleted: 0,
    });

    const pushedRow = await app.query(projectionRefs.getProjectedConnection, { connectionId: "tracker:conn-pushed" });
    expect(pushedRow).toEqual(
      expect.objectContaining({
        connectionId: "tracker:conn-pushed",
        status: { _tag: "SignInExpired" },
        sequence: 12,
      }),
    );

    // Cross-org delta inside a validly signed callback is refused with 403.
    const crossOrgSyncBody = JSON.stringify(
      encodeGatewayProjectionSyncCallbackRequest({
        version: GATEWAY_PROTOCOL_VERSION,
        deliveryId: "deliv-sync-cross",
        organization: ORG_UUID,
        deltas: [
          {
            kind: "upsert",
            sequence: 13,
            record: makeProjectionRecord({ ...RECORD_OVERRIDES_DEFAULTS, maybeOrganization: Option.some(OTHER_ORG_UUID) }),
          },
        ],
        headSequence: 13,
        sentAt: BASE_TIME_MS,
      }),
    );
    const crossOrgSyncHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: syncUrl,
      orgUuid: ORG_UUID,
      body: crossOrgSyncBody,
      signingKey: gatewaySigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("cb_nonce_sync_cross1"),
    });
    const crossOrgSyncRes = await app.fetch(GATEWAY_CALLBACK_PROJECTION_SYNC_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...crossOrgSyncHeaders },
      body: crossOrgSyncBody,
    });
    expect(crossOrgSyncRes.status).toBe(403);

    // 3. /internal/connectors/passkey-sign enforces connector passkey site allowlist.
    const passkeyUrl = `https://acme.convex.site${GATEWAY_CALLBACK_PASSKEY_SIGN_PATH}`;
    const assertionBytes = gatewayEncodeBase64Url(new Uint8Array([9, 8, 7, 6, 5, 4]));

    const disallowedPasskeyBody = JSON.stringify(
      encodeGatewayPasskeySignCallbackRequest({
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: "pk-req-denied",
        connector: "tracker",
        organization: ORG_UUID,
        connection: Option.some("conn-1"),
        rpId: "other-site.example.com",
        credentialId: Option.none(),
        signedBytesBase64Url: assertionBytes,
      }),
    );
    const disallowedPasskeyHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: passkeyUrl,
      orgUuid: ORG_UUID,
      body: disallowedPasskeyBody,
      signingKey: gatewaySigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("cb_nonce_pk_denied_1"),
    });
    const disallowedPasskeyRes = await app.fetch(GATEWAY_CALLBACK_PASSKEY_SIGN_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...disallowedPasskeyHeaders },
      body: disallowedPasskeyBody,
    });
    expect(disallowedPasskeyRes.status).toBe(200);
    const decodedDisallowed = decodeGatewayPasskeySignCallbackResponse(await disallowedPasskeyRes.json());
    expect(decodedDisallowed).toEqual({
      version: GATEWAY_PROTOCOL_VERSION,
      requestId: "pk-req-denied",
      status: "refused",
      reason: "Connector does not declare requested passkey site.",
    });
    expect(passkeyCalls).toHaveLength(0);

    const allowedPasskeyBody = JSON.stringify(
      encodeGatewayPasskeySignCallbackRequest({
        version: GATEWAY_PROTOCOL_VERSION,
        requestId: "pk-req-ok",
        connector: "tracker",
        organization: ORG_UUID,
        connection: Option.some("conn-1"),
        rpId: "tracker.example.com",
        credentialId: Option.some("cred-custom"),
        signedBytesBase64Url: assertionBytes,
      }),
    );
    const allowedPasskeyHeaders = await signGatewayRequest({
      direction: "gateway->org",
      method: "POST",
      url: passkeyUrl,
      orgUuid: ORG_UUID,
      body: allowedPasskeyBody,
      signingKey: gatewaySigningKey,
      maybeTimestampMs: Option.some(BASE_TIME_MS),
      maybeNonce: Option.some("cb_nonce_pk_allowed1"),
    });
    const allowedPasskeyRes = await app.fetch(GATEWAY_CALLBACK_PASSKEY_SIGN_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...allowedPasskeyHeaders },
      body: allowedPasskeyBody,
    });
    expect(allowedPasskeyRes.status).toBe(200);
    const decodedAllowed = decodeGatewayPasskeySignCallbackResponse(await allowedPasskeyRes.json());
    expect(decodedAllowed).toEqual({
      version: GATEWAY_PROTOCOL_VERSION,
      requestId: "pk-req-ok",
      status: "signed",
      credentialId: "cred-custom",
      signatureBase64Url: gatewayEncodeBase64Url(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
    });
    expect(passkeyCalls).toHaveLength(1);

    // Tampered body on passkey callback -> 401.
    const tamperedPasskeyRes = await app.fetch(GATEWAY_CALLBACK_PASSKEY_SIGN_PATH, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...allowedPasskeyHeaders,
        [GATEWAY_HEADERS.nonce]: "cb_nonce_pk_tampered",
      },
      body: `${allowedPasskeyBody} `,
    });
    expect(tamperedPasskeyRes.status).toBe(401);
  });
});
