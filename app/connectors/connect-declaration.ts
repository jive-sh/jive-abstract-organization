import { v, type Infer } from "convex/values";
import { Array, Option, Record, Result, Schema } from "effect";
import { DEFAULT_CONNECTION_OPTION_ID, type ConnectorConnectDeclaration } from "jive-abstract-connector";
import { findComponentFunction } from "./component-function";
import type { InstalledConnector, InventoryReader } from "./inventory";
import { declaredSignInOf, declaredSignInOptionsOf, declaresExplicitOptions } from "./reach";

const input = v.object({
  name: v.string(),
  input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })),
});
const step = v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) });

/** How a person signs in to a connector, as the app and the command line read it: what they enter first, then each step. */
export const connectDeclarationValidator = v.object({
  inputs: v.array(input),
  steps: v.array(step),
});
export type ConnectDeclaration = Infer<typeof connectDeclarationValidator>;

/** One named way to sign in to a connector, as the app and the command line read it. */
export const connectOptionValidator = v.object({
  id: v.string(),
  label: v.string(),
  description: v.string(),
  ...connectDeclarationValidator.fields,
});
export type ConnectOption = Infer<typeof connectOptionValidator>;

const ConnectOptionSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.String,
  inputs: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        input: Schema.Union([
          Schema.Struct({ _tag: Schema.Literal("FreeText") }),
          Schema.Struct({ _tag: Schema.Literal("Choice"), options: Schema.mutable(Schema.Array(Schema.String)) }),
        ]),
      }),
    ),
  ),
  steps: Schema.mutable(Schema.Array(Schema.Struct({ kind: Schema.Literals(["device-code", "oauth-pkce", "done"]) }))),
});
const ConnectOptionsSchema = Schema.mutable(Schema.Array(ConnectOptionSchema));

const toDeclaration = ({ inputs, steps }: ConnectorConnectDeclaration): ConnectDeclaration => ({
  inputs: inputs.map(({ name, input: field }) => ({
    name,
    input: field._tag === "Choice" ? { _tag: "Choice" as const, options: [...field.options] } : { _tag: "FreeText" as const },
  })),
  steps: steps.map(({ kind }) => ({ kind })),
});

/** The connector's sign-in with only the fields the validator names: none for a connector that declares none or 2+ options. */
export const declarationOf = (connector: InstalledConnector): Option.Option<ConnectDeclaration> => Option.map(declaredSignInOf(connector), toDeclaration);

/** Normalized sign-in options from the connector's static identity (`signIn`), with only the validator's fields. */
export const connectOptionsOf = (connector: InstalledConnector): Array<ConnectOption> =>
  declaredSignInOptionsOf(connector).map(({ id, label, description, declaration }) => ({
    id,
    label,
    description,
    ...toDeclaration(declaration),
  }));

/** The legacy single-option sign-in declaration when `options` has exactly one entry, or none for 0 or 2+ options. */
export const singleDeclarationOf = (options: ReadonlyArray<ConnectOption>): Option.Option<ConnectDeclaration> =>
  options.length === 1 ? Option.map(Array.head(options), ({ inputs, steps }) => ({ inputs: [...inputs], steps: [...steps] })) : Option.none();

/**
 * Reads a connector's sign-in options: prefers a live non-empty `connection.options` query when exported and valid,
 * otherwise falls back to the connector's static identity `signIn`.
 */
export const readConnectOptions = async (
  ctx: InventoryReader,
  components: Readonly<Record<string, object>>,
  connector: InstalledConnector,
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
      if (Option.isSome(maybeDecoded)) return maybeDecoded.value;
    } catch {
      // Fall back to static identity `signIn` when `connection.options` is absent or unreadable.
    }
  }
  return connectOptionsOf(connector);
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

/** Whether a person entered exactly what the sign-in asks for. */
export const validInputs = (declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean =>
  Object.keys(values).length === declaration.inputs.length &&
  declaration.inputs.every(({ name, input: field }) =>
    Option.exists(Record.get(values, name), (value) => value.length <= 2048 && (field._tag === "FreeText" || field.options.includes(value))),
  );
