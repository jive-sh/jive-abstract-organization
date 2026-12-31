import { v, type Infer } from "convex/values";
import { Array, Option, Record, Result, Schema } from "effect";
import {
  buildFlatSetupSteps,
  canonicalTypeOf,
  CONNECTOR_INPUT_MAX_LENGTH,
  DEFAULT_CANONICAL_TYPE,
  DEFAULT_CONNECTION_OPTION_ID,
  flatSetupStepDescriptor,
  formatCanonicalConnectionId,
  setupStepAppliesToMethod,
  setupStepDescriptor,
  type ConnectorConnectDeclaration,
  type FlatSetupStepDescriptor,
  type SetupStepDescriptor,
} from "jive-abstract-connector";
import { findComponentFunction } from "./component-function";
import { renderConnectInstructions } from "./edge-routes";
import type { InstalledConnector, InventoryReader } from "./inventory";
import { declaredSignInOf, declaredSignInOptionsOf, declaresExplicitOptions } from "./reach";

const input = v.object({
  name: v.string(),
  input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })),
  label: v.optional(v.string()),
  description: v.optional(v.string()),
  optional: v.optional(v.boolean()),
  secret: v.optional(v.boolean()),
  file: v.optional(v.boolean()),
  multiline: v.optional(v.boolean()),
});
const step = v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) });

/** How a person signs in to a connector, as the app and the command line read it: what they enter first, then each step. */
export const connectDeclarationValidator = v.object({
  instructions: v.optional(v.string()),
  signInHost: v.optional(v.string()),
  deviceCodeHasUserCode: v.optional(v.boolean()),
  inputs: v.array(input),
  steps: v.array(step),
});
export type ConnectDeclaration = Infer<typeof connectDeclarationValidator>;

/** One named way to sign in to a connector, as the app and the command line read it. */
export const connectOptionValidator = v.object({
  id: v.string(),
  label: v.string(),
  description: v.string(),
  canonicalType: v.optional(v.string()),
  ...connectDeclarationValidator.fields,
  setupSteps: v.optional(v.array(setupStepDescriptor)),
  flatSteps: v.optional(v.array(flatSetupStepDescriptor)),
});
export type ConnectOption = Infer<typeof connectOptionValidator>;

const OrganizationPasskeyStepDescriptorSchema = Schema.Struct({
  _tag: Schema.Literal("OrganizationPasskey"),
  step: Schema.String,
  rpId: Schema.String,
  methods: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});

const OrganizationSshKeyStepDescriptorSchema = Schema.Struct({
  _tag: Schema.Literal("OrganizationSshKey"),
  step: Schema.String,
  host: Schema.optionalKey(Schema.String),
  canAutomate: Schema.optionalKey(Schema.Boolean),
  methods: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
});

const SetupStepDescriptorSchema = Schema.Union([OrganizationPasskeyStepDescriptorSchema, OrganizationSshKeyStepDescriptorSchema]);
const SetupStepDescriptorsSchema = Schema.mutable(Schema.Array(SetupStepDescriptorSchema));

const FlatSetupStepKindSchema = Schema.Literals([
  "connection-type",
  "permissions",
  "inputs",
  "sign-in-code",
  "sign-in-approve",
  "sign-in-direct",
  "passkey-provider",
  "passkey-register",
  "passkey-verify",
  "ssh-key",
]);

const FlatSetupStepDescriptorSchema = Schema.Struct({
  id: Schema.String,
  kind: FlatSetupStepKindSchema,
  title: Schema.String,
  doneTitle: Schema.String,
  description: Schema.optionalKey(Schema.String),
  setupStep: Schema.optionalKey(Schema.String),
  rpId: Schema.optionalKey(Schema.String),
  canAutomate: Schema.optionalKey(Schema.Boolean),
});

const ConnectOptionSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  canonicalType: Schema.optionalKey(Schema.String),
  instructions: Schema.optionalKey(Schema.String),
  signInHost: Schema.optionalKey(Schema.String),
  deviceCodeHasUserCode: Schema.optionalKey(Schema.Boolean),
  inputs: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        input: Schema.Union([
          Schema.Struct({ _tag: Schema.Literal("FreeText") }),
          Schema.Struct({ _tag: Schema.Literal("Choice"), options: Schema.mutable(Schema.Array(Schema.String)) }),
        ]),
        label: Schema.optionalKey(Schema.String),
        description: Schema.optionalKey(Schema.String),
        optional: Schema.optionalKey(Schema.Boolean),
        secret: Schema.optionalKey(Schema.Boolean),
        file: Schema.optionalKey(Schema.Boolean),
        multiline: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  steps: Schema.mutable(Schema.Array(Schema.Struct({ kind: Schema.Literals(["device-code", "oauth-pkce", "done"]) }))),
  setupSteps: Schema.optionalKey(SetupStepDescriptorsSchema),
  flatSteps: Schema.optionalKey(Schema.mutable(Schema.Array(FlatSetupStepDescriptorSchema))),
});
const ConnectOptionsSchema = Schema.mutable(Schema.Array(ConnectOptionSchema));

const toDeclaration = (declaration: ConnectorConnectDeclaration): ConnectDeclaration => ({
  ...Record.getSomes({
    instructions: Option.fromUndefinedOr(declaration.instructions),
    signInHost: Option.fromUndefinedOr(declaration.signInHost),
  }),
  ...Record.getSomes({
    deviceCodeHasUserCode: Option.fromUndefinedOr(declaration.deviceCodeHasUserCode),
  }),
  inputs: declaration.inputs.map((entry) => ({
    name: entry.name,
    input: entry.input._tag === "Choice" ? { _tag: "Choice" as const, options: [...entry.input.options] } : { _tag: "FreeText" as const },
    ...Record.getSomes({
      label: Option.fromUndefinedOr(entry.label),
      description: Option.fromUndefinedOr(entry.description),
    }),
    ...Record.getSomes({
      optional: Option.fromUndefinedOr(entry.optional),
      secret: Option.fromUndefinedOr(entry.secret),
      file: Option.fromUndefinedOr(entry.file),
      multiline: Option.fromUndefinedOr(entry.multiline),
    }),
  })),
  steps: declaration.steps.map(({ kind }) => ({ kind })),
});

const substituteOptionInstructions = (options: Array<ConnectOption>, connector: InstalledConnector, organization: string): Array<ConnectOption> =>
  options.map((option) => {
    const maybeInstructions = Option.fromUndefinedOr(option.instructions);
    if (Option.isNone(maybeInstructions)) return option;
    return {
      ...option,
      instructions: renderConnectInstructions({
        instructions: maybeInstructions.value,
        mount: connector.mount,
        system: connector.identity.system,
        organization,
      }),
    };
  });

/** The connector's sign-in with only the fields the validator names: none for a connector that declares none or 2+ options. */
export const declarationOf = (connector: InstalledConnector): Option.Option<ConnectDeclaration> => Option.map(declaredSignInOf(connector), toDeclaration);

/** Normalized sign-in options from the connector's static identity (`signIn`), with only the validator's fields. */
export const connectOptionsOf = (connector: InstalledConnector): Array<ConnectOption> =>
  declaredSignInOptionsOf(connector).map((offered) => ({
    id: offered.id,
    label: offered.label,
    description: offered.description,
    ...Record.getSomes({ canonicalType: Option.fromUndefinedOr(offered.canonicalType) }),
    ...toDeclaration(offered.declaration),
  }));

/** The legacy single-option sign-in declaration when `options` has exactly one entry, or none for 0 or 2+ options. */
export const singleDeclarationOf = (options: ReadonlyArray<ConnectOption>): Option.Option<ConnectDeclaration> =>
  options.length === 1
    ? Option.map(Array.head(options), (option) => ({
        ...Record.getSomes({
          instructions: Option.fromUndefinedOr(option.instructions),
          signInHost: Option.fromUndefinedOr(option.signInHost),
        }),
        ...Record.getSomes({
          deviceCodeHasUserCode: Option.fromUndefinedOr(option.deviceCodeHasUserCode),
        }),
        inputs: [...option.inputs],
        steps: [...option.steps],
      }))
    : Option.none();

const fallbackPasskeySetupSteps = (connector: InstalledConnector): Array<SetupStepDescriptor> => {
  const sites = Array.isArray(connector.identity.passkeySites) ? connector.identity.passkeySites : [];
  return sites.map((rpId) => ({
    _tag: "OrganizationPasskey" as const,
    step: sites.length === 1 ? "passkey" : `passkey:${rpId}`,
    rpId,
  }));
};

/**
 * Reads a connector's declared setup step descriptors from optional `connection.setupSteps`, falling back to
 * synthesizing `OrganizationPasskey` descriptors from static `identity.passkeySites` for pre-0.34 connectors.
 */
export const readSetupStepDescriptors = async (
  ctx: InventoryReader,
  components: Readonly<Record<string, object>>,
  connector: InstalledConnector,
): Promise<Array<SetupStepDescriptor>> => {
  const maybeSetupSteps = findComponentFunction<"query">(components, {
    mount: connector.mount,
    module: "connection",
    name: "setupSteps",
  });
  if (Option.isSome(maybeSetupSteps)) {
    try {
      const maybeDecoded = Schema.decodeUnknownOption(SetupStepDescriptorsSchema)(await ctx.runQuery(maybeSetupSteps.value, {}));
      if (Option.isSome(maybeDecoded)) return maybeDecoded.value;
    } catch {
      // Fall back to static `identity.passkeySites` when `connection.setupSteps` is absent or unreadable.
    }
  }
  return fallbackPasskeySetupSteps(connector);
};

/** Resolves the setup step descriptors that apply to `option`, preferring option-attached `setupSteps`. */
export const setupStepsForOption = (option: ConnectOption, fallbackSetupSteps: ReadonlyArray<SetupStepDescriptor>): ReadonlyArray<SetupStepDescriptor> =>
  Option.getOrElse(Option.fromUndefinedOr(option.setupSteps), () =>
    fallbackSetupSteps.filter((step) => setupStepAppliesToMethod(step, Option.some(option.id))),
  );

/** Builds the ordered flat setup steps for one `ConnectOption` and its applicable setup step descriptors. */
export const flatStepsForOption = (input: {
  readonly connectorName: string;
  readonly option: ConnectOption;
  readonly hasPermissions: boolean;
  readonly setupSteps: ReadonlyArray<SetupStepDescriptor>;
}): Array<FlatSetupStepDescriptor> =>
  buildFlatSetupSteps({
    connectorName: input.connectorName,
    option: {
      inputs: input.option.inputs,
      steps: input.option.steps,
      maybeSignInHost: Option.fromUndefinedOr(input.option.signInHost),
      maybeDeviceCodeHasUserCode: Option.fromUndefinedOr(input.option.deviceCodeHasUserCode),
    },
    hasPermissions: input.hasPermissions,
    setupSteps: input.setupSteps,
  });

/** Matches a connection's `ConnectOption` by explicit `method`, or the sole option when `options` has length 1. */
export const matchConnectOption = (options: ReadonlyArray<ConnectOption>, maybeMethod: Option.Option<string>): Option.Option<ConnectOption> =>
  Option.match(maybeMethod, {
    onSome: (method) => Array.findFirst(options, (option) => option.id === method),
    onNone: () => (options.length === 1 ? Array.head(options) : Option.none()),
  });

/** Resolves a connection's canonical type slug from its matched option, explicit method, or `"account"` fallback. */
export const canonicalTypeForConnection = (options: ReadonlyArray<ConnectOption>, maybeMethod: Option.Option<string>): string =>
  Option.match(matchConnectOption(options, maybeMethod), {
    onSome: (option) => canonicalTypeOf(option),
    onNone: () =>
      Option.match(maybeMethod, {
        onSome: (id) => canonicalTypeOf({ id }),
        onNone: () => DEFAULT_CANONICAL_TYPE,
      }),
  });

/** Formats a connection's canonical `<type>.<vendorId>` ID when a non-blank vendor identifier is available. */
export const canonicalConnectionIdOf = (input: {
  readonly options: ReadonlyArray<ConnectOption>;
  readonly maybeMethod: Option.Option<string>;
  readonly maybeVendorId: Option.Option<string>;
  readonly fallbackVendorId: string;
}): Option.Option<string> => {
  const maybeVendor = Option.orElse(
    Option.filter(input.maybeVendorId, (id) => id.trim().length > 0),
    () => Option.filter(Option.some(input.fallbackVendorId), (id) => id.trim().length > 0),
  );
  return Option.map(maybeVendor, (vendorId) =>
    formatCanonicalConnectionId({
      canonicalType: canonicalTypeForConnection(input.options, input.maybeMethod),
      vendorId,
    }),
  );
};

/**
 * Reads a connector's sign-in options: prefers a live non-empty `connection.options` query when exported and valid,
 * otherwise falls back to the connector's static identity `signIn`. Substitutes `{{webhookUrl}}` / `{{edgeWebhookUrl}}`
 * / `{{organization}}` placeholders in any declared setup `instructions`.
 */
export const readConnectOptions = async (
  ctx: InventoryReader,
  components: Readonly<Record<string, object>>,
  connector: InstalledConnector,
  organization = "",
): Promise<Array<ConnectOption>> => {
  const maybeOptions = findComponentFunction<"query">(components, {
    mount: connector.mount,
    module: "connection",
    name: "options",
  });
  if (Option.isSome(maybeOptions)) {
    try {
      const maybeDecoded = Option.filter(
        Schema.decodeUnknownOption(ConnectOptionsSchema)(await ctx.runQuery(maybeOptions.value, {})),
        (options) => options.length > 0,
      );
      if (Option.isSome(maybeDecoded)) return substituteOptionInstructions(maybeDecoded.value, connector, organization);
    } catch {
      // Fall back to static identity `signIn` when `connection.options` is absent or unreadable.
    }
  }
  return substituteOptionInstructions(connectOptionsOf(connector), connector, organization);
};

export interface ResolvedConnectOption {
  readonly option: ConnectOption;
  /** The `method` argument to forward to the connector component, or none for legacy single-option `Offered` connectors. */
  readonly maybeForwardMethod: Option.Option<string>;
}

/**
 * Resolves an optional sign-in `method` against a connector's available options, refusing with the valid option IDs
 * when `method` is missing on a multi-option connector or does not match any option. Legacy `Offered` connectors
 * accept omitted `method` or `method: "default"` and omit `method` when forwarding so pre-0.26.0 connectors keep working.
 */
export const resolveConnectOption = (
  connector: InstalledConnector,
  options: ReadonlyArray<ConnectOption>,
  maybeMethod: Option.Option<string>,
): Result.Result<ResolvedConnectOption, string> => {
  if (options.length === 0) return Result.fail("This connector sign-in is unavailable.");
  if (options.length === 1) {
    const only = Option.getOrThrow(Array.head(options));
    const explicit = declaresExplicitOptions(connector) || only.id !== DEFAULT_CONNECTION_OPTION_ID;
    if (Option.isNone(maybeMethod) || maybeMethod.value === only.id) {
      return Result.succeed({
        option: only,
        maybeForwardMethod: explicit ? Option.some(only.id) : Option.none(),
      });
    }
    return Result.fail(`${connector.identity.name} has no connection option "${maybeMethod.value}"; valid options: ${only.id}.`);
  }
  const validIds = options.map(({ id }) => id).join(", ");
  if (Option.isNone(maybeMethod)) {
    return Result.fail(`${connector.identity.name} requires a connection option (method); valid options: ${validIds}.`);
  }
  const maybeMatched = Array.findFirst(options, ({ id }) => id === maybeMethod.value);
  if (Option.isNone(maybeMatched)) {
    return Result.fail(`${connector.identity.name} has no connection option "${maybeMethod.value}"; valid options: ${validIds}.`);
  }
  return Result.succeed({
    option: maybeMatched.value,
    maybeForwardMethod: Option.some(maybeMatched.value.id),
  });
};

/** What is sent for a connector that declares no sign-in. */
export const NO_SIGN_IN = Schema.encodeSync(Schema.Struct({ connect: Schema.OptionFromNullOr(Schema.Never) }))({ connect: Option.none() });

/** Whether a person entered valid values for the sign-in's declared inputs (supporting optional inputs and up to 16 KiB per value). */
export const validInputs = (declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean => {
  const declaredNames = new Set(declaration.inputs.map(({ name }) => name));
  for (const key of Object.keys(values)) {
    if (!declaredNames.has(key)) return false;
  }
  return declaration.inputs.every((entry) => {
    const isOptional = Option.contains(Option.fromUndefinedOr(entry.optional), true);
    const maybeValue = Record.get(values, entry.name);
    if (Option.isNone(maybeValue)) return isOptional;
    const value = maybeValue.value;
    if (value.length > CONNECTOR_INPUT_MAX_LENGTH) return false;
    if (isOptional && value.trim().length === 0) return true;
    return entry.input._tag === "FreeText" ? true : entry.input.options.includes(value);
  });
};
