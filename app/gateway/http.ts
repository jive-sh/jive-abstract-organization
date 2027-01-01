import type { OrganizationWorkflow, ResourceEventEnvelope } from "@jive-sh/workflow-platform";
import { httpActionGeneric, type GenericActionCtx, type GenericDataModel, type HttpRouter } from "convex/server";
import { Option, Schema } from "effect";
import { dispatchResourceEvents, type DeliverResourceEventRef } from "../connectors/events";
import {
  GATEWAY_UUID_PATTERN,
  gatewayDecodeBase64Url,
  gatewayEncodeBase64Url,
  verifyGatewayRequest,
  type GatewayKeyResolver,
  type GatewayNonceStore,
} from "./auth";
import { DEFAULT_GATEWAY_PROJECTION_MODULE, gatewayProjectionReferences } from "./projection";
import {
  decodeGatewayEventsCallbackRequest,
  decodeGatewayPasskeySignCallbackRequest,
  decodeGatewayProjectionSyncCallbackRequest,
  encodeConnectionProjectionDelta,
  encodeGatewayPasskeySignCallbackResponse,
  GATEWAY_CALLBACK_EVENTS_PATH,
  GATEWAY_CALLBACK_PASSKEY_SIGN_PATH,
  GATEWAY_CALLBACK_PROJECTION_SYNC_PATH,
  GATEWAY_PROTOCOL_VERSION,
  type ConnectionProjectionDelta,
  type GatewayEventsCallbackRequest,
  type GatewayPasskeySignCallbackRequest,
  type GatewayProjectionSyncCallbackRequest,
} from "./protocol";

/**
 * Signed `gateway->org` HTTP callback routes mounted on an organization's Convex `HttpRouter`:
 * - `POST /internal/connectors/events` (verified `ResourceEventEnvelope[]` -> `workflows:deliverResourceEvent`)
 * - `POST /internal/connectors/projection-sync` (atomic local Convex projection delta updates)
 * - `POST /internal/connectors/passkey-sign` (per-connector `rpId`-scoped organization passkey signing)
 *
 * Every route enforces:
 * 1. `Content-Type: application/json` and bounded streaming body read (`1 MiB` default cap).
 * 2. Mutual-auth v1 verification (`hmac-sha256` or `ed25519`) strictly bound to `direction === "gateway->org"`,
 *    ±5m timestamp window, SHA-256 body digest, and atomic nonce replay protection (backed by Convex
 *    `gatewayCallbackNonces` by default).
 * 3. Organization UUID cross-check (`authResult.orgUuid === organizationUuid` and body `organization === organizationUuid`).
 * 4. Strict Effect Schema validation (`onExcessProperty: "error"`) before any mutation or workflow dispatch.
 */

export const DEFAULT_GATEWAY_CALLBACK_MAX_BODY_BYTES = 1_048_576;

const DECIMAL_NON_NEGATIVE_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const NO_STORE_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

const RecordPayloadSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeRecordPayload = Schema.decodeUnknownOption(RecordPayloadSchema);

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

interface BoundedBodyOk {
  readonly status: "ok";
  readonly bytes: Uint8Array;
}

interface BoundedBodyTooLarge {
  readonly status: "too_large";
}

interface BoundedBodyInvalidContentLength {
  readonly status: "invalid_content_length";
}

type BoundedBodyReadResult = BoundedBodyOk | BoundedBodyTooLarge | BoundedBodyInvalidContentLength;

const readBoundedBody = async (request: Request, maxBodyBytes: number): Promise<BoundedBodyReadResult> => {
  const maybeContentLength = Option.fromNullOr(request.headers.get("content-length"));
  if (Option.isSome(maybeContentLength)) {
    const trimmed = maybeContentLength.value.trim();
    if (!DECIMAL_NON_NEGATIVE_PATTERN.test(trimmed)) {
      return { status: "invalid_content_length" };
    }
    const declaredLength = Number(trimmed);
    if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBodyBytes) {
      return { status: "too_large" };
    }
  }

  const maybeBody = Option.fromNullOr(request.body);
  if (Option.isNone(maybeBody)) {
    return { status: "ok", bytes: new Uint8Array(0) };
  }

  const reader = maybeBody.value.getReader();
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  try {
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      const maybeChunk = Option.fromUndefinedOr(step.value);
      if (Option.isNone(maybeChunk)) {
        continue;
      }
      const rawChunk: unknown = maybeChunk.value;
      if (!(rawChunk instanceof Uint8Array)) {
        continue;
      }
      totalBytes += rawChunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors after enforcing the byte cap.
        }
        return { status: "too_large" };
      }
      chunks.push(rawChunk);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "ok", bytes: combined };
};

const isJsonContentType = (headers: Headers): boolean => {
  const maybeContentType = Option.fromNullOr(headers.get("content-type"));
  if (Option.isNone(maybeContentType)) {
    return false;
  }
  const rawMediaType = Option.getOrElse(Option.fromUndefinedOr(maybeContentType.value.split(";")[0]), () => "");
  return rawMediaType.trim().toLowerCase() === "application/json";
};

const jsonResponse = (status: number, body: unknown): Response => {
  return new Response(JSON.stringify(body), {
    status,
    headers: NO_STORE_HEADERS,
  });
};

const parseUtf8Json = (bytes: Uint8Array): Option.Option<unknown> => {
  try {
    return Option.some(parseJsonUnknown(utf8Decoder.decode(bytes)));
  } catch {
    return Option.none();
  }
};

const deltaBelongsToOrganization = (delta: ConnectionProjectionDelta, organizationUuid: string): boolean => {
  if (delta.kind === "upsert") {
    return delta.record.organization === organizationUuid;
  }
  if (delta.kind === "delete") {
    return delta.organization === organizationUuid;
  }
  return delta.organization === organizationUuid && delta.records.every((record) => record.organization === organizationUuid);
};

export interface GatewayPasskeySignInput {
  readonly connector: string;
  readonly organizationUuid: string;
  readonly rpId: string;
  readonly maybeConnection: Option.Option<string>;
  readonly maybeCredentialId: Option.Option<string>;
  readonly signedBytes: ArrayBuffer;
}

export interface GatewayPasskeySignSignedOutcome {
  readonly status: "signed";
  readonly credentialId: string;
  readonly signature: ArrayBuffer;
}

export interface GatewayPasskeySignRefusedOutcome {
  readonly status: "refused";
  readonly reason: string;
}

export type GatewayPasskeySignOutcome = GatewayPasskeySignSignedOutcome | GatewayPasskeySignRefusedOutcome;

export type GatewayPasskeySigner = (ctx: GenericActionCtx<GenericDataModel>, input: GatewayPasskeySignInput) => Promise<GatewayPasskeySignOutcome>;

export interface InstallGatewayCallbacksInput {
  /** Lowercase UUID identifying this organization. */
  readonly organizationUuid: string;
  /** Resolves `gateway->org` verification keys (`hmac-sha256` or `ed25519`) for inbound callbacks. */
  readonly resolveKey: GatewayKeyResolver;
  /** Installed workflows whose resource start events receive verified Gateway events. */
  readonly workflows: ReadonlyArray<Pick<OrganizationWorkflow, "name" | "graph">>;
  /** Reference to the organization's `workflows:deliverResourceEvent` mutation. */
  readonly deliverResourceEvent: DeliverResourceEventRef;
  /** Convex module exporting `connectorProjectionFunctions` (defaults to `DEFAULT_GATEWAY_PROJECTION_MODULE`). */
  readonly projectionModule: string;
  /** Optional custom replay nonce store (defaults to atomic Convex `gatewayCallbackNonces` table). */
  readonly maybeNonceStore: Option.Option<GatewayNonceStore>;
  /** Returns the allowed WebAuthn `rpId`s declared by `connector` (empty by default, fail-closed). */
  readonly allowedPasskeySitesForConnector: (connector: string) => ReadonlyArray<string>;
  /** Organization passkey signer invoked only after mutual auth + `rpId` allowlist verification. */
  readonly signPasskey: GatewayPasskeySigner;
  /** Maximum accepted raw JSON body size in bytes (defaults to `1_048_576`). */
  readonly maxBodyBytes: number;
  /** Optional clock skew override in milliseconds (defaults to `GATEWAY_MAX_CLOCK_SKEW_MS`). */
  readonly maybeMaxClockSkewMs: Option.Option<number>;
  /** Optional nonce TTL override in milliseconds (defaults to `GATEWAY_NONCE_TTL_MS`). */
  readonly maybeNonceTtlMs: Option.Option<number>;
  /** Optional clock provider in epoch milliseconds (defaults to `Date.now`). */
  readonly nowMs: () => number;
}

export type GatewayCallbacksDefaults = Pick<
  InstallGatewayCallbacksInput,
  | "projectionModule"
  | "maybeNonceStore"
  | "allowedPasskeySitesForConnector"
  | "signPasskey"
  | "maxBodyBytes"
  | "maybeMaxClockSkewMs"
  | "maybeNonceTtlMs"
  | "nowMs"
>;

export const GATEWAY_CALLBACKS_DEFAULTS: GatewayCallbacksDefaults = {
  projectionModule: DEFAULT_GATEWAY_PROJECTION_MODULE,
  maybeNonceStore: Option.none(),
  allowedPasskeySitesForConnector: () => [],
  signPasskey: () => Promise.resolve({ status: "refused", reason: "Organization passkey signing is not configured." }),
  maxBodyBytes: DEFAULT_GATEWAY_CALLBACK_MAX_BODY_BYTES,
  maybeMaxClockSkewMs: Option.none(),
  maybeNonceTtlMs: Option.none(),
  nowMs: () => Date.now(),
};

interface VerifiedCallbackOk {
  readonly ok: true;
  readonly rawJson: unknown;
}

interface VerifiedCallbackRejected {
  readonly ok: false;
  readonly response: Response;
}

type VerifiedCallbackOutcome = VerifiedCallbackOk | VerifiedCallbackRejected;

const tryDecodeEventsCallback = (rawJson: unknown): Option.Option<GatewayEventsCallbackRequest> => {
  try {
    return Option.some(decodeGatewayEventsCallbackRequest(rawJson));
  } catch {
    return Option.none();
  }
};

const tryDecodeProjectionSyncCallback = (rawJson: unknown): Option.Option<GatewayProjectionSyncCallbackRequest> => {
  try {
    return Option.some(decodeGatewayProjectionSyncCallbackRequest(rawJson));
  } catch {
    return Option.none();
  }
};

const tryDecodePasskeySignCallback = (rawJson: unknown): Option.Option<GatewayPasskeySignCallbackRequest> => {
  try {
    return Option.some(decodeGatewayPasskeySignCallbackRequest(rawJson));
  } catch {
    return Option.none();
  }
};

/**
 * Registers the three signed `gateway->org` HTTP callback routes on `http`:
 * - `POST /internal/connectors/events`
 * - `POST /internal/connectors/projection-sync`
 * - `POST /internal/connectors/passkey-sign`
 */
export function installGatewayCallbacks(http: HttpRouter, input: InstallGatewayCallbacksInput): readonly [string, string, string] {
  if (!GATEWAY_UUID_PATTERN.test(input.organizationUuid)) {
    throw new Error(`Invalid organization UUID ${JSON.stringify(input.organizationUuid)}`);
  }
  if (!Number.isInteger(input.maxBodyBytes) || input.maxBodyBytes < 1) {
    throw new Error(`maxBodyBytes must be a positive integer (got ${String(input.maxBodyBytes)})`);
  }

  const projectionRefs = gatewayProjectionReferences(input.projectionModule);

  const verifyIncomingCallback = async (ctx: GenericActionCtx<GenericDataModel>, request: Request): Promise<VerifiedCallbackOutcome> => {
    if (!isJsonContentType(request.headers)) {
      return { ok: false, response: jsonResponse(415, { status: "refused", reason: "Unsupported media type." }) };
    }

    const bodyResult = await readBoundedBody(request, input.maxBodyBytes);
    if (bodyResult.status === "invalid_content_length") {
      return { ok: false, response: jsonResponse(400, { status: "refused", reason: "Invalid Content-Length header." }) };
    }
    if (bodyResult.status === "too_large") {
      return { ok: false, response: jsonResponse(413, { status: "refused", reason: "Gateway callback payload is too large." }) };
    }

    const nonceStore: GatewayNonceStore = Option.getOrElse(input.maybeNonceStore, () => {
      return {
        recordIfFresh: async (record) => await ctx.runMutation(projectionRefs.recordCallbackNonce, record),
      };
    });

    const authResult = await verifyGatewayRequest({
      expectedDirection: "gateway->org",
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: bodyResult.bytes,
      resolveKey: input.resolveKey,
      nonceStore,
      maybeNowMs: Option.some(input.nowMs()),
      maybeMaxClockSkewMs: input.maybeMaxClockSkewMs,
      maybeNonceTtlMs: input.maybeNonceTtlMs,
    });
    if (authResult.status === "rejected") {
      return { ok: false, response: jsonResponse(401, { status: "refused", reason: "Unauthorized gateway callback." }) };
    }
    if (authResult.orgUuid !== input.organizationUuid) {
      return { ok: false, response: jsonResponse(403, { status: "refused", reason: "Organization mismatch." }) };
    }

    const maybeRawJson = parseUtf8Json(bodyResult.bytes);
    if (Option.isNone(maybeRawJson)) {
      return { ok: false, response: jsonResponse(400, { status: "refused", reason: "Invalid JSON body." }) };
    }

    return { ok: true, rawJson: maybeRawJson.value };
  };

  http.route({
    path: GATEWAY_CALLBACK_EVENTS_PATH,
    method: "POST",
    handler: httpActionGeneric(async (ctx, request) => {
      const verified = await verifyIncomingCallback(ctx, request);
      if (!verified.ok) {
        return verified.response;
      }

      const maybePayload = tryDecodeEventsCallback(verified.rawJson);
      if (Option.isNone(maybePayload)) {
        return jsonResponse(400, { status: "refused", reason: "Malformed gateway events callback payload." });
      }
      const payload = maybePayload.value;
      if (payload.organization !== input.organizationUuid) {
        return jsonResponse(403, { status: "refused", reason: "Organization mismatch." });
      }

      const envelopes: Array<ResourceEventEnvelope> = [];
      for (const event of payload.events) {
        const maybeRecordPayload = decodeRecordPayload(event.payload);
        if (Option.isNone(maybeRecordPayload)) {
          return jsonResponse(400, { status: "refused", reason: "Gateway resource event payload must be a JSON object." });
        }
        envelopes.push({
          provider: event.provider,
          resourceType: event.resourceType,
          instance: event.instance,
          eventType: event.eventType,
          eventId: event.eventId,
          occurredAt: event.occurredAt,
          payload: maybeRecordPayload.value,
        });
      }

      const summary = await dispatchResourceEvents(ctx, {
        workflows: input.workflows,
        deliverResourceEventRef: input.deliverResourceEvent,
        events: envelopes,
      });

      return jsonResponse(200, {
        status: "received",
        deliveryId: payload.deliveryId,
        ...summary,
      });
    }),
  });

  http.route({
    path: GATEWAY_CALLBACK_PROJECTION_SYNC_PATH,
    method: "POST",
    handler: httpActionGeneric(async (ctx, request) => {
      const verified = await verifyIncomingCallback(ctx, request);
      if (!verified.ok) {
        return verified.response;
      }

      const maybePayload = tryDecodeProjectionSyncCallback(verified.rawJson);
      if (Option.isNone(maybePayload)) {
        return jsonResponse(400, { status: "refused", reason: "Malformed gateway projection-sync callback payload." });
      }
      const payload = maybePayload.value;
      if (payload.organization !== input.organizationUuid) {
        return jsonResponse(403, { status: "refused", reason: "Organization mismatch." });
      }
      if (!payload.deltas.every((delta) => deltaBelongsToOrganization(delta, input.organizationUuid))) {
        return jsonResponse(403, { status: "refused", reason: "Cross-organization projection delta refused." });
      }

      const result = await ctx.runMutation(projectionRefs.applyProjectionDeltas, {
        deltas: payload.deltas.map((delta) => encodeConnectionProjectionDelta(delta)),
      });

      return jsonResponse(200, {
        status: "synced",
        deliveryId: payload.deliveryId,
        headSequence: payload.headSequence,
        applied: result.applied,
        skipped: result.skipped,
        deleted: result.deleted,
      });
    }),
  });

  http.route({
    path: GATEWAY_CALLBACK_PASSKEY_SIGN_PATH,
    method: "POST",
    handler: httpActionGeneric(async (ctx, request) => {
      const verified = await verifyIncomingCallback(ctx, request);
      if (!verified.ok) {
        return verified.response;
      }

      const maybePayload = tryDecodePasskeySignCallback(verified.rawJson);
      if (Option.isNone(maybePayload)) {
        return jsonResponse(400, { status: "refused", reason: "Malformed gateway passkey-sign callback payload." });
      }
      const payload = maybePayload.value;
      if (payload.organization !== input.organizationUuid) {
        return jsonResponse(403, { status: "refused", reason: "Organization mismatch." });
      }

      const allowedSites = input.allowedPasskeySitesForConnector(payload.connector);
      if (!allowedSites.includes(payload.rpId)) {
        return jsonResponse(
          200,
          encodeGatewayPasskeySignCallbackResponse({
            version: GATEWAY_PROTOCOL_VERSION,
            requestId: payload.requestId,
            status: "refused",
            reason: "Connector does not declare requested passkey site.",
          }),
        );
      }

      const maybeSignedBytes = gatewayDecodeBase64Url(payload.signedBytesBase64Url);
      if (Option.isNone(maybeSignedBytes) || maybeSignedBytes.value.byteLength === 0) {
        return jsonResponse(400, { status: "refused", reason: "Invalid signedBytesBase64Url payload." });
      }

      const outcome = await input.signPasskey(ctx, {
        connector: payload.connector,
        organizationUuid: input.organizationUuid,
        rpId: payload.rpId,
        maybeConnection: payload.connection,
        maybeCredentialId: payload.credentialId,
        signedBytes: maybeSignedBytes.value.slice().buffer,
      });

      if (outcome.status === "refused") {
        return jsonResponse(
          200,
          encodeGatewayPasskeySignCallbackResponse({
            version: GATEWAY_PROTOCOL_VERSION,
            requestId: payload.requestId,
            status: "refused",
            reason: outcome.reason,
          }),
        );
      }

      return jsonResponse(
        200,
        encodeGatewayPasskeySignCallbackResponse({
          version: GATEWAY_PROTOCOL_VERSION,
          requestId: payload.requestId,
          status: "signed",
          credentialId: outcome.credentialId,
          signatureBase64Url: gatewayEncodeBase64Url(new Uint8Array(outcome.signature)),
        }),
      );
    }),
  });

  return [GATEWAY_CALLBACK_EVENTS_PATH, GATEWAY_CALLBACK_PROJECTION_SYNC_PATH, GATEWAY_CALLBACK_PASSKEY_SIGN_PATH] as const;
}
