import type { Option } from "effect";

export const CONNECTOR_TELEMETRY_NAMESPACE = "connectors";
export const CONNECTOR_TELEMETRY_HOLDER_PREFIX = "organization:connector-telemetry";

export const CONNECTOR_INVOCATION_COUNT_METRIC = "jive.connector.invocation.count";
export const CONNECTOR_INVOCATION_DURATION_METRIC = "jive.connector.invocation.duration_ms";
export const CONNECTOR_SIGNIN_COUNT_METRIC = "jive.connector.signin.count";
export const CONNECTOR_SIGNIN_DURATION_METRIC = "jive.connector.signin.duration_ms";
export const CONNECTOR_SETUP_STEP_COUNT_METRIC = "jive.connector.setup_step.count";
export const CONNECTOR_SETUP_STEP_DURATION_METRIC = "jive.connector.setup_step.duration_ms";
export const CONNECTOR_RECONCILE_COUNT_METRIC = "jive.connector.reconcile.count";

export type ConnectorInvocationOutcome = "answered" | "refused" | "two_factor_required" | "error";
export type ConnectorSignInOutcome = "completed" | "waiting" | "refused" | "expired" | "denied" | "error";
export type ConnectorSetupStepOutcome = "completed" | "waiting" | "missing" | "refused" | "skipped" | "error";
export type ConnectorReconcileOutcome = "applied" | "alreadyEnabled" | "skipped" | "error";

export interface ConnectorInvocationTelemetryEvent {
  readonly kind: "invocation";
  readonly surface: "on";
  readonly connectorSystem: string;
  readonly connectorMount: string;
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
  readonly callerKind: "person" | "job" | "ci-job" | "worker" | "unknown";
  readonly callerHolder: string;
  readonly source: "explicit" | "binding" | "default" | "none";
  readonly outcome: ConnectorInvocationOutcome;
  readonly durationMs: number;
  readonly maybeWorkflow: Option.Option<string>;
  readonly maybeReason: Option.Option<string>;
}

export interface ConnectorSignInTelemetryEvent {
  readonly kind: "signin";
  readonly operation: "startSignIn" | "pollSignIn";
  readonly connectorSystem: string;
  readonly connectorMount: string;
  readonly method: string;
  readonly outcome: ConnectorSignInOutcome;
  readonly durationMs: number;
  readonly maybeCallerHolder: Option.Option<string>;
  readonly maybeReason: Option.Option<string>;
}

export interface ConnectorSetupStepTelemetryEvent {
  readonly kind: "setup_step";
  readonly operation: "completeSetupStep" | "startSetupStep" | "pollSetupStep" | "signPasskey" | "configurePasskeySigners";
  readonly connectorSystem: string;
  readonly connectorMount: string;
  readonly stepKind: string;
  readonly outcome: ConnectorSetupStepOutcome;
  readonly durationMs: number;
  readonly maybeCallerHolder: Option.Option<string>;
  readonly maybeReason: Option.Option<string>;
}

export interface ConnectorReconcileTelemetryEvent {
  readonly kind: "reconcile";
  readonly connectorSystem: string;
  readonly connectorMount: string;
  readonly provider: string;
  readonly resourceType: string;
  readonly outcome: ConnectorReconcileOutcome;
  readonly count: number;
  readonly maybeReason: Option.Option<string>;
}

export type ConnectorTelemetryEvent =
  ConnectorInvocationTelemetryEvent | ConnectorSignInTelemetryEvent | ConnectorSetupStepTelemetryEvent | ConnectorReconcileTelemetryEvent;

export interface TelemetryMetricSample {
  readonly timestamp: number;
  readonly value: number;
  readonly kind: "counter" | "histogram";
  readonly attributes: Readonly<Record<string, string>>;
}

export interface TelemetryMetricSeries {
  readonly name: string;
  readonly unit: string;
  readonly samples: ReadonlyArray<TelemetryMetricSample>;
}

export type LogSeverity = "info" | "warn" | "error";

export interface LogIngestEntry {
  readonly timestamp: number;
  readonly severity: LogSeverity;
  readonly body: string;
  readonly attributes: Readonly<Record<string, string>>;
}
