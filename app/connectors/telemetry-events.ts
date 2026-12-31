import { Option } from "effect";
import { isValidActionName, isValidProviderName, isValidResourceName } from "./cli-tables";
import { connectorLabelOf, sanitizeReason, VALID_STREAM_NAME } from "./telemetry-sanitize";
import {
  CONNECTOR_INVOCATION_COUNT_METRIC,
  CONNECTOR_INVOCATION_DURATION_METRIC,
  CONNECTOR_RECONCILE_COUNT_METRIC,
  CONNECTOR_SETUP_STEP_COUNT_METRIC,
  CONNECTOR_SETUP_STEP_DURATION_METRIC,
  CONNECTOR_SIGNIN_COUNT_METRIC,
  CONNECTOR_SIGNIN_DURATION_METRIC,
  type ConnectorTelemetryEvent,
  type LogIngestEntry,
  type LogSeverity,
  type TelemetryMetricSample,
  type TelemetryMetricSeries,
} from "./telemetry-types";

export * from "./telemetry-sanitize";
export * from "./telemetry-types";

const severityOf = (outcome: ConnectorTelemetryEvent["outcome"]): LogSeverity => {
  switch (outcome) {
    case "error":
      return "error";
    case "answered":
    case "completed":
    case "waiting":
    case "applied":
    case "alreadyEnabled":
      return "info";
    default:
      return "warn";
  }
};

const safeToken = (value: string, valid: (candidate: string) => boolean): string => {
  if (valid(value)) return value;
  return "invalid";
};

export const metricsForEvent = (organization: string, event: ConnectorTelemetryEvent, timestamp: number): ReadonlyArray<TelemetryMetricSeries> => {
  const connector = connectorLabelOf(event.connectorSystem);
  switch (event.kind) {
    case "invocation": {
      const attributes: Readonly<Record<string, string>> = {
        organization,
        surface: event.surface,
        connector,
        provider: safeToken(event.provider, isValidProviderName),
        resource: safeToken(event.resource, isValidResourceName),
        action: safeToken(event.action, isValidActionName),
        caller_kind: event.callerKind,
        source: event.source,
        outcome: event.outcome,
      };
      const durationSample: TelemetryMetricSample = { timestamp, value: Math.max(0, event.durationMs), kind: "histogram", attributes };
      return [
        { name: CONNECTOR_INVOCATION_COUNT_METRIC, unit: "1", samples: [{ timestamp, value: 1, kind: "counter", attributes }] },
        { name: CONNECTOR_INVOCATION_DURATION_METRIC, unit: "ms", samples: [durationSample] },
      ];
    }
    case "signin": {
      const attributes = { organization, operation: event.operation, connector, method: event.method, outcome: event.outcome };
      const durationSample: TelemetryMetricSample = { timestamp, value: Math.max(0, event.durationMs), kind: "histogram", attributes };
      return [
        { name: CONNECTOR_SIGNIN_COUNT_METRIC, unit: "1", samples: [{ timestamp, value: 1, kind: "counter", attributes }] },
        { name: CONNECTOR_SIGNIN_DURATION_METRIC, unit: "ms", samples: [durationSample] },
      ];
    }
    case "setup_step": {
      const stepKind = event.stepKind;
      const attributes = { organization, operation: event.operation, connector, step_kind: stepKind, outcome: event.outcome };
      const durationSample: TelemetryMetricSample = { timestamp, value: Math.max(0, event.durationMs), kind: "histogram", attributes };
      return [
        { name: CONNECTOR_SETUP_STEP_COUNT_METRIC, unit: "1", samples: [{ timestamp, value: 1, kind: "counter", attributes }] },
        { name: CONNECTOR_SETUP_STEP_DURATION_METRIC, unit: "ms", samples: [durationSample] },
      ];
    }
    case "reconcile": {
      const attributes: Readonly<Record<string, string>> = {
        organization,
        connector,
        provider: safeToken(event.provider, isValidProviderName),
        resource_type: safeToken(event.resourceType, isValidResourceName),
        outcome: event.outcome,
      };
      const countSample: TelemetryMetricSample = { timestamp, value: Math.max(0, event.count), kind: "counter", attributes };
      return [{ name: CONNECTOR_RECONCILE_COUNT_METRIC, unit: "1", samples: [countSample] }];
    }
  }
};

export const logEntryForEvent = (organization: string, event: ConnectorTelemetryEvent, timestamp: number): LogIngestEntry => {
  const connector = connectorLabelOf(event.connectorSystem);
  const severity = severityOf(event.outcome);
  const maybeMappedReason = Option.map(event.maybeReason, sanitizeReason);
  const maybeSanitizedReason = Option.filter(maybeMappedReason, (text) => text.length > 0);
  const reasonSuffix = Option.match(maybeSanitizedReason, { onNone: () => "", onSome: (text) => `: ${text}` });
  const extra: Record<string, string> = { organization, kind: event.kind, connector, outcome: event.outcome };
  if (VALID_STREAM_NAME.test(event.connectorMount)) extra["connector_mount"] = event.connectorMount;
  if (Option.isSome(maybeSanitizedReason)) extra["reason"] = maybeSanitizedReason.value;

  switch (event.kind) {
    case "invocation": {
      const durationMs = Math.max(0, Math.round(event.durationMs));
      const provider = safeToken(event.provider, isValidProviderName);
      const resource = safeToken(event.resource, isValidResourceName);
      const action = safeToken(event.action, isValidActionName);
      extra["surface"] = event.surface;
      extra["provider"] = provider;
      extra["resource"] = resource;
      extra["action"] = action;
      extra["caller_kind"] = event.callerKind;
      extra["source"] = event.source;
      extra["duration_ms"] = String(durationMs);
      return {
        timestamp,
        severity,
        body: `connector ${event.surface} ${provider}.${resource}.${action} on ${connector} (${event.outcome}) in ${durationMs}ms${reasonSuffix}`,
        attributes: extra,
      };
    }
    case "signin": {
      const durationMs = Math.max(0, Math.round(event.durationMs));
      extra["operation"] = event.operation;
      extra["method"] = event.method;
      extra["duration_ms"] = String(durationMs);
      return {
        timestamp,
        severity,
        body: `connector ${event.operation} on ${connector} via ${event.method} (${event.outcome}) in ${durationMs}ms${reasonSuffix}`,
        attributes: extra,
      };
    }
    case "setup_step": {
      const durationMs = Math.max(0, Math.round(event.durationMs));
      extra["operation"] = event.operation;
      extra["step_kind"] = event.stepKind;
      extra["duration_ms"] = String(durationMs);
      return {
        timestamp,
        severity,
        body: `connector ${event.operation} (${event.stepKind}) on ${connector} (${event.outcome}) in ${durationMs}ms${reasonSuffix}`,
        attributes: extra,
      };
    }
    case "reconcile": {
      const provider = safeToken(event.provider, isValidProviderName);
      const resourceType = safeToken(event.resourceType, isValidResourceName);
      const count = Math.max(0, Math.round(event.count));
      extra["provider"] = provider;
      extra["resource_type"] = resourceType;
      extra["count"] = String(count);
      return {
        timestamp,
        severity,
        body: `connector reconcile ${provider}.${resourceType} on ${connector} (${event.outcome}, count=${count})${reasonSuffix}`,
        attributes: extra,
      };
    }
  }
};
