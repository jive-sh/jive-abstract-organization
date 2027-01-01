import { Option } from "effect";
import {
  cloudflareAccessHeaders,
  GATEWAY_UUID_PATTERN,
  generateGatewayNonce,
  signGatewayRequest,
  type CloudflareAccessServiceToken,
  type GatewaySigningKey,
} from "./gateway-auth";
import {
  decodeGatewayRpcResponse,
  decodeGatewaySyncProjectionResponse,
  encodeGatewayRpcRequest,
  encodeGatewaySyncProjectionRequest,
  GATEWAY_PROTOCOL_VERSION,
  GATEWAY_RPC_INVOKE_PATH,
  GATEWAY_RPC_SYNC_PROJECTION_PATH,
  type ConnectionProjectionDelta,
  type GatewayRpcErrorCode,
  type GatewayRpcRequest,
  type GatewayRpcResponse,
  type GatewayRpcResponseOk,
  type GatewayRpcTarget,
  type GatewaySyncProjectionRequest,
  type GatewaySyncProjectionResponse,
} from "./gateway-protocol";

/**
 * Authenticated Org -> Connector Gateway RPC client (`POST /rpc/v1/invoke` and `POST /rpc/v1/sync-projection`).
 *
 * Supports both Jive-managed multi-tenant Gateways (optionally fronted by Cloudflare Access service tokens) and
 * self-hosted organization Gateways. Enforces:
 * - Mutual-auth v1 request signing (`hmac-sha256` or `ed25519`) with `direction: "org->gateway"`.
 * - `redirect: "error"` on every outbound request so signed auth headers are never forwarded across redirects.
 * - Strict HTTPS base URL validation (with opt-in `allowInsecureLocalhost` solely for loopback development/tests).
 * - Zero secret/token leakage in returned error messages or thrown errors.
 * - Synchronous application of returned `projectionDelta` / `projectionDeltas` with zero extra round-trip.
 */

export const GATEWAY_RPC_CLIENT_DEFAULT_TIMEOUT_MS = 30_000;

export interface GatewayFetchRequestInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly redirect: "error";
  readonly signal: AbortSignal;
}

export type GatewayFetchImpl = (url: string, init: GatewayFetchRequestInit) => Promise<Response>;

export interface ApplyProjectionDeltaHookInput {
  readonly deltas: ReadonlyArray<ConnectionProjectionDelta>;
  readonly maybeSchemaVersion: Option.Option<number>;
}

export type ApplyProjectionDeltaHook = (input: ApplyProjectionDeltaHookInput) => Promise<void> | void;

export interface ConnectorGatewayRpcClientConfig {
  /** Base URL of the Connector Gateway Worker (e.g. `https://gateway.jive.sh` or a self-hosted Worker URL). */
  readonly baseUrl: string;
  /** Lowercase UUID identifying this organization (bound into `X-Jive-Org-Id` and the signed RPC envelope). */
  readonly organizationUuid: string;
  /** Signing key (`hmac-sha256` or `ed25519`) for `org->gateway` mutual auth. */
  readonly signingKey: GatewaySigningKey;
  /** Optional Cloudflare Access service token (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) for Jive-managed edge. */
  readonly maybeCfAccessToken: Option.Option<CloudflareAccessServiceToken>;
  /** Optional override for the invoke endpoint path (defaults to `/rpc/v1/invoke`). */
  readonly maybeInvokePath: Option.Option<string>;
  /** Optional override for the projection sync endpoint path (defaults to `/rpc/v1/sync-projection`). */
  readonly maybeSyncProjectionPath: Option.Option<string>;
  /** Optional synchronous hook invoked whenever an RPC response or sync call carries projection deltas. */
  readonly maybeOnProjectionDelta: Option.Option<ApplyProjectionDeltaHook>;
  /** Optional per-request timeout in milliseconds (defaults to `30_000`). */
  readonly timeoutMs: number;
  /** Allow `http://127.0.0.1` or `http://localhost` base URLs for local testing only (defaults to `false`). */
  readonly allowInsecureLocalhost: boolean;
  /** Optional custom fetch implementation (defaults to global `fetch`). */
  readonly fetchImpl: GatewayFetchImpl;
  /** Optional clock provider in epoch milliseconds (defaults to `Date.now`). */
  readonly nowMs: () => number;
  /** Optional request ID generator (defaults to `crypto.randomUUID`). */
  readonly nextRequestId: () => string;
  /** Optional nonce generator (defaults to `generateGatewayNonce`). */
  readonly nextNonce: () => string;
}

export const CONNECTOR_GATEWAY_CLIENT_DEFAULTS: Pick<
  ConnectorGatewayRpcClientConfig,
  | "maybeCfAccessToken"
  | "maybeInvokePath"
  | "maybeSyncProjectionPath"
  | "maybeOnProjectionDelta"
  | "timeoutMs"
  | "allowInsecureLocalhost"
  | "fetchImpl"
  | "nowMs"
  | "nextRequestId"
  | "nextNonce"
> = {
  maybeCfAccessToken: Option.none(),
  maybeInvokePath: Option.none(),
  maybeSyncProjectionPath: Option.none(),
  maybeOnProjectionDelta: Option.none(),
  timeoutMs: GATEWAY_RPC_CLIENT_DEFAULT_TIMEOUT_MS,
  allowInsecureLocalhost: false,
  fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...init.headers } }),
  nowMs: () => Date.now(),
  nextRequestId: () => crypto.randomUUID(),
  nextNonce: () => generateGatewayNonce(),
};

export interface GatewayInvokeInput {
  readonly connector: string;
  readonly target: GatewayRpcTarget;
  readonly maybeConnection: Option.Option<string>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly maybeRequestId: Option.Option<string>;
  readonly maybeIdempotencyKey: Option.Option<string>;
  readonly maybeOnProjectionDelta: Option.Option<ApplyProjectionDeltaHook>;
}

export type GatewayInvokeDefaults = Pick<GatewayInvokeInput, "maybeConnection" | "args" | "maybeRequestId" | "maybeIdempotencyKey" | "maybeOnProjectionDelta">;

export const GATEWAY_INVOKE_DEFAULTS: GatewayInvokeDefaults = {
  maybeConnection: Option.none(),
  args: {},
  maybeRequestId: Option.none(),
  maybeIdempotencyKey: Option.none(),
  maybeOnProjectionDelta: Option.none(),
};

export interface GatewayInvokeOkResult {
  readonly status: "ok";
  readonly requestId: string;
  readonly result: unknown;
  readonly maybeProjectionVersion: Option.Option<number>;
  readonly maybeSchemaVersion: Option.Option<number>;
  readonly projectionDeltas: ReadonlyArray<ConnectionProjectionDelta>;
}

export interface GatewayInvokeRefusedResult {
  readonly status: "refused";
  readonly requestId: string;
  readonly reason: string;
}

export interface GatewayInvokeErrorResult {
  readonly status: "error";
  readonly requestId: string;
  readonly code: GatewayRpcErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export type GatewayInvokeResult = GatewayInvokeOkResult | GatewayInvokeRefusedResult | GatewayInvokeErrorResult;

export interface GatewaySyncProjectionInput {
  readonly maybeConnector: Option.Option<string>;
  readonly maybeSinceSequence: Option.Option<number>;
  readonly maybeLimit: Option.Option<number>;
  readonly maybeRequestId: Option.Option<string>;
  readonly maybeOnProjectionDelta: Option.Option<ApplyProjectionDeltaHook>;
}

export const GATEWAY_SYNC_PROJECTION_DEFAULTS: Pick<
  GatewaySyncProjectionInput,
  "maybeConnector" | "maybeSinceSequence" | "maybeLimit" | "maybeRequestId" | "maybeOnProjectionDelta"
> = {
  maybeConnector: Option.none(),
  maybeSinceSequence: Option.none(),
  maybeLimit: Option.none(),
  maybeRequestId: Option.none(),
  maybeOnProjectionDelta: Option.none(),
};

export interface GatewaySyncProjectionOkResult {
  readonly status: "ok";
  readonly response: GatewaySyncProjectionResponse;
}

export interface GatewaySyncProjectionErrorResult {
  readonly status: "error";
  readonly requestId: string;
  readonly code: GatewayRpcErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

export type GatewaySyncProjectionResult = GatewaySyncProjectionOkResult | GatewaySyncProjectionErrorResult;

const parseJsonUnknown = (text: string): unknown => JSON.parse(text);

const isLocalhostHost = (hostname: string): boolean => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";

const resolveGatewayEndpointUrl = (baseUrl: string, endpointPath: string, allowInsecureLocalhost: boolean): string => {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (error) {
    throw new Error("Invalid Connector Gateway base URL", { cause: error });
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Connector Gateway base URL must not contain embedded credentials");
  }
  const isHttps = parsed.protocol === "https:";
  const isAllowedHttp = allowInsecureLocalhost && parsed.protocol === "http:" && isLocalhostHost(parsed.hostname);
  if ((!isHttps && !isAllowedHttp) || parsed.hostname.length === 0) {
    throw new Error("Connector Gateway base URL must use https:");
  }
  const normalizedPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  const trimmedBasePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = trimmedBasePath.endsWith(normalizedPath) ? trimmedBasePath : `${trimmedBasePath}${normalizedPath}`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
};

interface MappedGatewayHttpError {
  readonly code: GatewayRpcErrorCode;
  readonly retryable: boolean;
}

const httpStatusToErrorCode = (status: number): MappedGatewayHttpError => {
  if (status === 401 || status === 403) {
    return { code: "unauthorized", retryable: false };
  }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return { code: "invalid_request", retryable: false };
  }
  if (status === 404) {
    return { code: "connector_not_found", retryable: false };
  }
  if (status === 429) {
    return { code: "rate_limited", retryable: true };
  }
  if (status === 408 || status === 504) {
    return { code: "timeout", retryable: true };
  }
  if (status >= 500) {
    return { code: "upstream_unavailable", retryable: true };
  }
  return { code: "internal_error", retryable: false };
};

const collectInlineDeltas = (response: GatewayRpcResponseOk): ReadonlyArray<ConnectionProjectionDelta> => {
  const combined: Array<ConnectionProjectionDelta> = [];
  if (Option.isSome(response.projectionDelta)) {
    combined.push(response.projectionDelta.value);
  }
  if (Option.isSome(response.projectionDeltas)) {
    for (const delta of response.projectionDeltas.value) {
      combined.push(delta);
    }
  }
  return combined;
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

interface SignedPostOk {
  readonly ok: true;
  readonly status: number;
  readonly rawBodyText: string;
}

interface SignedPostFailed {
  readonly ok: false;
  readonly code: GatewayRpcErrorCode;
  readonly message: string;
  readonly retryable: boolean;
}

type SignedPostOutcome = SignedPostOk | SignedPostFailed;

/**
 * Authenticated Org -> Connector Gateway RPC client.
 *
 * Uses pure Web Crypto (`crypto.subtle`) and standard Fetch with `redirect: "error"`, suitable for Convex actions,
 * Cloudflare Workers, and Bun runtimes.
 */
export class ConnectorGatewayRpcClient {
  private readonly invokeUrl: string;
  private readonly syncProjectionUrl: string;
  private readonly organizationUuid: string;
  private readonly signingKey: GatewaySigningKey;
  private readonly cfHeaders: Readonly<Record<string, string>>;
  private readonly maybeOnProjectionDelta: Option.Option<ApplyProjectionDeltaHook>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: GatewayFetchImpl;
  private readonly nowMs: () => number;
  private readonly nextRequestId: () => string;
  private readonly nextNonce: () => string;

  constructor(config: ConnectorGatewayRpcClientConfig) {
    if (!GATEWAY_UUID_PATTERN.test(config.organizationUuid)) {
      throw new Error(`Invalid organization UUID ${JSON.stringify(config.organizationUuid)}`);
    }
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1) {
      throw new Error(`timeoutMs must be a positive integer (got ${String(config.timeoutMs)})`);
    }
    const invokePath = Option.getOrElse(config.maybeInvokePath, () => GATEWAY_RPC_INVOKE_PATH);
    const syncPath = Option.getOrElse(config.maybeSyncProjectionPath, () => GATEWAY_RPC_SYNC_PROJECTION_PATH);
    this.invokeUrl = resolveGatewayEndpointUrl(config.baseUrl, invokePath, config.allowInsecureLocalhost);
    this.syncProjectionUrl = resolveGatewayEndpointUrl(config.baseUrl, syncPath, config.allowInsecureLocalhost);
    this.organizationUuid = config.organizationUuid;
    this.signingKey = config.signingKey;
    this.cfHeaders = cloudflareAccessHeaders(config.maybeCfAccessToken);
    this.maybeOnProjectionDelta = config.maybeOnProjectionDelta;
    this.timeoutMs = config.timeoutMs;
    this.fetchImpl = config.fetchImpl;
    this.nowMs = config.nowMs;
    this.nextRequestId = config.nextRequestId;
    this.nextNonce = config.nextNonce;
  }

  private async postSignedJson(endpointUrl: string, serializedBody: string): Promise<SignedPostOutcome> {
    const authHeaders = await signGatewayRequest({
      direction: "org->gateway",
      method: "POST",
      url: endpointUrl,
      orgUuid: this.organizationUuid,
      body: serializedBody,
      signingKey: this.signingKey,
      maybeTimestampMs: Option.some(this.nowMs()),
      maybeNonce: Option.some(this.nextNonce()),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...this.cfHeaders,
          ...authHeaders,
        },
        body: serializedBody,
        redirect: "error",
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        return {
          ok: false,
          code: "upstream_unavailable",
          message: "Connector Gateway returned an unexpected redirect",
          retryable: false,
        };
      }

      const rawBodyText = await response.text();
      return { ok: true, status: response.status, rawBodyText };
    } catch {
      if (controller.signal.aborted) {
        return {
          ok: false,
          code: "timeout",
          message: `Connector Gateway request timed out after ${this.timeoutMs}ms`,
          retryable: true,
        };
      }
      return {
        ok: false,
        code: "upstream_unavailable",
        message: "Connector Gateway transport request failed",
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Invokes an external connector operation through `POST /rpc/v1/invoke`.
   *
   * When the Gateway returns inline `projectionDelta` / `projectionDeltas`, validates tenant ownership and invokes the
   * configured synchronous projection delta hook before returning so local Convex projections stay consistent with zero
   * extra round-trip.
   */
  async invoke(input: GatewayInvokeInput): Promise<GatewayInvokeResult> {
    const requestId = Option.getOrElse(input.maybeRequestId, () => this.nextRequestId());
    const requestEnvelope: GatewayRpcRequest = {
      version: GATEWAY_PROTOCOL_VERSION,
      requestId,
      connector: input.connector,
      organization: this.organizationUuid,
      target: input.target,
      connection: input.maybeConnection,
      args: input.args,
      idempotencyKey: input.maybeIdempotencyKey,
    };

    let serializedBody: string;
    try {
      serializedBody = JSON.stringify(encodeGatewayRpcRequest(requestEnvelope));
    } catch {
      return {
        status: "error",
        requestId,
        code: "invalid_request",
        message: "Invalid Connector Gateway RPC request parameters",
        retryable: false,
      };
    }

    const transport = await this.postSignedJson(this.invokeUrl, serializedBody);
    if (!transport.ok) {
      return {
        status: "error",
        requestId,
        code: transport.code,
        message: transport.message,
        retryable: transport.retryable,
      };
    }

    if (transport.status < 200 || transport.status >= 300) {
      const mapped = httpStatusToErrorCode(transport.status);
      return {
        status: "error",
        requestId,
        code: mapped.code,
        message: `Connector Gateway rejected RPC with HTTP ${transport.status}`,
        retryable: mapped.retryable,
      };
    }

    let decoded: GatewayRpcResponse;
    try {
      decoded = decodeGatewayRpcResponse(parseJsonUnknown(transport.rawBodyText));
    } catch {
      return {
        status: "error",
        requestId,
        code: "upstream_unavailable",
        message: "Connector Gateway returned an invalid RPC response envelope",
        retryable: true,
      };
    }

    if (decoded.requestId !== requestId) {
      return {
        status: "error",
        requestId,
        code: "upstream_unavailable",
        message: "Connector Gateway response requestId did not match request",
        retryable: false,
      };
    }

    if (decoded.status === "refused") {
      return {
        status: "refused",
        requestId: decoded.requestId,
        reason: decoded.reason,
      };
    }

    if (decoded.status === "error") {
      return {
        status: "error",
        requestId: decoded.requestId,
        code: decoded.code,
        message: decoded.message,
        retryable: decoded.retryable,
      };
    }

    const inlineDeltas = collectInlineDeltas(decoded);
    if (!inlineDeltas.every((delta) => deltaBelongsToOrganization(delta, this.organizationUuid))) {
      return {
        status: "error",
        requestId: decoded.requestId,
        code: "upstream_unavailable",
        message: "Connector Gateway returned a cross-organization projection delta",
        retryable: false,
      };
    }

    const maybeHook = Option.orElse(input.maybeOnProjectionDelta, () => this.maybeOnProjectionDelta);
    if (inlineDeltas.length > 0 && Option.isSome(maybeHook)) {
      await maybeHook.value({
        deltas: inlineDeltas,
        maybeSchemaVersion: decoded.schemaVersion,
      });
    }

    return {
      status: "ok",
      requestId: decoded.requestId,
      result: decoded.result,
      maybeProjectionVersion: decoded.projectionVersion,
      maybeSchemaVersion: decoded.schemaVersion,
      projectionDeltas: inlineDeltas,
    };
  }

  /**
   * Pulls a full connection metadata snapshot or incremental deltas from `POST /rpc/v1/sync-projection` to bootstrap or
   * reconcile the organization's local Convex projection tables.
   */
  async syncProjection(input: GatewaySyncProjectionInput = GATEWAY_SYNC_PROJECTION_DEFAULTS): Promise<GatewaySyncProjectionResult> {
    const requestId = Option.getOrElse(input.maybeRequestId, () => this.nextRequestId());
    const requestEnvelope: GatewaySyncProjectionRequest = {
      version: GATEWAY_PROTOCOL_VERSION,
      requestId,
      organization: this.organizationUuid,
      connector: input.maybeConnector,
      sinceSequence: input.maybeSinceSequence,
      limit: input.maybeLimit,
    };

    let serializedBody: string;
    try {
      serializedBody = JSON.stringify(encodeGatewaySyncProjectionRequest(requestEnvelope));
    } catch {
      return {
        status: "error",
        requestId,
        code: "invalid_request",
        message: "Invalid Connector Gateway projection sync request parameters",
        retryable: false,
      };
    }

    const transport = await this.postSignedJson(this.syncProjectionUrl, serializedBody);
    if (!transport.ok) {
      return {
        status: "error",
        requestId,
        code: transport.code,
        message: transport.message,
        retryable: transport.retryable,
      };
    }

    if (transport.status < 200 || transport.status >= 300) {
      const mapped = httpStatusToErrorCode(transport.status);
      return {
        status: "error",
        requestId,
        code: mapped.code,
        message: `Connector Gateway rejected projection sync with HTTP ${transport.status}`,
        retryable: mapped.retryable,
      };
    }

    let decoded: GatewaySyncProjectionResponse;
    try {
      decoded = decodeGatewaySyncProjectionResponse(parseJsonUnknown(transport.rawBodyText));
    } catch {
      return {
        status: "error",
        requestId,
        code: "upstream_unavailable",
        message: "Connector Gateway returned an invalid projection sync response",
        retryable: true,
      };
    }

    if (decoded.requestId !== requestId || decoded.organization !== this.organizationUuid) {
      return {
        status: "error",
        requestId,
        code: "upstream_unavailable",
        message: "Connector Gateway projection sync response did not match organization or requestId",
        retryable: false,
      };
    }

    if (!decoded.deltas.every((delta) => deltaBelongsToOrganization(delta, this.organizationUuid))) {
      return {
        status: "error",
        requestId,
        code: "upstream_unavailable",
        message: "Connector Gateway projection sync returned a cross-organization delta",
        retryable: false,
      };
    }

    const maybeHook = Option.orElse(input.maybeOnProjectionDelta, () => this.maybeOnProjectionDelta);
    if (decoded.deltas.length > 0 && Option.isSome(maybeHook)) {
      await maybeHook.value({
        deltas: decoded.deltas,
        maybeSchemaVersion: Option.none(),
      });
    }

    return {
      status: "ok",
      response: decoded,
    };
  }
}
