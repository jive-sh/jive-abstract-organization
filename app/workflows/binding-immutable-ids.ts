import {
  installedWorkflowsOf,
  WorkflowDeclarations,
  type OrganizationWorkflow,
  type ResourceDeclaration,
  type WorkerModelResources,
} from "@jive-sh/workflow-platform";
import { internalActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, pipe, Record, Result, Schema } from "effect";
import { resolveConnectorImmutableId } from "../connectors/authorization";
import { findComponentFunction } from "../connectors/component-function";
import { ConnectorInventory, type InstalledConnector } from "../connectors/inventory";
import { ORGANIZATION_PROVIDERS, pinnedPermissionsOf, requiresImmutableId } from "./resource-call";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

/** One binding the manifest makes, as `workflows:bindResource` takes it. */
const manifestBinding = v.object({
  workflow: v.string(),
  resource: v.string(),
  connection: v.string(),
  instance: v.string(),
  immutableId: v.optional(v.string()),
});
type ManifestBinding = Infer<typeof manifestBinding>;

/**
 * What the deploy binds a manifest binding with, with the provider the workflow declares the resource of. `read`: the
 * immutable id its connector answers. `given`: what the manifest says, since its resource type has no immutable id to
 * read (`requiresImmutableId` is false) and its provider pins none of the permissions it declares. `undeclared`: the
 * workflow declares no such resource, which `bindResource` refuses. `refused`: why the deploy can't bind it.
 */
export const bindingImmutableIdValidator = v.union(
  v.object({ workflow: v.string(), resource: v.string(), status: v.literal("read"), provider: v.string(), immutableId: v.string() }),
  v.object({ workflow: v.string(), resource: v.string(), status: v.literal("given"), provider: v.string() }),
  v.object({ workflow: v.string(), resource: v.string(), status: v.literal("undeclared") }),
  v.object({ workflow: v.string(), resource: v.string(), status: v.literal("refused"), reason: v.string() }),
);
export type BindingImmutableId = Infer<typeof bindingImmutableIdValidator>;

/** What a connector's `get` answers that the deploy reads. */
const Answer = Schema.Struct({ status: Schema.String });
const Found = Schema.Struct({ status: Schema.Literal("found"), resource: Schema.Struct({ immutableId: Schema.String }) });
const Refused = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });

/** What the deploy reads of a provider's resource type to read a resource's immutable id from its connector. */
interface ReadableResourceType {
  readonly module: string;
  readonly requires: { readonly get: string };
  readonly resource: { readonly fields: Readonly<Record<string, unknown>> };
}
const PROVIDERS: ReadonlyArray<{ readonly kind: string; readonly resourceTypes: Readonly<Record<string, ReadableResourceType>> }> = ORGANIZATION_PROVIDERS;

/** The declared type, where its resource has an immutable id: the type whose connector's `get` the deploy reads. */
const findTypeWithImmutableId = (declared: ResourceDeclaration): Option.Option<ReadableResourceType> =>
  pipe(
    Array.findFirst(PROVIDERS, ({ kind }) => kind === declared.provider),
    Option.flatMap(({ resourceTypes }) => Record.get(resourceTypes, declared.type)),
    Option.filter(({ resource }) => Object.hasOwn(resource.fields, "immutableId")),
  );

const isPlainId = (value: string): boolean => value.trim().length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value);

/**
 * The internal action a deploy runs before it binds anything (`workflows:bindingImmutableIds`). For each manifest binding
 * whose resource type requires an immutable id (`requiresImmutableId`) or whose provider pins a permission the workflow
 * declares, it resolves the immutable id directly from the resource's connector (`resolve` with `get` fallback, zero
 * connector grants or `caller`). An id the manifest states must be the one the connector answers. A connector's error
 * text never leaves, since it can repeat what the connector was given.
 */
export const bindingImmutableIdsFunction = (input: {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
  readonly workerModelResources: WorkerModelResources;
}) => {
  const { organization, installed, components } = input;
  const inventory = new ConnectorInventory({ organization, installed, components });

  const readImmutableId = async (
    ctx: GenericActionCtx<GenericDataModel>,
    binding: ManifestBinding,
    declared: ResourceDeclaration,
    type: ReadableResourceType,
  ): Promise<Result.Result<string, string>> => {
    const { connection, instance } = binding;
    const maybeAddress = inventory.findAddress(connection);
    if (Option.isNone(maybeAddress) || Option.isNone(await inventory.findConnection(ctx, connection))) {
      return Result.fail(`its connection ${connection} is not one of the organization's connections`);
    }
    const address = maybeAddress.value;
    const { system } = address.connector.identity;
    const dynamicResolved = await resolveConnectorImmutableId(ctx, components, {
      mount: address.connector.mount,
      module: type.module,
      connection: address.componentConnection,
      organization,
      name: instance,
    });
    switch (dynamicResolved.status) {
      case "resolved":
        return Result.succeed(dynamicResolved.immutableId);
      case "not_found":
        return Result.fail(`${system} has no ${declared.type} ${instance}`);
      case "refused":
        return Result.fail(
          dynamicResolved.reason.trim().length > 0
            ? `${system} refused to resolve ${instance}: ${dynamicResolved.reason}`
            : `${system} refused to resolve ${instance}`,
        );
      case "unsupported":
        break;
    }
    const maybeGet = findComponentFunction<"action">(components, { mount: address.connector.mount, module: type.module, name: "get" });
    if (Option.isNone(maybeGet)) return Result.fail(`${system} has no ${type.module}:get to read the immutable id of ${instance}`);
    const get = maybeGet.value;
    try {
      const answer = await ctx.runAction(get, { connection: address.componentConnection, organization, id: instance });
      const maybeStatus = Option.map(Schema.decodeUnknownOption(Answer)(answer), ({ status }) => status);
      if (Option.contains(maybeStatus, "missing")) return Result.fail(`${system} has no ${declared.type} ${instance}`);
      if (Option.contains(maybeStatus, "refused")) {
        return Result.fail(
          Option.match(Schema.decodeUnknownOption(Refused)(answer), {
            onNone: () => `${system} refused to read ${instance}`,
            onSome: ({ reason }) => `${system} refused to read ${instance}: ${reason}`,
          }),
        );
      }
      return pipe(
        Schema.decodeUnknownOption(Found)(answer),
        Option.map(({ resource }) => resource.immutableId),
        Option.filter(isPlainId),
        Result.fromOption(() => `${system} answered no immutable id for ${instance}`),
      );
    } catch {
      return Result.fail(`reading ${instance} through ${type.module}:get on ${system} failed`);
    }
  };

  /** What one manifest binding is bound with, or why it can't be. */
  const answerFor = async (
    ctx: GenericActionCtx<GenericDataModel>,
    declarations: WorkflowDeclarations,
    binding: ManifestBinding,
  ): Promise<BindingImmutableId> => {
    const { workflow, resource } = binding;
    const maybeDeclared = declarations.findResource(workflow, resource);
    if (Option.isNone(maybeDeclared)) return { workflow, resource, status: "undeclared" };
    const declared = maybeDeclared.value;
    const maybeType = Option.filter(findTypeWithImmutableId(declared), () => requiresImmutableId(declared) || pinnedPermissionsOf(declared).length > 0);
    if (Option.isNone(maybeType)) return { workflow, resource, status: "given", provider: declared.provider };
    const read = await readImmutableId(ctx, binding, declared, maybeType.value);
    if (Result.isFailure(read)) return { workflow, resource, status: "refused", reason: read.failure };
    const immutableId = read.success;
    const maybeGiven = Option.filter(Option.fromUndefinedOr(binding.immutableId), (given) => given !== immutableId);
    if (Option.isSome(maybeGiven)) {
      return { workflow, resource, status: "refused", reason: `the manifest pins it to ${maybeGiven.value}, and its connector answers ${immutableId}` };
    }
    return { workflow, resource, status: "read", provider: declared.provider, immutableId };
  };

  return internalAction({
    args: { bindings: v.array(manifestBinding) },
    returns: v.array(bindingImmutableIdValidator),
    handler: async (ctx, { bindings }) => {
      const declarations = new WorkflowDeclarations(installedWorkflowsOf({ workflows: input.workflows, components }).byName, input.workerModelResources);
      const answers: Array<BindingImmutableId> = [];
      for (const binding of bindings) answers.push(await answerFor(ctx, declarations, binding));
      return answers;
    },
  });
};
