import { Option } from "effect";
import type { ResourceTwoFactorRule, TwoFactorActor, TwoFactorPolicy } from "../../src/shared/organization-declaration";

/** Default Convex module name exporting `twoFactorFunctions` (`convex/twoFactor.ts`). */
export const DEFAULT_TWO_FACTOR_MODULE = "twoFactor";

/** Default lifetime of a pending/approved 2FA challenge (10 minutes). */
export const DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS = 10 * 60 * 1000;

/** Default cooldown after a 2FA challenge is denied before the exact same action may reopen a challenge (15 minutes). */
export const DEFAULT_TWO_FACTOR_DENIAL_COOLDOWN_MS = 15 * 60 * 1000;

export interface TwoFactorSettings {
  readonly maybeTwoFactor: Option.Option<TwoFactorPolicy>;
  readonly twoFactorModule: string;
  readonly twoFactorChallengeTtlMs: number;
  readonly twoFactorDenialCooldownMs: number;
}

export const TWO_FACTOR_DEFAULTS: TwoFactorSettings = {
  maybeTwoFactor: Option.none(),
  twoFactorModule: DEFAULT_TWO_FACTOR_MODULE,
  twoFactorChallengeTtlMs: DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS,
  twoFactorDenialCooldownMs: DEFAULT_TWO_FACTOR_DENIAL_COOLDOWN_MS,
};

/** Constructs `TwoFactorSettings` enabling declarative 2FA enforcement for `policy`. */
export const twoFactorAuth = (
  policy: TwoFactorPolicy,
  twoFactorModule: string = DEFAULT_TWO_FACTOR_MODULE,
  twoFactorChallengeTtlMs: number = DEFAULT_TWO_FACTOR_CHALLENGE_TTL_MS,
  twoFactorDenialCooldownMs: number = DEFAULT_TWO_FACTOR_DENIAL_COOLDOWN_MS,
): TwoFactorSettings => ({
  maybeTwoFactor: Option.some(policy),
  twoFactorModule,
  twoFactorChallengeTtlMs,
  twoFactorDenialCooldownMs,
});

/** Input for pure evaluation of declarative 2FA rules against a concrete resource action. */
export interface TwoFactorCheckInput {
  readonly actor: TwoFactorActor;
  readonly provider: string;
  readonly resourceType: string;
  readonly connectorMount: string;
  readonly instance: string;
  readonly permission: string;
  readonly maybeFunction: Option.Option<string>;
}

const matchesActor = (rule: ResourceTwoFactorRule, actor: TwoFactorActor): boolean => (actor === "human" ? rule.human : rule.agent);

const matchesInstance = (rule: ResourceTwoFactorRule, instance: string): boolean => {
  if (rule.instance === "*") return true;
  if (instance === "") return false;
  const target = instance.toLowerCase();
  if (rule.instance.toLowerCase() === target) return true;
  return Option.exists(rule.maybeImmutableId, (immutableId) => immutableId.toLowerCase() === target);
};

/** Returns every declarative 2FA rule in `policy` matching `input`. */
export const matchingTwoFactorRules = (policy: TwoFactorPolicy, input: TwoFactorCheckInput): ReadonlyArray<ResourceTwoFactorRule> =>
  policy.rules.filter((rule) => {
    if (!matchesActor(rule, input.actor)) return false;
    if (rule.connectorMount !== input.connectorMount) return false;
    if (rule.provider !== input.provider || rule.resourceType !== input.resourceType) return false;
    if (!matchesInstance(rule, input.instance)) return false;
    if (!rule.permissions.includes(input.permission)) return false;
    if (Option.isSome(rule.maybeFunctions)) {
      if (Option.isNone(input.maybeFunction)) return false;
      if (!rule.maybeFunctions.value.includes(input.maybeFunction.value)) return false;
    }
    return true;
  });

/**
 * Pure policy evaluation helper: returns `true` when at least one rule in `policy` requires 2FA approval for `input`.
 *
 * TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
 */
export const requiresTwoFactor = (policy: TwoFactorPolicy, input: TwoFactorCheckInput): boolean => matchingTwoFactorRules(policy, input).length > 0;

/**
 * Fail-closed fallback matching by `(actor, connectorMount, module, instance, functionName)` when a connector exposes
 * no schema and its provider is not in the built-in provider registry.
 */
export const matchingTwoFactorRulesByModule = (
  policy: TwoFactorPolicy,
  input: {
    readonly actor: TwoFactorActor;
    readonly connectorMount: string;
    readonly module: string;
    readonly instance: string;
    readonly functionName: string;
  },
): ReadonlyArray<ResourceTwoFactorRule> =>
  policy.rules.filter((rule) => {
    if (!matchesActor(rule, input.actor)) return false;
    if (rule.connectorMount !== input.connectorMount || rule.module !== input.module) return false;
    if (!matchesInstance(rule, input.instance)) return false;
    if (Option.isSome(rule.maybeFunctions) && !rule.maybeFunctions.value.includes(input.functionName)) return false;
    return true;
  });

/** Returns `true` when `policy` has any agent 2FA rule targeting `module` (and `functionName` when restricted). */
export const hasAgentTwoFactorRuleForModule = (policy: TwoFactorPolicy, module: string, functionName: string): boolean =>
  policy.rules.some((rule) => {
    if (!rule.agent || rule.module !== module) return false;
    return Option.isNone(rule.maybeFunctions) || rule.maybeFunctions.value.includes(functionName);
  });

/** Input for deterministic 2FA challenge/approval fingerprinting. */
export interface TwoFactorFingerprintInput {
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
  readonly maybeWorkflow: Option.Option<string>;
  readonly maybeStep: Option.Option<string>;
  readonly maybeRun: Option.Option<string>;
  readonly argsHash: string;
  readonly maybeSubmittedArgsHash: Option.Option<string>;
}

/** Deterministic fingerprint binding a 2FA challenge/approval to one caller, action, connection, target, step, args, and run. */
export const twoFactorFingerprint = (input: TwoFactorFingerprintInput): string =>
  JSON.stringify([
    input.actor,
    input.requestedBy,
    input.provider,
    input.resourceType,
    input.module,
    input.connectorMount,
    Option.match(input.maybeConnectionId, {
      onNone: () => ["none"],
      onSome: (connectionId) => ["some", connectionId],
    }),
    input.instance.toLowerCase(),
    input.permission,
    input.functionName,
    Option.getOrElse(input.maybeWorkflow, () => ""),
    Option.getOrElse(input.maybeStep, () => ""),
    Option.getOrElse(input.maybeRun, () => ""),
    input.argsHash,
    ...Option.match(input.maybeSubmittedArgsHash, {
      onNone: (): ReadonlyArray<readonly [string, string]> => [],
      onSome: (submittedArgsHash): ReadonlyArray<readonly [string, string]> => [["submittedArgsHash", submittedArgsHash]],
    }),
  ]);
