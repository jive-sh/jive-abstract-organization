import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { Option } from "effect";
import { findComponentFunction } from "./component-function";
import type { ConnectionAddress } from "./inventory";

/** One permission on one resource of a connector's type. */
export interface ScopedGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}

/** Runs one or more component actions under a fresh ephemeral holder granted scoped permissions, always revoking in `finally`. */
export const withScopedGrants = async <A>(
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runMutation">,
  input: {
    readonly organization: string;
    readonly components: Readonly<Record<string, object>>;
    readonly connection: ConnectionAddress;
    readonly holderPrefix: string;
    readonly grants: ReadonlyArray<ScopedGrant>;
  },
  run: (caller: { readonly organization: string; readonly holder: string }) => Promise<A>,
): Promise<A> => {
  const { organization, connection } = input;
  const holder = `${input.holderPrefix}:${crypto.randomUUID()}`;
  const maybeAllow = findComponentFunction<"mutation">(input.components, { mount: connection.connector.mount, module: "connection", name: "allow" });
  const allowOnly = async (grants: ReadonlyArray<ScopedGrant>) => {
    if (Option.isSome(maybeAllow)) {
      await ctx.runMutation(maybeAllow.value, { organization, connection: connection.componentConnection, holder, grants });
    }
  };
  await allowOnly(input.grants);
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

/** Runs one component action under a fresh single-call holder granted one permission on one resource, always revoking in `finally`. */
export const withSingleGrant = async <A>(
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runMutation">,
  input: {
    readonly organization: string;
    readonly components: Readonly<Record<string, object>>;
    readonly connection: ConnectionAddress;
    readonly holderPrefix: string;
    readonly grant: ScopedGrant;
  },
  run: (caller: { readonly organization: string; readonly holder: string }) => Promise<A>,
): Promise<A> =>
  await withScopedGrants(
    ctx,
    {
      organization: input.organization,
      components: input.components,
      connection: input.connection,
      holderPrefix: input.holderPrefix,
      grants: [input.grant],
    },
    run,
  );
