import { Option, Predicate, Record } from "effect"
import { findComponentFunction, type ComponentFunction } from "./component-function"
import type { ConnectionAddress } from "./inventory"
import { CI_NPM_PROVISION_PATH } from "./npm-provision"

/**
 * The modules of a connector component a caller never reaches through a call: the connection's own functions
 * (connecting, granting, disconnecting, opening) and the sign-in's. Every other public function of a connector is a
 * resource type's, which takes the `caller` this server names and checks that caller's grant before it opens anything.
 */
const CONNECTION_MODULES = ["connection", "deviceSignIn", "passkeyReference"]

const NAME = /^[A-Za-z][A-Za-z0-9]{0,60}$/

/** The arguments a connector's function is given by this server, never by the caller. */
const SERVER_ARGUMENTS = ["connection", "caller"]

export type ResourceFunction =
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "callable"; readonly address: ConnectionAddress; readonly reference: ComponentFunction<"action">; readonly args: Readonly<Record<string, unknown>> }

/**
 * The connector function a call names on one of the organization's connections, with the caller's own arguments, or why
 * no caller may call it: a connection's or sign-in's function, a name that isn't one, arguments that name the connection
 * or the caller (this server names both), and the operations whose own routes bind them to a repository. Every caller of
 * a connector (a CI-gate job, a person, a workflow's run) is held to this one rule.
 */
export const resourceFunctionOf = async (input: {
  /** The connection the call is on, read only once the call's own names and arguments pass: none for none of the organization's. */
  readonly findAddress: () => Promise<Option.Option<ConnectionAddress>>
  readonly components: Readonly<Record<string, object>>
  readonly module: string
  readonly function: string
  /** The caller's own arguments, or nothing for a call without any. */
  readonly args: unknown
}): Promise<ResourceFunction> => {
  const refused = (reason: string) => ({ status: "refused" as const, reason })
  const named = `${input.module}.${input.function}`
  if (!NAME.test(input.module) || !NAME.test(input.function) || CONNECTION_MODULES.includes(input.module)) return refused(`${named} is not a resource function a caller may call`)
  if (input.module === "sites" && (input.function === "publish" || input.function === "publication")) {
    return refused(`Use /ci/pages/${input.function} for repository-bound Pages operations.`)
  }
  const own = Option.getOrElse(Option.fromNullishOr(input.args), () => ({}))
  if (!Predicate.isObject(own) || SERVER_ARGUMENTS.some((name) => Predicate.hasProperty(own, name))) {
    return refused("a call's arguments are an object, and never name the connection or the caller: this server does")
  }
  const maybeAddress = await input.findAddress()
  if (Option.isNone(maybeAddress)) return refused("that is no connection of this organization's")
  const address = maybeAddress.value
  const changesPublishers = Option.exists(Record.get(own, "changes"), (changes) => Predicate.isObject(changes) && Object.hasOwn(changes, "publishers"))
  if (address.connector.identity.system === "npm" && input.module === "packages" &&
    (input.function === "create" || input.function === "update" && changesPublishers)) {
    return refused(`Use ${CI_NPM_PROVISION_PATH} for repository-bound npm publishers.`)
  }
  const maybeReference = findComponentFunction<"action">(input.components, { mount: address.connector.mount, module: input.module, name: input.function })
  if (Option.isNone(maybeReference)) return refused(`${named} is not a resource function a caller may call`)
  return { status: "callable", address, reference: maybeReference.value, args: own }
}
