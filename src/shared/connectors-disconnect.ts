import { makeFunctionReference, type FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Schema } from "effect";
import { DEFAULT_CONNECTORS_MODULE } from "./connectors-on";

export { DEFAULT_CONNECTORS_MODULE };

/** Canonical public Convex query name for previewing a connector or account disconnect (`connectors:previewDisconnect`). */
export const CONNECTORS_PREVIEW_DISCONNECT_QUERY = `${DEFAULT_CONNECTORS_MODULE}:previewDisconnect` as const;

/** Canonical public Convex action name for executing a confirmed connector or account disconnect (`connectors:executeDisconnect`). */
export const CONNECTORS_EXECUTE_DISCONNECT_ACTION = `${DEFAULT_CONNECTORS_MODULE}:executeDisconnect` as const;

export const disconnectTargetValidator = v.union(
  v.object({
    kind: v.literal("account"),
    connector: v.string(),
    id: v.string(),
  }),
  v.object({
    kind: v.literal("connection"),
    connection: v.string(),
  }),
  v.object({
    kind: v.literal("connector"),
    connector: v.string(),
  }),
);
export type DisconnectTarget = Infer<typeof disconnectTargetValidator>;

export const disconnectAccountValidator = v.object({
  connectionId: v.string(),
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  account: v.object({
    id: v.string(),
    name: v.string(),
  }),
  usedBy: v.array(v.string()),
});
export type DisconnectAccount = Infer<typeof disconnectAccountValidator>;

export const disconnectWorkflowDependencyReasonValidator = v.union(
  v.literal("workflow_resource_binding"),
  v.literal("cli_binding"),
  v.literal("required_by_workflow"),
);
export type DisconnectWorkflowDependencyReason = Infer<typeof disconnectWorkflowDependencyReasonValidator>;

export const disconnectWorkflowDependencyValidator = v.object({
  workflow: v.string(),
  reasons: v.array(disconnectWorkflowDependencyReasonValidator),
  connectionIds: v.array(v.string()),
});
export type DisconnectWorkflowDependency = Infer<typeof disconnectWorkflowDependencyValidator>;

export const disconnectRepositoryDependencyReasonValidator = v.union(
  v.literal("organization_repository"),
  v.literal("repository_account_pin"),
  v.literal("cli_binding"),
  v.literal("declared_resource"),
);
export type DisconnectRepositoryDependencyReason = Infer<typeof disconnectRepositoryDependencyReasonValidator>;

export const disconnectRepositoryDependencyValidator = v.object({
  repository: v.string(),
  label: v.string(),
  url: v.optional(v.string()),
  reasons: v.array(disconnectRepositoryDependencyReasonValidator),
  connectionIds: v.array(v.string()),
});
export type DisconnectRepositoryDependency = Infer<typeof disconnectRepositoryDependencyValidator>;

export const disconnectDeclaredResourceDependencyValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
});
export type DisconnectDeclaredResourceDependency = Infer<typeof disconnectDeclaredResourceDependencyValidator>;

export const disconnectDependenciesValidator = v.object({
  workflows: v.array(disconnectWorkflowDependencyValidator),
  repositories: v.array(disconnectRepositoryDependencyValidator),
  declaredResources: v.array(disconnectDeclaredResourceDependencyValidator),
});
export type DisconnectDependencies = Infer<typeof disconnectDependenciesValidator>;

export const disconnectUninstallResultValidator = v.union(
  v.object({
    status: v.literal("not_requested"),
  }),
  v.object({
    status: v.literal("uninstalling"),
    package: v.string(),
    commit: v.string(),
    repository: v.string(),
    alreadyPending: v.boolean(),
  }),
  v.object({
    status: v.literal("committed"),
    package: v.string(),
    commit: v.string(),
    repository: v.string(),
  }),
  v.object({
    status: v.literal("not_installed"),
    package: v.string(),
  }),
);
export type DisconnectUninstallResult = Infer<typeof disconnectUninstallResultValidator>;

export const disconnectPreviewArgsFields = {
  target: disconnectTargetValidator,
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:previewDisconnect` query arguments, shared between server and clients. */
export const disconnectPreviewArgsValidator = v.object(disconnectPreviewArgsFields);
export type DisconnectPreviewArgs = Infer<typeof disconnectPreviewArgsValidator>;

export const disconnectPreviewResultValidator = v.union(
  v.object({
    status: v.literal("preview"),
    organization: v.string(),
    target: disconnectTargetValidator,
    connector: v.string(),
    mount: v.string(),
    packageName: v.string(),
    willUninstall: v.boolean(),
    accounts: v.array(disconnectAccountValidator),
    confirmedConnectionIds: v.array(v.string()),
    dependencies: disconnectDependenciesValidator,
    blocked: v.boolean(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type DisconnectPreviewResult = Infer<typeof disconnectPreviewResultValidator>;

export const disconnectExecuteArgsFields = {
  target: disconnectTargetValidator,
  expectedMount: v.string(),
  expectedPackageName: v.string(),
  expectedConnectionIds: v.array(v.string()),
  forgetUnreadable: v.optional(v.boolean()),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:executeDisconnect` action arguments, shared between server and clients. */
export const disconnectExecuteArgsValidator = v.object(disconnectExecuteArgsFields);
export type DisconnectExecuteArgs = Infer<typeof disconnectExecuteArgsValidator>;

export const disconnectFailedStepValidator = v.union(v.literal("disconnect_account"), v.literal("uninstall"));
export type DisconnectFailedStep = Infer<typeof disconnectFailedStepValidator>;

export const disconnectExecuteResultValidator = v.union(
  v.object({
    status: v.literal("disconnected"),
    organization: v.string(),
    target: disconnectTargetValidator,
    connector: v.string(),
    mount: v.string(),
    disconnected: v.array(disconnectAccountValidator),
    connectionIds: v.array(v.string()),
    uninstall: disconnectUninstallResultValidator,
  }),
  v.object({
    status: v.literal("blocked_by_dependencies"),
    organization: v.string(),
    target: disconnectTargetValidator,
    connector: v.string(),
    mount: v.string(),
    dependencies: disconnectDependenciesValidator,
    reason: v.string(),
  }),
  v.object({
    status: v.literal("account_set_changed"),
    organization: v.string(),
    target: disconnectTargetValidator,
    connector: v.string(),
    mount: v.string(),
    expectedConnectionIds: v.array(v.string()),
    currentConnectionIds: v.array(v.string()),
    currentAccounts: v.array(disconnectAccountValidator),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("installation_changed"),
    organization: v.string(),
    target: disconnectTargetValidator,
    expectedMount: v.string(),
    expectedPackageName: v.string(),
    currentMount: v.string(),
    currentPackageName: v.string(),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("partial_failure"),
    organization: v.string(),
    target: disconnectTargetValidator,
    connector: v.string(),
    mount: v.string(),
    disconnected: v.array(disconnectAccountValidator),
    remainingConnectionIds: v.array(v.string()),
    failedStep: disconnectFailedStepValidator,
    failedConnectionId: v.optional(v.string()),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type DisconnectExecuteResult = Infer<typeof disconnectExecuteResultValidator>;

export const DisconnectAccountTargetSchema = Schema.Struct({
  kind: Schema.Literal("account"),
  connector: Schema.String,
  id: Schema.String,
});

export const DisconnectConnectionTargetSchema = Schema.Struct({
  kind: Schema.Literal("connection"),
  connection: Schema.String,
});

export const DisconnectConnectorTargetSchema = Schema.Struct({
  kind: Schema.Literal("connector"),
  connector: Schema.String,
});

export const DisconnectTargetSchema = Schema.Union([DisconnectAccountTargetSchema, DisconnectConnectionTargetSchema, DisconnectConnectorTargetSchema]);
export type DecodedDisconnectTarget = typeof DisconnectTargetSchema.Type;

export const DisconnectAccountSchema = Schema.Struct({
  connectionId: Schema.String,
  ref: Schema.String,
  connector: Schema.String,
  id: Schema.String,
  mount: Schema.String,
  account: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
  }),
  usedBy: Schema.Array(Schema.String),
});
export type DecodedDisconnectAccount = typeof DisconnectAccountSchema.Type;

export const DisconnectWorkflowDependencyReasonSchema = Schema.Literals(["workflow_resource_binding", "cli_binding", "required_by_workflow"]);

export const DisconnectWorkflowDependencySchema = Schema.Struct({
  workflow: Schema.String,
  reasons: Schema.Array(DisconnectWorkflowDependencyReasonSchema),
  connectionIds: Schema.Array(Schema.String),
});
export type DecodedDisconnectWorkflowDependency = typeof DisconnectWorkflowDependencySchema.Type;

export const DisconnectRepositoryDependencyReasonSchema = Schema.Literals([
  "organization_repository",
  "repository_account_pin",
  "cli_binding",
  "declared_resource",
]);

export const DisconnectRepositoryDependencySchema = Schema.Struct({
  repository: Schema.String,
  label: Schema.String,
  url: Schema.OptionFromOptionalKey(Schema.String),
  reasons: Schema.Array(DisconnectRepositoryDependencyReasonSchema),
  connectionIds: Schema.Array(Schema.String),
});
export type DecodedDisconnectRepositoryDependency = typeof DisconnectRepositoryDependencySchema.Type;

export const DisconnectDeclaredResourceDependencySchema = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
  id: Schema.String,
});
export type DecodedDisconnectDeclaredResourceDependency = typeof DisconnectDeclaredResourceDependencySchema.Type;

export const DisconnectDependenciesSchema = Schema.Struct({
  workflows: Schema.Array(DisconnectWorkflowDependencySchema),
  repositories: Schema.Array(DisconnectRepositoryDependencySchema),
  declaredResources: Schema.Array(DisconnectDeclaredResourceDependencySchema),
});
export type DecodedDisconnectDependencies = typeof DisconnectDependenciesSchema.Type;

export const DisconnectUninstallResultSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("not_requested"),
  }),
  Schema.Struct({
    status: Schema.Literal("uninstalling"),
    package: Schema.String,
    commit: Schema.String,
    repository: Schema.String,
    alreadyPending: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("committed"),
    package: Schema.String,
    commit: Schema.String,
    repository: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("not_installed"),
    package: Schema.String,
  }),
]);
export type DecodedDisconnectUninstallResult = typeof DisconnectUninstallResultSchema.Type;

/** Effect Schema codec for `connectors:previewDisconnect` query arguments. */
export const DisconnectPreviewArgsSchema = Schema.Struct({
  target: DisconnectTargetSchema,
  sessionToken: Schema.String,
});
export type DecodedDisconnectPreviewArgs = typeof DisconnectPreviewArgsSchema.Type;

export const DisconnectPreviewReadyResultSchema = Schema.Struct({
  status: Schema.Literal("preview"),
  organization: Schema.String,
  target: DisconnectTargetSchema,
  connector: Schema.String,
  mount: Schema.String,
  packageName: Schema.String,
  willUninstall: Schema.Boolean,
  accounts: Schema.Array(DisconnectAccountSchema),
  confirmedConnectionIds: Schema.Array(Schema.String),
  dependencies: DisconnectDependenciesSchema,
  blocked: Schema.Boolean,
});
export type DecodedDisconnectPreviewReadyResult = typeof DisconnectPreviewReadyResultSchema.Type;

export const DisconnectPreviewRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedDisconnectPreviewRefusedResult = typeof DisconnectPreviewRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:previewDisconnect` responses. */
export const DisconnectPreviewResultSchema = Schema.Union([DisconnectPreviewReadyResultSchema, DisconnectPreviewRefusedResultSchema]);
export type DecodedDisconnectPreviewResult = typeof DisconnectPreviewResultSchema.Type;

/** Effect Schema codec for `connectors:executeDisconnect` action arguments, representing optional wire keys as `Option`. */
export const DisconnectExecuteArgsSchema = Schema.Struct({
  target: DisconnectTargetSchema,
  expectedMount: Schema.String,
  expectedPackageName: Schema.String,
  expectedConnectionIds: Schema.mutable(Schema.Array(Schema.String)),
  forgetUnreadable: Schema.OptionFromOptionalKey(Schema.Boolean),
  sessionToken: Schema.String,
});
export type DecodedDisconnectExecuteArgs = typeof DisconnectExecuteArgsSchema.Type;

export const DisconnectFailedStepSchema = Schema.Literals(["disconnect_account", "uninstall"]);

export const DisconnectExecuteDisconnectedResultSchema = Schema.Struct({
  status: Schema.Literal("disconnected"),
  organization: Schema.String,
  target: DisconnectTargetSchema,
  connector: Schema.String,
  mount: Schema.String,
  disconnected: Schema.Array(DisconnectAccountSchema),
  connectionIds: Schema.Array(Schema.String),
  uninstall: DisconnectUninstallResultSchema,
});
export type DecodedDisconnectExecuteDisconnectedResult = typeof DisconnectExecuteDisconnectedResultSchema.Type;

export const DisconnectExecuteBlockedResultSchema = Schema.Struct({
  status: Schema.Literal("blocked_by_dependencies"),
  organization: Schema.String,
  target: DisconnectTargetSchema,
  connector: Schema.String,
  mount: Schema.String,
  dependencies: DisconnectDependenciesSchema,
  reason: Schema.String,
});
export type DecodedDisconnectExecuteBlockedResult = typeof DisconnectExecuteBlockedResultSchema.Type;

export const DisconnectExecuteAccountSetChangedResultSchema = Schema.Struct({
  status: Schema.Literal("account_set_changed"),
  organization: Schema.String,
  target: DisconnectTargetSchema,
  connector: Schema.String,
  mount: Schema.String,
  expectedConnectionIds: Schema.Array(Schema.String),
  currentConnectionIds: Schema.Array(Schema.String),
  currentAccounts: Schema.Array(DisconnectAccountSchema),
  reason: Schema.String,
});
export type DecodedDisconnectExecuteAccountSetChangedResult = typeof DisconnectExecuteAccountSetChangedResultSchema.Type;

export const DisconnectExecuteInstallationChangedResultSchema = Schema.Struct({
  status: Schema.Literal("installation_changed"),
  organization: Schema.String,
  target: DisconnectTargetSchema,
  expectedMount: Schema.String,
  expectedPackageName: Schema.String,
  currentMount: Schema.String,
  currentPackageName: Schema.String,
  reason: Schema.String,
});
export type DecodedDisconnectExecuteInstallationChangedResult = typeof DisconnectExecuteInstallationChangedResultSchema.Type;

export const DisconnectExecutePartialFailureResultSchema = Schema.Struct({
  status: Schema.Literal("partial_failure"),
  organization: Schema.String,
  target: DisconnectTargetSchema,
  connector: Schema.String,
  mount: Schema.String,
  disconnected: Schema.Array(DisconnectAccountSchema),
  remainingConnectionIds: Schema.Array(Schema.String),
  failedStep: DisconnectFailedStepSchema,
  failedConnectionId: Schema.OptionFromOptionalKey(Schema.String),
  reason: Schema.String,
});
export type DecodedDisconnectExecutePartialFailureResult = typeof DisconnectExecutePartialFailureResultSchema.Type;

export const DisconnectExecuteRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedDisconnectExecuteRefusedResult = typeof DisconnectExecuteRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:executeDisconnect` responses. */
export const DisconnectExecuteResultSchema = Schema.Union([
  DisconnectExecuteDisconnectedResultSchema,
  DisconnectExecuteBlockedResultSchema,
  DisconnectExecuteAccountSetChangedResultSchema,
  DisconnectExecuteInstallationChangedResultSchema,
  DisconnectExecutePartialFailureResultSchema,
  DisconnectExecuteRefusedResultSchema,
]);
export type DecodedDisconnectExecuteResult = typeof DisconnectExecuteResultSchema.Type;

/** Typed Convex public query reference for `connectors:previewDisconnect` (or `<module>:previewDisconnect`). */
export type ConnectorsPreviewDisconnectReference = FunctionReference<"query", "public", DisconnectPreviewArgs, DisconnectPreviewResult>;

/** Returns a typed Convex function reference for `connectors:previewDisconnect` (or `<module>:previewDisconnect`). */
export const connectorsPreviewDisconnectReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsPreviewDisconnectReference =>
  makeFunctionReference<"query", DisconnectPreviewArgs, DisconnectPreviewResult>(`${module}:previewDisconnect`);

/** Default typed Convex function reference for `connectors:previewDisconnect`. */
export const connectorsPreviewDisconnect: ConnectorsPreviewDisconnectReference = connectorsPreviewDisconnectReference();

/** Typed Convex public action reference for `connectors:executeDisconnect` (or `<module>:executeDisconnect`). */
export type ConnectorsExecuteDisconnectReference = FunctionReference<"action", "public", DisconnectExecuteArgs, DisconnectExecuteResult>;

/** Returns a typed Convex function reference for `connectors:executeDisconnect` (or `<module>:executeDisconnect`). */
export const connectorsExecuteDisconnectReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsExecuteDisconnectReference =>
  makeFunctionReference<"action", DisconnectExecuteArgs, DisconnectExecuteResult>(`${module}:executeDisconnect`);

/** Default typed Convex function reference for `connectors:executeDisconnect`. */
export const connectorsExecuteDisconnect: ConnectorsExecuteDisconnectReference = connectorsExecuteDisconnectReference();

/** Minimal Convex query runner accepted by `previewConnectorDisconnect` and `createConnectorsDisconnectClient`. */
export interface ConnectorsDisconnectQueryRunner {
  query(reference: ConnectorsPreviewDisconnectReference, args: DisconnectPreviewArgs): Promise<unknown>;
}

/** Minimal Convex action runner accepted by `executeConnectorDisconnect` and `createConnectorsDisconnectClient`. */
export interface ConnectorsDisconnectActionRunner {
  action(reference: ConnectorsExecuteDisconnectReference, args: DisconnectExecuteArgs): Promise<unknown>;
}

/** Minimal Convex runner compatible with `ConvexHttpClient`, `convex-test`, and `jive-daemon` proxies. */
export interface ConnectorsDisconnectRunner extends ConnectorsDisconnectQueryRunner, ConnectorsDisconnectActionRunner {}

/** Typed call input for previewing a disconnect through `connectors:previewDisconnect`. */
export interface ConnectorDisconnectPreviewCall {
  readonly target: DisconnectTarget;
  readonly sessionToken: string;
}

/** Typed call input for executing a confirmed disconnect through `connectors:executeDisconnect`. */
export interface ConnectorDisconnectExecuteCall {
  readonly target: DisconnectTarget;
  readonly expectedMount: string;
  readonly expectedPackageName: string;
  readonly expectedConnectionIds: ReadonlyArray<string>;
  readonly maybeForgetUnreadable: Option.Option<boolean>;
  readonly sessionToken: string;
}

/** Default optional fields for a `connectors:executeDisconnect` call. Spread before setting required fields and any overrides. */
export const DISCONNECT_EXECUTE_CALL_DEFAULTS: Pick<ConnectorDisconnectExecuteCall, "maybeForgetUnreadable"> = {
  maybeForgetUnreadable: Option.none(),
};

export interface ConnectorsDisconnectClientOptions {
  /** Convex module exporting `connectorFunctions` (defaults to `DEFAULT_CONNECTORS_MODULE`, `"connectors"`). */
  readonly module: string;
}

export const CONNECTORS_DISCONNECT_CLIENT_DEFAULTS: ConnectorsDisconnectClientOptions = {
  module: DEFAULT_CONNECTORS_MODULE,
};

export interface ConnectorsDisconnectClient {
  readonly previewReference: ConnectorsPreviewDisconnectReference;
  readonly executeReference: ConnectorsExecuteDisconnectReference;
  readonly preview: (call: ConnectorDisconnectPreviewCall) => Promise<DecodedDisconnectPreviewResult>;
  readonly execute: (call: ConnectorDisconnectExecuteCall) => Promise<DecodedDisconnectExecuteResult>;
}

/** Encodes a `ConnectorDisconnectPreviewCall` into wire `DisconnectPreviewArgs` matching `disconnectPreviewArgsValidator`. */
export const encodeDisconnectPreviewArgs = (call: ConnectorDisconnectPreviewCall): DisconnectPreviewArgs =>
  Schema.encodeSync(DisconnectPreviewArgsSchema)({
    target: call.target,
    sessionToken: call.sessionToken,
  });

/**
 * Encodes a `ConnectorDisconnectExecuteCall` (with Effect `Option` fields) into wire `DisconnectExecuteArgs`
 * matching `disconnectExecuteArgsValidator`, omitting absent optional fields.
 */
export const encodeDisconnectExecuteArgs = (call: ConnectorDisconnectExecuteCall): DisconnectExecuteArgs =>
  Schema.encodeSync(DisconnectExecuteArgsSchema)({
    target: call.target,
    expectedMount: call.expectedMount,
    expectedPackageName: call.expectedPackageName,
    expectedConnectionIds: [...call.expectedConnectionIds],
    forgetUnreadable: call.maybeForgetUnreadable,
    sessionToken: call.sessionToken,
  });

/** Invokes `connectors:previewDisconnect` (or `<module>:previewDisconnect`) and decodes the response with `DisconnectPreviewResultSchema`. */
export const previewConnectorDisconnect = async (
  runner: ConnectorsDisconnectQueryRunner,
  call: ConnectorDisconnectPreviewCall,
  options: ConnectorsDisconnectClientOptions = CONNECTORS_DISCONNECT_CLIENT_DEFAULTS,
): Promise<DecodedDisconnectPreviewResult> => {
  const reference = connectorsPreviewDisconnectReference(options.module);
  const raw = await runner.query(reference, encodeDisconnectPreviewArgs(call));
  return Schema.decodeUnknownSync(DisconnectPreviewResultSchema)(raw);
};

/** Invokes `connectors:executeDisconnect` (or `<module>:executeDisconnect`) and decodes the response with `DisconnectExecuteResultSchema`. */
export const executeConnectorDisconnect = async (
  runner: ConnectorsDisconnectActionRunner,
  call: ConnectorDisconnectExecuteCall,
  options: ConnectorsDisconnectClientOptions = CONNECTORS_DISCONNECT_CLIENT_DEFAULTS,
): Promise<DecodedDisconnectExecuteResult> => {
  const reference = connectorsExecuteDisconnectReference(options.module);
  const raw = await runner.action(reference, encodeDisconnectExecuteArgs(call));
  return Schema.decodeUnknownSync(DisconnectExecuteResultSchema)(raw);
};

/** Creates a reusable typed client for previewing and executing connector disconnects over any minimal Convex runner. */
export const createConnectorsDisconnectClient = (
  runner: ConnectorsDisconnectRunner,
  options: ConnectorsDisconnectClientOptions = CONNECTORS_DISCONNECT_CLIENT_DEFAULTS,
): ConnectorsDisconnectClient => {
  const previewReference = connectorsPreviewDisconnectReference(options.module);
  const executeReference = connectorsExecuteDisconnectReference(options.module);
  return {
    previewReference,
    executeReference,
    preview: async (call) => {
      const raw = await runner.query(previewReference, encodeDisconnectPreviewArgs(call));
      return Schema.decodeUnknownSync(DisconnectPreviewResultSchema)(raw);
    },
    execute: async (call) => {
      const raw = await runner.action(executeReference, encodeDisconnectExecuteArgs(call));
      return Schema.decodeUnknownSync(DisconnectExecuteResultSchema)(raw);
    },
  };
};
