import { makeFunctionReference, type DefaultFunctionArgs, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Array, Option, Predicate, Record, Schema } from "effect";
import type { ResourceTwoFactorRule, TwoFactorActor, TwoFactorPolicy } from "../../src/shared/organization-declaration";
import { findComponentFunction } from "../connectors/component-function";
import { ORGANIZATION_PROVIDERS } from "../workflows/resource-call";
import { matchingTwoFactorRules, matchingTwoFactorRulesByModule, type TwoFactorSettings } from "./policy";
import { hashTwoFactorActionArgs, humanizeActionLabel, humanizeResourceTypeLabel, humanizeTargetLabel, summarizeResourceAction } from "./summary";
import type { TwoFactorRequiredResponse } from "./tables";
import { generateWebAuthnChallengeNonce } from "./webauthn";

const SchemaOperations = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    requires: Schema.String,
  }),
);

const ConnectorSchemaSummary = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    resourceTypes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        module: Schema.String,
        label: Schema.OptionFromOptionalKey(Schema.String),
        requires: Schema.Struct({
          create: Schema.String,
          get: Schema.String,
          list: Schema.String,
          update: Schema.String,
          remove: Schema.String,
        }),
        operations: SchemaOperations,
      }),
    ),
  }),
);

const ProviderOperationRecordSchema = Schema.Record(Schema.String, Schema.Struct({ requires: Schema.String }));
const ProviderOperationArraySchema = Schema.Array(Schema.Struct({ name: Schema.String, requires: Schema.String }));
const ProviderResourceTypeInfoSchema = Schema.Struct({
  module: Schema.String,
  requires: Schema.Struct({
    create: Schema.String,
    get: Schema.String,
    list: Schema.String,
    update: Schema.String,
    remove: Schema.String,
  }),
  operations: Schema.optionalKey(Schema.Union([ProviderOperationRecordSchema, ProviderOperationArraySchema])),
});

const RecordOrConsumeAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("approved"),
    challengeId: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("pending"),
    challengeId: Schema.String,
    challengeNonce: Schema.String,
    webAuthnChallenge: Schema.OptionFromOptionalKey(Schema.String),
    expiresAt: Schema.Number,
  }),
  Schema.Struct({
    status: Schema.Literal("denied"),
    challengeId: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("invalid_approval"),
    reason: Schema.String,
  }),
]);

export interface ActionResourceDescriptor {
  readonly provider: string;
  readonly resourceType: string;
  readonly permission: string;
  readonly maybeResourceTypeLabel: Option.Option<string>;
}

/** Extracts the permission required for `actionName` from a serialized connector resource type schema. */
export const permissionForSchemaAction = (
  resourceType: {
    readonly requires: { readonly create: string; readonly get: string; readonly list: string; readonly update: string; readonly remove: string };
    readonly operations: ReadonlyArray<{ readonly name: string; readonly requires: string }>;
  },
  actionName: string,
): Option.Option<string> => {
  if (actionName === "create") return Option.filter(Option.some(resourceType.requires.create), (p) => p !== "");
  if (actionName === "get") return Option.filter(Option.some(resourceType.requires.get), (p) => p !== "");
  if (actionName === "list") return Option.filter(Option.some(resourceType.requires.list), (p) => p !== "");
  if (actionName === "update") return Option.filter(Option.some(resourceType.requires.update), (p) => p !== "");
  if (actionName === "remove") return Option.filter(Option.some(resourceType.requires.remove), (p) => p !== "");
  return Option.flatMap(
    Array.findFirst(resourceType.operations, (op) => op.name === actionName),
    (op) => Option.filter(Option.some(op.requires), (p) => p !== ""),
  );
};

const permissionFromProviderType = (typeDef: unknown, actionName: string): Option.Option<string> => {
  const maybeInfo = Schema.decodeUnknownOption(ProviderResourceTypeInfoSchema)(typeDef);
  if (Option.isNone(maybeInfo)) return Option.none();
  const info = maybeInfo.value;
  if (actionName === "create") return Option.filter(Option.some(info.requires.create), (p) => p !== "");
  if (actionName === "get") return Option.filter(Option.some(info.requires.get), (p) => p !== "");
  if (actionName === "list") return Option.filter(Option.some(info.requires.list), (p) => p !== "");
  if (actionName === "update") return Option.filter(Option.some(info.requires.update), (p) => p !== "");
  if (actionName === "remove") return Option.filter(Option.some(info.requires.remove), (p) => p !== "");
  const maybeOps = Option.fromUndefinedOr(info.operations);
  if (Option.isNone(maybeOps)) return Option.none();
  const ops = maybeOps.value;
  const maybeOpsArray = Schema.decodeUnknownOption(ProviderOperationArraySchema)(ops);
  if (Option.isSome(maybeOpsArray)) {
    return Option.flatMap(
      Array.findFirst(maybeOpsArray.value, (op) => op.name === actionName),
      (op) => Option.filter(Option.some(op.requires), (p) => p !== ""),
    );
  }
  const maybeOpsRecord = Schema.decodeUnknownOption(ProviderOperationRecordSchema)(ops);
  return Option.flatMap(
    Option.flatMap(maybeOpsRecord, (record) => Record.get(record, actionName)),
    (op) => Option.filter(Option.some(op.requires), (p) => p !== ""),
  );
};

const PROVIDERS: ReadonlyArray<{ readonly kind: string; readonly resourceTypes: Readonly<Record<string, { readonly module: string }>> }> =
  ORGANIZATION_PROVIDERS;

const resolveFromBuiltinProviders = (input: {
  readonly maybeProvider: Option.Option<string>;
  readonly maybeResourceType: Option.Option<string>;
  readonly module: string;
  readonly actionName: string;
}): Option.Option<ActionResourceDescriptor> => {
  for (const provider of PROVIDERS) {
    if (Option.isSome(input.maybeProvider) && provider.kind !== input.maybeProvider.value) continue;
    for (const [typeName, typeDef] of Object.entries(provider.resourceTypes)) {
      if (Option.isSome(input.maybeResourceType) && typeName !== input.maybeResourceType.value) continue;
      if (typeDef.module !== input.module) continue;
      const maybePerm = permissionFromProviderType(typeDef, input.actionName);
      if (Option.isSome(maybePerm)) {
        return Option.some({ provider: provider.kind, resourceType: typeName, permission: maybePerm.value, maybeResourceTypeLabel: Option.none() });
      }
    }
  }
  return Option.none();
};

const resolveFromConnectorSchema = async (
  ctx: GenericActionCtx<GenericDataModel>,
  components: Readonly<Record<string, object>>,
  input: {
    readonly connectorMount: string;
    readonly maybeProvider: Option.Option<string>;
    readonly maybeResourceType: Option.Option<string>;
    readonly module: string;
    readonly actionName: string;
  },
): Promise<Option.Option<ActionResourceDescriptor>> => {
  const maybeSchemaQuery = findComponentFunction<"query">(components, {
    mount: input.connectorMount,
    module: "connection",
    name: "schema",
  });
  if (Option.isNone(maybeSchemaQuery)) return Option.none();
  try {
    const raw = await ctx.runQuery(maybeSchemaQuery.value, {});
    const maybeSchemas = Schema.decodeUnknownOption(ConnectorSchemaSummary)(raw);
    if (Option.isNone(maybeSchemas)) return Option.none();
    for (const providerSchema of maybeSchemas.value) {
      if (Option.isSome(input.maybeProvider) && providerSchema.provider !== input.maybeProvider.value) continue;
      for (const rt of providerSchema.resourceTypes) {
        if (Option.isSome(input.maybeResourceType) && rt.name !== input.maybeResourceType.value) continue;
        if (rt.module !== input.module) continue;
        const maybePerm = permissionForSchemaAction(rt, input.actionName);
        if (Option.isSome(maybePerm)) {
          return Option.some({
            provider: providerSchema.provider,
            resourceType: rt.name,
            permission: maybePerm.value,
            maybeResourceTypeLabel: Option.filter(rt.label, (value) => value.trim().length > 0),
          });
        }
      }
    }
    return Option.none();
  } catch {
    return Option.none();
  }
};

/** Extracts the target resource instance ID from connector action arguments, defaulting to `"*"` when absent. */
export const extractInstanceFromArgs = (args: Readonly<Record<string, unknown>>): string => {
  const maybeId = Option.filter(Record.get(args, "id"), (value): value is string => Predicate.isString(value) && value.trim() !== "");
  return Option.getOrElse(maybeId, () => "*");
};

export type TwoFactorEnforcementOutcome =
  | { readonly status: "allowed" }
  | { readonly status: "two_factor_required"; readonly response: TwoFactorRequiredResponse }
  | { readonly status: "refused"; readonly reason: string };

const firstRuleDescription = (rules: ReadonlyArray<ResourceTwoFactorRule>): Option.Option<string> =>
  Option.flatMap(
    Array.findFirst(rules, (rule) => Option.isSome(rule.maybeDescription)),
    (rule) => rule.maybeDescription,
  );

const firstRuleResourceName = (rules: ReadonlyArray<ResourceTwoFactorRule>): Option.Option<string> =>
  Option.flatMap(
    Array.findFirst(rules, (rule) => rule.instance !== "*" && Option.isSome(rule.maybeResourceName)),
    (rule) => rule.maybeResourceName,
  );

const runTwoFactorMutation = async (
  ctx: GenericActionCtx<GenericDataModel>,
  ref: ReturnType<typeof makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>>,
  args: DefaultFunctionArgs,
): Promise<Option.Option<unknown>> => {
  try {
    return Option.some(await ctx.runMutation(ref, args));
  } catch {
    return Option.none();
  }
};

const checkAndRecordChallenge = async (
  ctx: GenericActionCtx<GenericDataModel>,
  input: {
    readonly settings: TwoFactorSettings;
    readonly actor: TwoFactorActor;
    readonly requestedBy: string;
    readonly provider: string;
    readonly resourceType: string;
    readonly module: string;
    readonly connectorMount: string;
    readonly maybeConnectionId: Option.Option<string>;
    readonly instance: string;
    readonly permission: string;
    readonly functionName: string;
    readonly actionArgs: unknown;
    readonly maybeSubmittedActionArgs: Option.Option<unknown>;
    readonly maybeResourceTypeLabel: Option.Option<string>;
    readonly maybeResourceName: Option.Option<string>;
    readonly maybeDeviceId: Option.Option<string>;
    readonly maybeDeviceName: Option.Option<string>;
    readonly maybeWorkflow: Option.Option<string>;
    readonly maybeStep: Option.Option<string>;
    readonly maybeRun: Option.Option<string>;
    readonly maybeDescription: Option.Option<string>;
    readonly maybeApprovalId: Option.Option<string>;
  },
): Promise<TwoFactorEnforcementOutcome> => {
  const argsHash = await hashTwoFactorActionArgs(input.actionArgs);
  const maybeSubmittedArgsHash: Option.Option<string> = Option.isSome(input.maybeSubmittedActionArgs)
    ? Option.some(await hashTwoFactorActionArgs(input.maybeSubmittedActionArgs.value))
    : Option.none();
  const actionLabel = humanizeActionLabel(input.functionName, input.permission);
  const resourceTypeLabel = humanizeResourceTypeLabel(input.resourceType, input.maybeResourceTypeLabel);
  const targetLabel = humanizeTargetLabel({
    instance: input.instance,
    resourceTypeLabel,
    connectorMount: input.connectorMount,
    maybeResourceName: input.maybeResourceName,
  });
  const changeSummary = summarizeResourceAction({
    args: input.actionArgs,
    functionName: input.functionName,
    actionLabel,
    resourceType: input.resourceType,
    resourceTypeLabel,
    targetLabel,
  });
  const ref = makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>(`${input.settings.twoFactorModule}:_recordOrConsume`);
  const maybeRaw = await runTwoFactorMutation(ctx, ref, {
    actor: input.actor,
    requestedBy: input.requestedBy,
    provider: input.provider,
    resourceType: input.resourceType,
    module: input.module,
    connectorMount: input.connectorMount,
    instance: input.instance,
    permission: input.permission,
    functionName: input.functionName,
    argsHash,
    changeSummary,
    actionLabel,
    resourceTypeLabel,
    targetLabel,
    ...Record.getSomes({
      submittedArgsHash: maybeSubmittedArgsHash,
      connectionId: input.maybeConnectionId,
      deviceId: input.maybeDeviceId,
      deviceName: input.maybeDeviceName,
      workflow: input.maybeWorkflow,
      step: input.maybeStep,
      run: input.maybeRun,
      description: input.maybeDescription,
      approvalId: input.maybeApprovalId,
    }),
    challengeNonce: generateWebAuthnChallengeNonce(),
    ttlMs: input.settings.twoFactorChallengeTtlMs,
    denialCooldownMs: input.settings.twoFactorDenialCooldownMs,
  });
  if (Option.isNone(maybeRaw)) {
    return {
      status: "refused",
      reason: `Two-factor approval is required for ${input.provider}.${input.resourceType} ${input.functionName}, but the ${input.settings.twoFactorModule} module is unavailable.`,
    };
  }
  const raw: unknown = maybeRaw.value;
  const maybeAnswer = Schema.decodeUnknownOption(RecordOrConsumeAnswer)(raw);
  if (Option.isNone(maybeAnswer)) {
    return {
      status: "refused",
      reason: `Two-factor approval is required for ${input.provider}.${input.resourceType} ${input.functionName}, and the challenge check returned an unexpected response.`,
    };
  }
  const answer = maybeAnswer.value;
  if (answer.status === "approved") {
    return { status: "allowed" };
  }
  if (answer.status === "denied") {
    return {
      status: "refused",
      reason: `2FA challenge ${answer.challengeId} for ${input.provider}.${input.resourceType} ${input.functionName} was denied.`,
    };
  }
  if (answer.status === "invalid_approval") {
    return { status: "refused", reason: answer.reason };
  }
  const actorLabel = input.actor === "human" ? "Human" : "Agent";
  return {
    status: "two_factor_required",
    response: {
      status: "two_factor_required",
      challengeId: answer.challengeId,
      challengeNonce: answer.challengeNonce,
      argsHash,
      reason: `${actorLabel} action ${input.provider}.${input.resourceType} ${input.functionName} on ${input.instance} requires 2FA approval (${answer.challengeId}).`,
      actor: input.actor,
      provider: input.provider,
      resourceType: input.resourceType,
      connectorMount: input.connectorMount,
      instance: input.instance,
      permission: input.permission,
      functionName: input.functionName,
      changeSummary,
      actionLabel,
      resourceTypeLabel,
      targetLabel,
      expiresAt: answer.expiresAt,
      ...Record.getSomes({
        submittedArgsHash: maybeSubmittedArgsHash,
        connectionId: input.maybeConnectionId,
        webAuthnChallenge: answer.webAuthnChallenge,
        deviceId: input.maybeDeviceId,
        deviceName: input.maybeDeviceName,
        description: input.maybeDescription,
      }),
    },
  };
};

const hasCandidateRule = (policy: TwoFactorPolicy, actor: TwoFactorActor, connectorMount: string, module: string): boolean =>
  policy.rules.some((rule) => (actor === "human" ? rule.human : rule.agent) && rule.connectorMount === connectorMount && rule.module === module);

/**
 * Enforces declarative 2FA rules for an action where `(provider, resourceType, permission)` are known (`connectors:on`
 * and `connectors:call`). When `maybeApprovalId` is supplied, always verifies and consumes that explicit approval
 * fail-closed even if no rule currently matches or 2FA policy is disabled.
 */
export const enforceKnownActionTwoFactor = async (
  ctx: GenericActionCtx<GenericDataModel>,
  input: {
    readonly settings: TwoFactorSettings;
    readonly actor: TwoFactorActor;
    readonly requestedBy: string;
    readonly provider: string;
    readonly resourceType: string;
    readonly module: string;
    readonly connectorMount: string;
    readonly maybeConnectionId: Option.Option<string>;
    readonly instance: string;
    readonly maybePermission: Option.Option<string>;
    readonly functionName: string;
    readonly actionArgs: unknown;
    readonly maybeSubmittedActionArgs: Option.Option<unknown>;
    readonly maybeResourceTypeLabel: Option.Option<string>;
    readonly maybeDeviceId: Option.Option<string>;
    readonly maybeDeviceName: Option.Option<string>;
    readonly maybeWorkflow: Option.Option<string>;
    readonly maybeStep: Option.Option<string>;
    readonly maybeRun: Option.Option<string>;
    readonly maybeApprovalId: Option.Option<string>;
  },
): Promise<TwoFactorEnforcementOutcome> => {
  const hasExplicitApproval = Option.isSome(input.maybeApprovalId);
  const matched: ReadonlyArray<ResourceTwoFactorRule> = Option.match(input.settings.maybeTwoFactor, {
    onNone: () => [],
    onSome: (policy) => {
      if (!hasCandidateRule(policy, input.actor, input.connectorMount, input.module)) return [];
      return Option.isSome(input.maybePermission)
        ? matchingTwoFactorRules(policy, {
            actor: input.actor,
            provider: input.provider,
            resourceType: input.resourceType,
            connectorMount: input.connectorMount,
            instance: input.instance,
            permission: input.maybePermission.value,
            maybeFunction: Option.some(input.functionName),
          })
        : matchingTwoFactorRulesByModule(policy, {
            actor: input.actor,
            connectorMount: input.connectorMount,
            module: input.module,
            instance: input.instance,
            functionName: input.functionName,
          });
    },
  });
  if (!hasExplicitApproval && matched.length === 0) return { status: "allowed" };
  const permission = Option.getOrElse(input.maybePermission, () =>
    Option.getOrElse(
      Option.flatMap(Array.head(matched), (rule) => Array.head(rule.permissions)),
      () => "*",
    ),
  );
  return await checkAndRecordChallenge(ctx, {
    settings: input.settings,
    actor: input.actor,
    requestedBy: input.requestedBy,
    provider: input.provider,
    resourceType: input.resourceType,
    module: input.module,
    connectorMount: input.connectorMount,
    maybeConnectionId: input.maybeConnectionId,
    instance: input.instance,
    permission,
    functionName: input.functionName,
    actionArgs: input.actionArgs,
    maybeSubmittedActionArgs: input.maybeSubmittedActionArgs,
    maybeResourceTypeLabel: input.maybeResourceTypeLabel,
    maybeResourceName: firstRuleResourceName(matched),
    maybeDeviceId: input.maybeDeviceId,
    maybeDeviceName: input.maybeDeviceName,
    maybeWorkflow: input.maybeWorkflow,
    maybeStep: input.maybeStep,
    maybeRun: input.maybeRun,
    maybeDescription: firstRuleDescription(matched),
    maybeApprovalId: input.maybeApprovalId,
  });
};

/**
 * Enforces declarative 2FA rules when only `(connectorMount, module, functionName)` (and optionally `provider` /
 * `resourceType`) are directly given (`connectors:call` and `workflows:callResource`), resolving permission via
 * built-in providers and the connector's `connection.schema` before failing closed if unresolved. When
 * `maybeApprovalId` is supplied, always verifies and consumes that explicit approval fail-closed even if no rule
 * currently matches or 2FA policy is disabled.
 */
export const enforceResolvedActionTwoFactor = async (
  ctx: GenericActionCtx<GenericDataModel>,
  input: {
    readonly settings: TwoFactorSettings;
    readonly components: Readonly<Record<string, object>>;
    readonly actor: TwoFactorActor;
    readonly requestedBy: string;
    readonly connectorMount: string;
    readonly maybeConnectionId: Option.Option<string>;
    readonly module: string;
    readonly functionName: string;
    readonly instance: string;
    readonly actionArgs: unknown;
    readonly maybeSubmittedActionArgs: Option.Option<unknown>;
    readonly maybeProvider: Option.Option<string>;
    readonly maybeResourceType: Option.Option<string>;
    readonly maybeDeviceId: Option.Option<string>;
    readonly maybeDeviceName: Option.Option<string>;
    readonly maybeWorkflow: Option.Option<string>;
    readonly maybeStep: Option.Option<string>;
    readonly maybeRun: Option.Option<string>;
    readonly maybeApprovalId: Option.Option<string>;
  },
): Promise<TwoFactorEnforcementOutcome> => {
  const hasExplicitApproval = Option.isSome(input.maybeApprovalId);
  const hasPolicyCandidate = Option.exists(input.settings.maybeTwoFactor, (policy) =>
    hasCandidateRule(policy, input.actor, input.connectorMount, input.module),
  );
  if (!hasExplicitApproval && !hasPolicyCandidate) return { status: "allowed" };

  const maybeFromSchema = await resolveFromConnectorSchema(ctx, input.components, {
    connectorMount: input.connectorMount,
    maybeProvider: input.maybeProvider,
    maybeResourceType: input.maybeResourceType,
    module: input.module,
    actionName: input.functionName,
  });
  const maybeDescriptor = Option.orElse(maybeFromSchema, () =>
    resolveFromBuiltinProviders({
      maybeProvider: input.maybeProvider,
      maybeResourceType: input.maybeResourceType,
      module: input.module,
      actionName: input.functionName,
    }),
  );

  if (Option.isSome(maybeDescriptor)) {
    return await enforceKnownActionTwoFactor(ctx, {
      settings: input.settings,
      actor: input.actor,
      requestedBy: input.requestedBy,
      provider: maybeDescriptor.value.provider,
      resourceType: maybeDescriptor.value.resourceType,
      module: input.module,
      connectorMount: input.connectorMount,
      maybeConnectionId: input.maybeConnectionId,
      instance: input.instance,
      maybePermission: Option.some(maybeDescriptor.value.permission),
      functionName: input.functionName,
      actionArgs: input.actionArgs,
      maybeSubmittedActionArgs: input.maybeSubmittedActionArgs,
      maybeResourceTypeLabel: maybeDescriptor.value.maybeResourceTypeLabel,
      maybeDeviceId: input.maybeDeviceId,
      maybeDeviceName: input.maybeDeviceName,
      maybeWorkflow: input.maybeWorkflow,
      maybeStep: input.maybeStep,
      maybeRun: input.maybeRun,
      maybeApprovalId: input.maybeApprovalId,
    });
  }

  const matched: ReadonlyArray<ResourceTwoFactorRule> = Option.match(input.settings.maybeTwoFactor, {
    onNone: () => [],
    onSome: (policy) =>
      matchingTwoFactorRulesByModule(policy, {
        actor: input.actor,
        connectorMount: input.connectorMount,
        module: input.module,
        instance: input.instance,
        functionName: input.functionName,
      }),
  });
  const maybeFirst = Array.head(matched);
  if (Option.isNone(maybeFirst)) {
    if (!hasExplicitApproval) return { status: "allowed" };
    if (Option.isNone(input.maybeProvider) || Option.isNone(input.maybeResourceType)) {
      return {
        status: "refused",
        reason: "Two-factor approval cannot be verified because the target resource action could not be resolved.",
      };
    }
    return await checkAndRecordChallenge(ctx, {
      settings: input.settings,
      actor: input.actor,
      requestedBy: input.requestedBy,
      provider: input.maybeProvider.value,
      resourceType: input.maybeResourceType.value,
      module: input.module,
      connectorMount: input.connectorMount,
      maybeConnectionId: input.maybeConnectionId,
      instance: input.instance,
      permission: "*",
      functionName: input.functionName,
      actionArgs: input.actionArgs,
      maybeSubmittedActionArgs: input.maybeSubmittedActionArgs,
      maybeResourceTypeLabel: Option.none(),
      maybeResourceName: Option.none(),
      maybeDeviceId: input.maybeDeviceId,
      maybeDeviceName: input.maybeDeviceName,
      maybeWorkflow: input.maybeWorkflow,
      maybeStep: input.maybeStep,
      maybeRun: input.maybeRun,
      maybeDescription: Option.none(),
      maybeApprovalId: input.maybeApprovalId,
    });
  }
  const first = maybeFirst.value;
  return await checkAndRecordChallenge(ctx, {
    settings: input.settings,
    actor: input.actor,
    requestedBy: input.requestedBy,
    provider: Option.getOrElse(input.maybeProvider, () => first.provider),
    resourceType: Option.getOrElse(input.maybeResourceType, () => first.resourceType),
    module: input.module,
    connectorMount: input.connectorMount,
    maybeConnectionId: input.maybeConnectionId,
    instance: input.instance,
    permission: Option.getOrElse(Array.head(first.permissions), () => "*"),
    functionName: input.functionName,
    actionArgs: input.actionArgs,
    maybeSubmittedActionArgs: input.maybeSubmittedActionArgs,
    maybeResourceTypeLabel: Option.none(),
    maybeResourceName: firstRuleResourceName(matched),
    maybeDeviceId: input.maybeDeviceId,
    maybeDeviceName: input.maybeDeviceName,
    maybeWorkflow: input.maybeWorkflow,
    maybeStep: input.maybeStep,
    maybeRun: input.maybeRun,
    maybeDescription: firstRuleDescription(matched),
    maybeApprovalId: input.maybeApprovalId,
  });
};
