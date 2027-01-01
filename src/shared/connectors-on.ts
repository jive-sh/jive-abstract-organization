import { makeFunctionReference, type FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Schema } from "effect";
import {
  TwoFactorActorSchema,
  TwoFactorRequiredSchema,
  canonicalTwoFactorJson,
  hashTwoFactorActionArgs,
  twoFactorActorValidator,
  twoFactorRequiredFields,
  twoFactorRequiredValidator,
  type DecodedTwoFactorRequired,
  type TwoFactorRequiredResponse,
} from "./two-factor-required";

export {
  TwoFactorActorSchema,
  TwoFactorRequiredSchema,
  canonicalTwoFactorJson,
  hashTwoFactorActionArgs,
  twoFactorActorValidator,
  twoFactorRequiredFields,
  twoFactorRequiredValidator,
  type DecodedTwoFactorRequired,
  type TwoFactorRequiredResponse,
};

/** Default Convex module name exporting `connectorFunctions` (matches `src/template/src/convex/connectors.ts`). */
export const DEFAULT_CONNECTORS_MODULE = "connectors";

/** Canonical public Convex action name for running a connector action (`connectors:on`). */
export const CONNECTORS_ON_ACTION = `${DEFAULT_CONNECTORS_MODULE}:on` as const;

export const onActionArgsFields = {
  provider: v.string(),
  resource: v.string(),
  action: v.string(),
  connector: v.optional(v.string()),
  workflow: v.optional(v.string()),
  args: v.optional(v.any()),
  twoFactorApprovalId: v.optional(v.string()),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:on` action arguments, shared between server and clients. */
export const onActionArgsValidator = v.object(onActionArgsFields);
export type OnActionArgs = Infer<typeof onActionArgsValidator>;

export const resolvedConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("explicit"), v.literal("binding"), v.literal("default")),
});
export type ResolvedConnection = Infer<typeof resolvedConnectionValidator>;

export const onResultValidator = v.union(
  v.object({
    status: v.literal("answered"),
    connection: resolvedConnectionValidator,
    result: v.any(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
    connection: v.optional(resolvedConnectionValidator),
  }),
  v.object({
    ...twoFactorRequiredFields,
    connection: resolvedConnectionValidator,
  }),
);
export type OnResult = Infer<typeof onResultValidator>;

export const ResolvedConnectionSourceSchema = Schema.Literals(["explicit", "binding", "default"]);

export const ResolvedConnectionSchema = Schema.Struct({
  ref: Schema.String,
  connector: Schema.String,
  id: Schema.String,
  mount: Schema.String,
  connectionId: Schema.String,
  source: ResolvedConnectionSourceSchema,
});

/** Effect Schema codec for `connectors:on` action arguments, representing optional wire keys as `Option`. */
export const OnActionArgsSchema = Schema.Struct({
  provider: Schema.String,
  resource: Schema.String,
  action: Schema.String,
  connector: Schema.OptionFromOptionalKey(Schema.String),
  workflow: Schema.OptionFromOptionalKey(Schema.String),
  args: Schema.OptionFromOptionalKey(Schema.Unknown),
  twoFactorApprovalId: Schema.OptionFromOptionalKey(Schema.String),
  sessionToken: Schema.String,
});
export type DecodedOnActionArgs = typeof OnActionArgsSchema.Type;

export const OnAnsweredResultSchema = Schema.Struct({
  status: Schema.Literal("answered"),
  connection: ResolvedConnectionSchema,
  result: Schema.Unknown,
});
export type DecodedOnAnsweredResult = typeof OnAnsweredResultSchema.Type;

export const OnRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
  connection: Schema.OptionFromOptionalKey(ResolvedConnectionSchema),
});
export type DecodedOnRefusedResult = typeof OnRefusedResultSchema.Type;

export const OnTwoFactorRequiredResultSchema = Schema.Struct({
  ...TwoFactorRequiredSchema.fields,
  connection: ResolvedConnectionSchema,
});
export type DecodedOnTwoFactorRequiredResult = typeof OnTwoFactorRequiredResultSchema.Type;

/** Effect Schema codec for `connectors:on` responses (`answered`, `refused`, and `two_factor_required`). */
export const OnResultSchema = Schema.Union([OnAnsweredResultSchema, OnRefusedResultSchema, OnTwoFactorRequiredResultSchema]);
export type DecodedOnResult = typeof OnResultSchema.Type;

/** Typed Convex public action reference for `connectors:on` (or `<module>:on`). */
export type ConnectorsOnReference = FunctionReference<"action", "public", OnActionArgs, OnResult>;

/** Returns a typed Convex function reference for `connectors:on` (or `<module>:on` for a custom module name). */
export const connectorsOnReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsOnReference =>
  makeFunctionReference<"action", OnActionArgs, OnResult>(`${module}:on`);

/** Default typed Convex function reference for `connectors:on`. */
export const connectorsOn: ConnectorsOnReference = connectorsOnReference();

/**
 * Minimal Convex action runner accepted by `invokeConnectorAction` and `createConnectorsOnClient`.
 * Compatible with `ConvexHttpClient`, `convex-test`, and `jive-daemon` proxies.
 */
export interface ConnectorsOnRunner {
  action(reference: ConnectorsOnReference, args: OnActionArgs): Promise<unknown>;
}

/** Typed call input for running a connector action through `connectors:on`. */
export interface ConnectorActionCall {
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
  readonly sessionToken: string;
  readonly maybeConnector: Option.Option<string>;
  readonly maybeWorkflow: Option.Option<string>;
  readonly maybeArgs: Option.Option<unknown>;
  readonly maybeTwoFactorApprovalId: Option.Option<string>;
}

/** Default optional fields for a `connectors:on` call. Spread before setting required fields and any overrides. */
export const CONNECTOR_ACTION_CALL_DEFAULTS: Pick<ConnectorActionCall, "maybeConnector" | "maybeWorkflow" | "maybeArgs" | "maybeTwoFactorApprovalId"> = {
  maybeConnector: Option.none(),
  maybeWorkflow: Option.none(),
  maybeArgs: Option.none(),
  maybeTwoFactorApprovalId: Option.none(),
};

export interface ConnectorsOnClientOptions {
  /** Convex module exporting `connectorFunctions` (defaults to `DEFAULT_CONNECTORS_MODULE`, `"connectors"`). */
  readonly module: string;
}

export const CONNECTORS_ON_CLIENT_DEFAULTS: ConnectorsOnClientOptions = {
  module: DEFAULT_CONNECTORS_MODULE,
};

export interface ConnectorsOnClient {
  readonly reference: ConnectorsOnReference;
  readonly on: (call: ConnectorActionCall) => Promise<DecodedOnResult>;
}

/**
 * Encodes a `ConnectorActionCall` (with Effect `Option` fields) into wire `OnActionArgs` matching
 * `onActionArgsValidator`, omitting absent optional fields.
 */
export const encodeOnActionArgs = (call: ConnectorActionCall): OnActionArgs =>
  Schema.encodeSync(OnActionArgsSchema)({
    provider: call.provider,
    resource: call.resource,
    action: call.action,
    connector: call.maybeConnector,
    workflow: call.maybeWorkflow,
    args: call.maybeArgs,
    twoFactorApprovalId: call.maybeTwoFactorApprovalId,
    sessionToken: call.sessionToken,
  });

/**
 * Invokes `connectors:on` (or `<module>:on`) through any minimal Convex action runner (`ConvexHttpClient`,
 * `convex-test`, or a `jive-daemon` proxy) and decodes the response with `OnResultSchema`.
 */
export const invokeConnectorAction = async (
  runner: ConnectorsOnRunner,
  call: ConnectorActionCall,
  options: ConnectorsOnClientOptions = CONNECTORS_ON_CLIENT_DEFAULTS,
): Promise<DecodedOnResult> => {
  const reference = connectorsOnReference(options.module);
  const raw = await runner.action(reference, encodeOnActionArgs(call));
  return Schema.decodeUnknownSync(OnResultSchema)(raw);
};

/**
 * Creates a reusable typed client for running connector actions (`connectors:on`) over any minimal Convex action
 * runner (`ConvexHttpClient`, `convex-test`, or a `jive-daemon` proxy).
 */
export const createConnectorsOnClient = (
  runner: ConnectorsOnRunner,
  options: ConnectorsOnClientOptions = CONNECTORS_ON_CLIENT_DEFAULTS,
): ConnectorsOnClient => {
  const reference = connectorsOnReference(options.module);
  return {
    reference,
    on: async (call) => {
      const raw = await runner.action(reference, encodeOnActionArgs(call));
      return Schema.decodeUnknownSync(OnResultSchema)(raw);
    },
  };
};
