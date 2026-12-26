import type { DefaultFunctionArgs, FunctionReference, FunctionType } from "convex/server";
import { Option, pipe, Predicate } from "effect";

/** A function of a connector's component, as the app calls it. What it takes and answers is the connector's word. */
export type ComponentFunction<Type extends FunctionType> = FunctionReference<Type, "internal", DefaultFunctionArgs, unknown>;

const isComponentFunction = <Type extends FunctionType>(value: unknown): value is ComponentFunction<Type> => Predicate.isNotNullish(value);

// Convex's `components` answers any name that is read from it, and says of none that it is there: so read, never `in`.
const read = (value: unknown, name: string): Option.Option<unknown> => (Predicate.isObject(value) ? Option.fromNullishOr(value[name]) : Option.none());

/**
 * A function of the component mounted as `mount`, or none where the app has no such component, module or function.
 * With Convex's own `components` it is always there, and one the connector doesn't export fails when it is called.
 */
export const findComponentFunction = <Type extends FunctionType>(
  components: Readonly<Record<string, object>>,
  at: { readonly mount: string; readonly module: string; readonly name: string },
): Option.Option<ComponentFunction<Type>> =>
  pipe(
    read(components, at.mount),
    Option.flatMap((component) => read(component, at.module)),
    Option.flatMap((module) => read(module, at.name)),
    Option.filter(isComponentFunction<Type>),
  );

/** `findComponentFunction` for a function every connector has: a component without it isn't one `installConnectors` mounted. */
export const componentFunction = <Type extends FunctionType>(
  components: Readonly<Record<string, object>>,
  at: { readonly mount: string; readonly module: string; readonly name: string },
): ComponentFunction<Type> =>
  Option.getOrThrowWith(
    findComponentFunction<Type>(components, at),
    () => new Error(`the connector ${at.mount} has no ${at.module}:${at.name}; convex.config.ts installs it with installConnectors`),
  );
