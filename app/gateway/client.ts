/**
 * Authenticated Org -> Connector Gateway RPC client (`POST /rpc/v1/invoke` and `POST /rpc/v1/sync-projection`).
 * Re-exported from `src/shared/gateway-client` so both Convex actions and external clients share one implementation.
 */
export {
  CONNECTOR_GATEWAY_CLIENT_DEFAULTS,
  ConnectorGatewayRpcClient,
  GATEWAY_INVOKE_DEFAULTS,
  GATEWAY_RPC_CLIENT_DEFAULT_TIMEOUT_MS,
  GATEWAY_SYNC_PROJECTION_DEFAULTS,
  type ApplyProjectionDeltaHook,
  type ApplyProjectionDeltaHookInput,
  type ConnectorGatewayRpcClientConfig,
  type GatewayFetchImpl,
  type GatewayFetchRequestInit,
  type GatewayInvokeDefaults,
  type GatewayInvokeErrorResult,
  type GatewayInvokeInput,
  type GatewayInvokeOkResult,
  type GatewayInvokeRefusedResult,
  type GatewayInvokeResult,
  type GatewaySyncProjectionErrorResult,
  type GatewaySyncProjectionInput,
  type GatewaySyncProjectionOkResult,
  type GatewaySyncProjectionResult,
} from "../../src/shared/gateway-client";
