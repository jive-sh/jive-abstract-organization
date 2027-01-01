import { Array, Option, Result, Schema } from "effect";

/** A resource another one's setup acts on, as `connectors:runDeploySetup` takes it. */
export const DeploySetupLinkedResource = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
  id: Schema.String,
  connector: Schema.OptionFromOptionalKey(Schema.String),
  parts: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type DeploySetupLinkedResource = typeof DeploySetupLinkedResource.Type;

/** One resource whose setup the deploy runs, as `connectors:runDeploySetup` takes it. */
export const DeploySetupResource = Schema.Struct({
  name: Schema.String,
  provider: Schema.String,
  resourceType: Schema.String,
  id: Schema.String,
  connector: Schema.OptionFromOptionalKey(Schema.String),
  dependsOn: Schema.Array(Schema.String),
  setup: Schema.Struct({
    resources: Schema.Record(Schema.String, DeploySetupLinkedResource),
    args: Schema.Record(Schema.String, Schema.Unknown),
  }),
});
export type DeploySetupResource = typeof DeploySetupResource.Type;

/** One of a workflow's resources and the connection and instance it is bound to, as `workflows:bindResources` takes each. */
const resourceBinding = {
  resource: Schema.String,
  immutableId: Schema.OptionFromOptionalKey(Schema.String),
  /** The kind of resource, for a binding the manifest makes by a compute resource's name. */
  provider: Schema.OptionFromOptionalKey(Schema.String),
  type: Schema.OptionFromOptionalKey(Schema.String),
  connection: Schema.String,
  instance: Schema.String,
};

/** One workflow resource and the connection and instance it is bound to. */
export const BoundResource = Schema.Struct({ workflow: Schema.String, ...resourceBinding });
export type BoundResource = typeof BoundResource.Type;

/** Every binding the manifest makes of one workflow, which the deploy binds together in one `workflows:bindResources` call. */
export const WorkflowBindings = Schema.Struct({ workflow: Schema.String, bindings: Schema.Array(Schema.Struct(resourceBinding)) });
export type WorkflowBindings = typeof WorkflowBindings.Type;

/** A workflow's resource the manifest binds by name to a named resource that declares `setup`. */
export const SetupBindingSchema = Schema.Struct({
  workflow: Schema.String,
  resource: Schema.String,
  /** The named resource, whose `connectors:runDeploySetup` result is reported under this name. */
  name: Schema.String,
});
export type SetupBinding = typeof SetupBindingSchema.Type;

/** The manifest's bindings, all of each workflow's together, in the order the manifest first names each workflow. */
export const bindingsByWorkflow = (bindings: ReadonlyArray<BoundResource>): ReadonlyArray<WorkflowBindings> => {
  const byWorkflow = new Map<string, ReadonlyArray<WorkflowBindings["bindings"][number]>>();
  for (const { workflow, ...binding } of bindings) {
    byWorkflow.set(workflow, [...Option.getOrElse(Option.fromUndefinedOr(byWorkflow.get(workflow)), () => []), binding]);
  }
  return Array.map(Array.fromIterable(byWorkflow), ([workflow, ofWorkflow]) => ({ workflow, bindings: ofWorkflow }));
};

/** What one entry of `connectors:runDeploySetup` answers. */
export const DeploySetupItemResultSchema = Schema.Union([
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("ready"),
    /** The immutable id of the resource the setup acted on, where it named one. */
    immutableId: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("inProgress"),
    retryAfterSeconds: Schema.Number,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("personNeeded"),
    reason: Schema.String,
    url: Schema.String,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("passkeyApproval"),
    reason: Schema.String,
    url: Schema.String,
    rpId: Schema.String,
    passkeyId: Schema.OptionFromOptionalKey(Schema.String),
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("refused"),
    reason: Schema.String,
  }),
  Schema.Struct({
    name: Schema.String,
    provider: Schema.String,
    resourceType: Schema.String,
    id: Schema.String,
    status: Schema.Literal("skipped"),
    reason: Schema.String,
  }),
]);
export type DeploySetupItemResult = typeof DeploySetupItemResultSchema.Type;

/** What `connectors:runDeploySetup` answers as a decoded struct. */
export const DeploySetupReportStructSchema = Schema.Struct({
  status: Schema.Literals(["ready", "attention", "refused"]),
  results: Schema.Array(DeploySetupItemResultSchema),
});

/** What `workflows:bindingImmutableIds` answers per binding. */
export const BindingImmutableIdAnswerSchema = Schema.Union([
  Schema.Struct({
    workflow: Schema.String,
    resource: Schema.String,
    status: Schema.Literal("read"),
    provider: Schema.String,
    immutableId: Schema.String,
  }),
  Schema.Struct({ workflow: Schema.String, resource: Schema.String, status: Schema.Literal("given"), provider: Schema.String }),
  Schema.Struct({ workflow: Schema.String, resource: Schema.String, status: Schema.Literal("undeclared") }),
  Schema.Struct({ workflow: Schema.String, resource: Schema.String, status: Schema.Literal("refused"), reason: Schema.String }),
]);
export const BindingImmutableIdsStructSchema = Schema.Array(BindingImmutableIdAnswerSchema);

/**
 * The manifest's bindings, each one made by name to a resource the deploy set up pinned to the immutable id its setup
 * answered, so the binding holds the resource the deploy made and never one that later takes its name. A setup that
 * answered `ready` without an immutable id leaves its bindings as the manifest gives them. Fails, naming each binding,
 * where such a resource's setup hasn't finished: it has no immutable id yet to pin a binding to.
 */
export const pinToSetUpResources = (input: {
  readonly bindings: ReadonlyArray<BoundResource>;
  readonly setupBindings: ReadonlyArray<SetupBinding>;
  readonly results: ReadonlyArray<DeploySetupItemResult>;
}): Result.Result<ReadonlyArray<BoundResource>, string> => {
  const keyOf = ({ workflow, resource }: { readonly workflow: string; readonly resource: string }): string => JSON.stringify([workflow, resource]);
  const resultsByName = new Map(input.results.map((result) => [result.name, result]));
  const immutableIds = new Map<string, string>();
  const unfinished: Array<string> = [];
  for (const setupBinding of input.setupBindings) {
    const { name } = setupBinding;
    const what = `${setupBinding.workflow}.${setupBinding.resource}: ${name}`;
    const maybeResult = Option.fromUndefinedOr(resultsByName.get(name));
    if (Option.isNone(maybeResult)) {
      unfinished.push(`${what} was not set up`);
      continue;
    }
    const result = maybeResult.value;
    switch (result.status) {
      case "ready":
        if (Option.isSome(result.immutableId)) immutableIds.set(keyOf(setupBinding), result.immutableId.value);
        break;
      case "inProgress":
        unfinished.push(`${what} is still being set up; deploy again after ${result.retryAfterSeconds}s`);
        break;
      case "personNeeded":
      case "passkeyApproval":
        unfinished.push(`${what} waits for a person: ${result.reason} (${result.url})`);
        break;
      case "refused":
      case "skipped":
        unfinished.push(`${what} was not set up: ${result.reason}`);
        break;
    }
  }
  if (unfinished.length > 0) {
    return Result.fail(
      `The deploy binds and registers nothing, since these bindings name resources whose setup hasn't finished, which have no immutable id yet to pin them to: ${unfinished.join("; ")}`,
    );
  }
  return Result.succeed(
    input.bindings.map((binding) =>
      Option.match(Option.fromUndefinedOr(immutableIds.get(keyOf(binding))), {
        onNone: () => binding,
        onSome: (immutableId) => ({ ...binding, immutableId: Option.some(immutableId) }),
      }),
    ),
  );
};
