import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { Option, Predicate } from "effect";
import { componentFunction, findComponentFunction, type ComponentFunction } from "./component-function";
import type { ConnectionAddress } from "./inventory";

/**
 * The modules of a connector component a caller never reaches through a call: the connection's own functions
 * (connecting, disconnecting, opening) and the sign-in's. Every other public function of a connector is a
 * resource type's, which takes the `connection` and `organization` this server supplies after authorizing the caller
 * in organization code.
 */
const CONNECTION_MODULES = ["connection", "deviceSignIn", "passkeyReference"];

const NAME = /^[A-Za-z][A-Za-z0-9]{0,60}$/;

/** The arguments a connector's function is given by this server, never by the caller. */
const SERVER_ARGUMENTS = ["connection", "organization", "caller"];

export type ResourceFunction =
  | { readonly status: "refused"; readonly reason: string }
  | {
      readonly status: "callable";
      readonly address: ConnectionAddress;
      readonly reference: ComponentFunction<"action">;
      readonly args: Readonly<Record<string, unknown>>;
    };

/**
 * The connector function a call names on one of the organization's connections, with the caller's own arguments, or why
 * no caller may call it: a connection's or sign-in's function, `setup` (which runs only through organization deploy
 * setup), a name that isn't one, or arguments that name the connection or the caller (this server names both). Every
 * caller of a connector (a CI-gate job, a person, a workflow's run) is held to this one rule.
 */
export const resourceFunctionOf = async (input: {
  /** The connection the call is on, read only once the call's own names and arguments pass: none for none of the organization's. */
  readonly findAddress: () => Promise<Option.Option<ConnectionAddress>>;
  readonly components: Readonly<Record<string, object>>;
  readonly module: string;
  readonly function: string;
  /** The caller's own arguments, or nothing for a call without any. */
  readonly args: unknown;
}): Promise<ResourceFunction> => {
  const refused = (reason: string) => ({ status: "refused" as const, reason });
  const named = `${input.module}.${input.function}`;
  if (!NAME.test(input.module) || !NAME.test(input.function) || CONNECTION_MODULES.includes(input.module))
    return refused(`${named} is not a resource function a caller may call`);
  if (input.function === "setup") return refused("setup runs only through organization deploy setup.");
  const own = Option.getOrElse(Option.fromNullishOr(input.args), () => ({}));
  if (!Predicate.isObject(own) || SERVER_ARGUMENTS.some((name) => Predicate.hasProperty(own, name))) {
    return refused("a call's arguments are an object, and never name the connection, organization, or caller: this server does");
  }
  const maybeAddress = await input.findAddress();
  if (Option.isNone(maybeAddress)) return refused("that is no connection of this organization's");
  const address = maybeAddress.value;
  const maybeReference = findComponentFunction<"action">(input.components, { mount: address.connector.mount, module: input.module, name: input.function });
  if (Option.isNone(maybeReference)) return refused(`${named} is not a resource function a caller may call`);
  return { status: "callable", address, reference: maybeReference.value, args: own };
};

/** Invokes a connector resource function using the Convex execution mode declared in its schema (`action`, `mutation`, or `query`). */
export const invokeResourceFunction = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runAction" | "runMutation" | "runQuery">,
  components: Readonly<Record<string, object>>,
  input: {
    readonly mount: string;
    readonly module: string;
    readonly function: string;
    readonly execution: "action" | "mutation" | "query";
    readonly args: Readonly<Record<string, unknown>>;
  },
): Promise<unknown> => {
  const at = { mount: input.mount, module: input.module, name: input.function };
  switch (input.execution) {
    case "query":
      return await ctx.runQuery(componentFunction<"query">(components, at), { ...input.args });
    case "mutation":
      return await ctx.runMutation(componentFunction<"mutation">(components, at), { ...input.args });
    case "action":
      return await ctx.runAction(componentFunction<"action">(components, at), { ...input.args });
  }
};
