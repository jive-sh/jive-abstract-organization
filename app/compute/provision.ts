import { internalActionGeneric, type ActionBuilder, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Option, Record, Result, Schema } from "effect";
import { compute } from "jive-resource-provider-compute";
import { validComputeInstance } from "../../src/shared/compute-instance";
import { sourceRepositoryOf } from "../../src/shared/source-repository";
import { componentFunction } from "../connectors/component-function";
import type { ConnectorInventory } from "../connectors/inventory";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

/** What a compute connector answers to a filesystem's `get` and `create`, where there is one. */
const WithFilesystem = Schema.Struct({
  resource: Schema.Struct({ id: Schema.String, region: Schema.String, sizeGib: Schema.Number, state: Schema.String }),
});
const isMissing = Schema.is(Schema.Struct({ status: Schema.Literal("missing") }));
/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/** Deploy can use only the source repository's existing grants. Provisioning never replaces a grant or resizes a share. */
export const provisionResource = (organization: string, inventory: ConnectorInventory, components: Readonly<Record<string, object>>) => {
  const { filesystem: type } = compute.resourceTypes;
  return internalAction({
    args: { organization: v.string(), repository: v.string(), connection: v.string(), instance: v.string(), sizeGib: v.number(), region: v.string() },
    returns: v.null(),
    handler: async (ctx, args) => {
      const { connection, instance, sizeGib, region } = args;
      const source = sourceRepositoryOf(process.env);
      const maybeAddress = inventory.findAddress(connection);
      if (
        args.organization !== organization ||
        Result.isFailure(source) ||
        source.success.immutableId !== args.repository ||
        Option.isNone(maybeAddress) ||
        !validComputeInstance("filesystem", instance) ||
        !Number.isSafeInteger(sizeGib) ||
        sizeGib <= 0 ||
        region.trim() === ""
      )
        throw new Error("Invalid organization filesystem binding");
      const { mount, permissions } = Option.getOrThrowWith(
        await inventory.findComputeConnection(ctx, connection, "filesystem"),
        () => new Error("Filesystem unavailable on this connection"),
      );
      const filesystems = (name: "get" | "create") => componentFunction<"action">(components, { mount, module: "filesystems", name });
      const access = { connection: maybeAddress.value.componentConnection, caller: { organization, holder: `repository:${source.success.immutableId}` } };
      if (!permissions.includes(type.requires.get)) throw new Error("The connector cannot look up this filesystem");

      const create = async (): Promise<unknown> => {
        const { parts } = Option.getOrThrow(type.id.parseId(instance));
        const spec = { ...Option.getOrThrow(Option.all({ pool: Record.get(parts, "pool"), name: Record.get(parts, "name") })), sizeGib, region };
        if (
          !permissions.includes(type.requires.create) ||
          type.createdIn.id !== type.id ||
          !Option.exists(type.createdIn.readId(spec), ({ id }) => id === instance)
        ) {
          throw new Error("The connector does not support creating this filesystem");
        }
        return await ctx.runAction(filesystems("create"), { ...access, spec });
      };
      const current = await ctx.runAction(filesystems("get"), { ...access, id: instance });
      const maybeConfirmed = Option.filter(
        Schema.decodeUnknownOption(WithFilesystem)(isMissing(current) ? await create() : current),
        ({ resource }) => resource.id === instance && resource.region === region && resource.sizeGib === sizeGib,
      );
      if (Option.isNone(maybeConfirmed)) throw new Error("The connector did not confirm the declared filesystem and its size and region");
      if (maybeConfirmed.value.resource.state !== "ready") throw new Error("The filesystem is still being created. Retry deployment once it is ready.");
      return answerNull();
    },
  });
};
