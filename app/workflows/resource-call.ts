import type { BoundResource } from "@jive-sh/workflow-platform";
import { Array, Option, Predicate, Record } from "effect";
import { isSafeId, type ProviderDefinition, type ResourceTypeDefinition } from "jive-abstract-connector";
import { classifier } from "jive-resource-provider-classifier";
import { compute } from "jive-resource-provider-compute";
import { gitHost } from "jive-resource-provider-git-host";
import { objectStore } from "jive-resource-provider-object-store";
import { skillFiles } from "jive-resource-provider-skill-files";

const PROVIDERS: ReadonlyArray<ProviderDefinition> = [classifier, compute, gitHost, objectStore, skillFiles];
/** The providers whose operations take data only: a bucket key and a library path are children of the bound id. */
const WITHOUT_IDS = [classifier, objectStore, skillFiles].map(({ kind }): string => kind);

const typesOf = (provider: string): Readonly<Record<string, ResourceTypeDefinition>> =>
  Option.getOrElse(
    Option.map(
      Array.findFirst(PROVIDERS, ({ kind }) => kind === provider),
      ({ resourceTypes }) => resourceTypes,
    ),
    () => ({}),
  );

/** Git host names are case insensitive. Preserve the stored spelling on legacy rows until their next bind. */
export const canonicalBindingId = (declared: { readonly provider: string; readonly type: string }, instance: string): string => {
  if (declared.provider !== gitHost.kind) return instance;
  const maybeId = Option.flatMap(Record.get(typesOf(declared.provider), declared.type), (type) => type.id.parseId(instance));
  return Option.match(maybeId, { onNone: () => instance, onSome: ({ id }) => id });
};

type Arguments = Readonly<Record<string, unknown>>;

/** What a run asks of a resource it is bound to. */
export interface BoundCall {
  readonly binding: BoundResource;
  readonly permissions: ReadonlyArray<string>;
  readonly module: string;
  readonly operation: string;
  readonly args: Arguments;
  /** The instance of the model the run took, for a call to generate, and which model that is where its step names it. */
  readonly maybeModelInstance: Option.Option<string>;
  readonly maybeModel: Option.Option<string>;
}

/** The arguments of a call on a resource type's own instance, by the provider's mapping from operations to permissions. */
const findOwnArguments = ({ binding, permissions, operation, args }: BoundCall, type: ResourceTypeDefinition): Option.Option<Arguments> => {
  const maybeParsed = Option.filter(type.id.parseId(binding.instance), isSafeId);
  if (Option.isNone(maybeParsed)) return Option.none();
  const parsed = maybeParsed.value;
  const { id } = parsed;
  const isBound = (named: { readonly id: string }): boolean => named.id === id;
  const isSameInstance = (value: unknown): boolean => Predicate.isString(value) && Option.exists(type.id.parseId(value), isBound);
  const permits = (permission: string): boolean => type.permissions.includes(permission) && permissions.includes(permission);
  if (Option.exists(Option.fromUndefinedOr(args["id"]), (named) => !isSameInstance(named))) return Option.none();

  if (operation === "create" || operation === "update" || operation === "remove" || operation === "get") {
    if (!permits(type.requires[operation]) || Record.has(type.operations, operation)) return Option.none();
    if (operation === "create") {
      const { spec } = args;
      return type.createdIn.id === type.id && Predicate.isObject(spec) && Option.exists(type.createdIn.readId(spec), isBound)
        ? Option.some({ spec })
        : Option.none();
    }
    if (operation === "update") {
      const { changes } = args;
      if (!Predicate.isObject(changes)) return Option.none();
      const after = type.idAfterChanges(parsed, changes);
      return after === "unchanged" || Option.exists(after, isBound) ? Option.some({ id, changes }) : Option.none();
    }
    return Object.keys(args).every((key) => key === "id") ? Option.some({ id }) : Option.none();
  }

  return Option.map(
    Option.filter(
      Record.get(type.operations, operation),
      (custom) =>
        permits(custom.requires) &&
        Object.keys(args).every((key) => key === "id" || Object.hasOwn(custom.args, key)) &&
        custom.idArguments.every((other) =>
          Option.getOrElse(
            Option.map(Record.get(args, other.argument), (value) => other.resourceType === binding.type && isSameInstance(value) && permits(other.permission)),
            () => true,
          ),
        ),
    ),
    () => ({ ...args, id }),
  );
};

/**
 * The arguments a run's call goes to the connector with: its own, on the bound instance and nothing else. None for a call
 * that reaches outside the binding. The provider owns the mapping from operations to grants, and the worker supplies only
 * operation data.
 */
export const findBoundArguments = (call: BoundCall): Option.Option<Arguments> => {
  const { binding, permissions, module, operation, args, maybeModelInstance, maybeModel } = call;
  const { instance, provider, type } = binding;
  if (instance === "" || instance === "*" || Object.hasOwn(Object.prototype, operation)) return Option.none();
  if (Option.isSome(maybeModelInstance)) {
    if (Option.exists(maybeModel, (model) => args["model"] !== model || Object.hasOwn(args, "id"))) return Option.none();
    return provider === "agentic" &&
      type === "generative-inference" &&
      maybeModelInstance.value === instance &&
      module === "inference" &&
      operation === "generate" &&
      permissions.includes("generate")
      ? Option.some({ ...args, id: instance })
      : Option.none();
  }
  const isItsClassification = (model: string): boolean =>
    provider === "classifier" && type === "classifier" && instance === model && module === "classifiers" && operation === "classify";
  if (Option.exists(maybeModel, (model) => !isItsClassification(model))) return Option.none();
  if (WITHOUT_IDS.includes(provider) && Object.hasOwn(args, "id")) return Option.none();
  if (operation === "list") return Option.none(); // A list needs an all-instances grant.
  const types = typesOf(provider);
  const isOnlyTypeOfModule = Object.values(types).filter((one) => one.module === module).length === 1;
  return Option.flatMap(
    Option.filter(Record.get(types, type), (one) => one.module === module && isOnlyTypeOfModule),
    (one) => findOwnArguments(call, one),
  );
};
