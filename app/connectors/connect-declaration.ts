import { v, type Infer } from "convex/values";
import { Option, Record, Schema } from "effect";
import type { InstalledConnector } from "./inventory";
import { declaredSignInOf } from "./reach";

const input = v.object({
  name: v.string(),
  input: v.union(v.object({ _tag: v.literal("FreeText") }), v.object({ _tag: v.literal("Choice"), options: v.array(v.string()) })),
});
/** How a person signs in to a connector, as the app and the command line read it: what they enter first, then each step. */
export const connectDeclarationValidator = v.object({
  inputs: v.array(input),
  steps: v.array(v.object({ kind: v.union(v.literal("device-code"), v.literal("oauth-pkce"), v.literal("done")) })),
});
export type ConnectDeclaration = Infer<typeof connectDeclarationValidator>;

/** The connector's sign-in with only the fields the validator names: none for a connector that declares none. */
export const declarationOf = (connector: InstalledConnector): Option.Option<ConnectDeclaration> =>
  Option.map(declaredSignInOf(connector), ({ inputs, steps }) => ({
    inputs: inputs.map(({ name, input: field }) => ({
      name,
      input: field._tag === "Choice" ? { _tag: "Choice" as const, options: [...field.options] } : { _tag: "FreeText" as const },
    })),
    steps: steps.map(({ kind }) => ({ kind })),
  }));

/** What is sent for a connector that declares no sign-in. */
export const NO_SIGN_IN = Schema.encodeSync(Schema.Struct({ connect: Schema.OptionFromNullOr(Schema.Never) }))({ connect: Option.none() });

/** Whether a person entered exactly what the sign-in asks for. */
export const validInputs = (declaration: ConnectDeclaration, values: Readonly<Record<string, string>>): boolean =>
  Object.keys(values).length === declaration.inputs.length &&
  declaration.inputs.every(({ name, input: field }) =>
    Option.exists(Record.get(values, name), (value) => value.length <= 2048 && (field._tag === "FreeText" || field.options.includes(value))),
  );
