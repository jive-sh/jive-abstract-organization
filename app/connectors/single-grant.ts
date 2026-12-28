import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { Option } from "effect";
import { findComponentFunction } from "./component-function";
import type { ConnectionAddress } from "./inventory";

/** One permission on one resource of a connector's type. */
interface SingleGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

/** Runs one component action under a fresh single-call holder granted one permission on one resource, always revoking in `finally`. */
export const withSingleGrant = async <A>(
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runMutation">,
  input: {
    readonly organization: string;
    readonly components: Readonly<Record<string, object>>;
    readonly connection: ConnectionAddress;
    readonly holderPrefix: string;
    readonly grant: SingleGrant;
  },
  run: (caller: { readonly organization: string; readonly holder: string }) => Promise<A>,
): Promise<A> => {
  const { organization, connection } = input;
  const holder = `${input.holderPrefix}:${crypto.randomUUID()}`;
  const maybeAllow = findComponentFunction<"mutation">(input.components, { mount: connection.connector.mount, module: "connection", name: "allow" });
  const allowOnly = async (grants: ReadonlyArray<SingleGrant>) => {
    if (Option.isSome(maybeAllow)) {
      await ctx.runMutation(maybeAllow.value, { organization, connection: connection.componentConnection, holder, grants });
    }
  };
  await allowOnly([input.grant]);
  try {
    return await run({ organization, holder });
  } finally {
    try {
      await allowOnly([]);
    } catch {
      // The holder's name is used by nothing else, so a grant left behind is never used, and the outcome stands.
    }
  }
};
