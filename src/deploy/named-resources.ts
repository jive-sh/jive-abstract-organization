import { Array, Option, pipe, Predicate, Record, Schema } from "effect";
import { validComputeInstance } from "../shared/compute-instance";

/** The surrounding package allows unrelated keys. Resource declarations must not discard a misspelled field. */
function exact<Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).check(
    Schema.makeFilter((value) => Object.keys(value).every((key) => Object.hasOwn(fields, key))),
  );
}

const PROVIDER_KIND_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESOURCE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESOURCE_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CONNECTOR_REF_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ARGUMENT_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

const UNSAFE_PROPERTY_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const JS_RESERVED_WORDS: ReadonlySet<string> = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);
const RESERVED_SETUP_RESOURCE_ARGS: ReadonlySet<string> = new Set([
  "id",
  "parts",
  "connection",
  "caller",
  "token",
  "ctx",
  "immutableIds",
  "spec",
  "changes",
  "parent",
]);
const RESERVED_SETUP_EXTRA_ARGS: ReadonlySet<string> = new Set(["id", "parts", "connection", "caller", "token", "ctx", "immutableIds", "changes", "parent"]);

const isSafeResourceId = (value: string): boolean => value.trim().length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value);

const isValidArgumentName = (value: string): boolean => ARGUMENT_NAME_PATTERN.test(value) && !UNSAFE_PROPERTY_NAMES.has(value) && !JS_RESERVED_WORDS.has(value);

const ProviderKind = Schema.String.check(Schema.isPattern(PROVIDER_KIND_PATTERN));
const ResourceKey = Schema.String.check(
  Schema.isPattern(RESOURCE_KEY_PATTERN),
  Schema.makeFilter((value) => !UNSAFE_PROPERTY_NAMES.has(value)),
);
const ResourceTypeName = Schema.String.check(
  Schema.isPattern(RESOURCE_TYPE_PATTERN),
  Schema.makeFilter((value) => !UNSAFE_PROPERTY_NAMES.has(value)),
);
const ResourceId = Schema.String.check(Schema.makeFilter(isSafeResourceId));
const ConnectorRef = Schema.String.check(Schema.isPattern(CONNECTOR_REF_PATTERN));

const InlineResourceTarget = exact({
  provider: ProviderKind,
  resourceType: ResourceTypeName,
  id: ResourceId,
  connector: Schema.OptionFromOptionalKey(ConnectorRef),
  parts: Schema.OptionFromOptionalKey(
    Schema.Record(Schema.String, Schema.String).check(
      Schema.makeFilter((record) => Object.keys(record).every((key) => key.length > 0 && !UNSAFE_PROPERTY_NAMES.has(key))),
    ),
  ),
});
export type InlineResourceTarget = typeof InlineResourceTarget.Type;

const SetupResourceTarget = Schema.Union([ResourceKey, InlineResourceTarget]);
export type SetupResourceTarget = typeof SetupResourceTarget.Type;

const SetupResourcesMap = Schema.Record(Schema.String, SetupResourceTarget).check(
  Schema.makeFilter((record) => {
    for (const key of Object.keys(record)) {
      if (!isValidArgumentName(key) || RESERVED_SETUP_RESOURCE_ARGS.has(key)) {
        return `setup.resources key "${key}" is not a valid setup resource argument name`;
      }
    }
    return true;
  }),
);

const SetupArgsMap = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((record) => {
    for (const key of Object.keys(record)) {
      if (!isValidArgumentName(key) || RESERVED_SETUP_EXTRA_ARGS.has(key)) {
        return `setup.args key "${key}" is not a valid setup argument name`;
      }
    }
    return true;
  }),
);

const ResourceSetupConfig = exact({
  resources: Schema.OptionFromOptionalKey(SetupResourcesMap),
  args: Schema.OptionFromOptionalKey(SetupArgsMap),
}).check(
  Schema.makeFilter((setup) => {
    const resources = Option.getOrElse(setup.resources, () => ({}));
    const args = Option.getOrElse(setup.args, () => ({}));
    return Option.match(
      Array.findFirst(Object.keys(args), (key) => Object.hasOwn(resources, key)),
      {
        onNone: () => true,
        onSome: (key) => `setup.args key "${key}" collides with setup.resources.${key}`,
      },
    );
  }),
);
export type ResourceSetupConfig = typeof ResourceSetupConfig.Type;

/**
 * A generic named resource declared in an organization's `package.json` across any `<provider>.<resourceType>`.
 * Optional `connector` binds `<connector>.<connectionId>`; when omitted, deploy/runtime resolves via the organization's
 * default connection for `<provider>`. Optional `setup` wires cross-resource references and extra arguments invoked on
 * deploy via the connector's `setup` operation.
 */
export const OrgNamedResource = exact({
  name: ResourceKey,
  provider: ProviderKind,
  resourceType: ResourceTypeName,
  id: ResourceId,
  connector: Schema.OptionFromOptionalKey(ConnectorRef),
  setup: Schema.OptionFromOptionalKey(ResourceSetupConfig),
});
export type OrgNamedResource = typeof OrgNamedResource.Type;

// Legacy compute named resources and workflow bindings (preserved for backwards compatibility).
/**
 * A workflow's resource, and the immutable id its binding may pin it to, in its system's own form. The manifest checks only
 * that the id is plain text: the resource's connector checks it against what its system answers.
 */
const local = { workflow: Schema.NonEmptyString, resource: Schema.NonEmptyString, immutableId: Schema.OptionFromOptionalKey(ResourceId) };
const target = {
  provider: Schema.Literal("compute"),
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)),
  type: Schema.Literals(["worker", "filesystem"]),
};
const address = { connection: Schema.NonEmptyString, instance: Schema.NonEmptyString };
/**
 * A binding of a connection and instance written out may state the resource's immutable id in its system's own form; the
 * deploy checks it against what the connector answers, where the resource has one (`workflows:bindingImmutableIds`).
 */
export const ResourceBinding = exact({ ...local, ...address });
const isResourceBinding = Schema.is(ResourceBinding);
export const ManifestBinding = Schema.Union([ResourceBinding, exact({ ...local, ...target })]);
export const ComputeNamedResource = exact({
  ...target,
  ...address,
  create: Schema.OptionFromOptionalKey(
    exact({
      sizeGib: Schema.Int.check(Schema.isGreaterThan(0)),
      region: Schema.NonEmptyString,
    }),
  ),
}).check(
  Schema.makeFilter(
    (entry) =>
      /^[A-Za-z][A-Za-z0-9_]*:[^:\s\p{Cc}\p{Cf}]+$/u.test(entry.connection) &&
      (entry.type === "filesystem" || Option.isNone(entry.create)) &&
      validComputeInstance(entry.type, entry.instance),
  ),
);
export type ComputeNamedResource = typeof ComputeNamedResource.Type;

export const NamedResource = Schema.Union([ComputeNamedResource, OrgNamedResource]);
export type NamedResource = typeof NamedResource.Type;

export const isComputeNamedResource = (entry: NamedResource): entry is ComputeNamedResource => "type" in entry && "connection" in entry && "instance" in entry;

export const isOrgNamedResource = (entry: NamedResource): entry is OrgNamedResource => "resourceType" in entry && "id" in entry;

/** A resource another one's setup acts on, as `connectors:runDeploySetup` takes it. */
const DeploySetupLinkedResource = Schema.Struct({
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

/** The argument of `connectors:runDeploySetup`, as JSON: a field a resource lacks is left out. */
export const encodeDeploySetup = Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ resources: Schema.Array(DeploySetupResource) })));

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

/** The argument of `workflows:bindResources`, as JSON: a field a binding lacks is left out. */
export const encodeWorkflowBindings = Schema.encodeEffect(Schema.fromJsonString(WorkflowBindings));

/** The manifest's bindings, all of each workflow's together, in the order the manifest first names each workflow. */
export const bindingsByWorkflow = (bindings: ReadonlyArray<BoundResource>): ReadonlyArray<WorkflowBindings> => {
  const byWorkflow = new Map<string, ReadonlyArray<WorkflowBindings["bindings"][number]>>();
  for (const { workflow, ...binding } of bindings) {
    byWorkflow.set(workflow, [...Option.getOrElse(Option.fromUndefinedOr(byWorkflow.get(workflow)), () => []), binding]);
  }
  return Array.map(Array.fromIterable(byWorkflow), ([workflow, ofWorkflow]) => ({ workflow, bindings: ofWorkflow }));
};

/** The resources of a manifest: each list is empty where the manifest leaves it out. */
export interface ManifestResources {
  readonly namedResources: ReadonlyArray<NamedResource>;
  readonly resources: ReadonlyArray<typeof ManifestBinding.Type>;
}

/** A legacy compute name resolves to exactly one registration. A workflow's local name never publishes a CLI resource. */
const findRegistration = (entries: ReadonlyArray<ComputeNamedResource>, wanted: Pick<ComputeNamedResource, "provider" | "type" | "name">) =>
  Array.findFirst(entries, (entry) => entry.provider === wanted.provider && entry.name === wanted.name && entry.type === wanted.type);

/** The resources an org resource's `setup` names, by argument: none for one that declares no setup, or names none in it. */
const setupResourcesOf = (entry: NamedResource): Readonly<Record<string, SetupResourceTarget>> =>
  isOrgNamedResource(entry)
    ? pipe(
        entry.setup,
        Option.flatMap(({ resources }) => resources),
        Option.getOrElse(() => ({})),
      )
    : {};

/** Collects named resource references made by an org resource's `setup.resources` in declaration order. */
const namedDependenciesOf = (entry: NamedResource): ReadonlyArray<string> => [...new Set(Object.values(setupResourcesOf(entry)).filter(Predicate.isString))];

/** Detects dependency cycles among named resources and returns the first cycle path if one exists. */
const findDependencyCycle = (entries: ReadonlyArray<NamedResource>): Option.Option<ReadonlyArray<string>> => {
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const visited = new Set<string>();

  /** `path` is the chain of names that led here, so a name already on it closes a cycle. */
  const visit = (name: string, path: ReadonlyArray<string>): Option.Option<ReadonlyArray<string>> => {
    if (path.includes(name)) return Option.some([...path.slice(path.indexOf(name)), name]);
    const maybeEntry = Option.fromUndefinedOr(byName.get(name));
    if (visited.has(name) || Option.isNone(maybeEntry)) return Option.none();
    const maybeCycle = Option.firstSomeOf(namedDependenciesOf(maybeEntry.value).map((dependency) => visit(dependency, [...path, name])));
    visited.add(name);
    return maybeCycle;
  };
  return Option.firstSomeOf(entries.map(({ name }) => visit(name, [])));
};

/**
 * Validates manifest resource declarations statically:
 * - No duplicate resource keys across `namedResources`;
 * - Unique legacy compute instances and valid workflow compute bindings;
 * - Every named `setup.resources` reference resolves to a declared resource key;
 * - No dependency cycles across wired resources.
 */
export function consistentResources({ namedResources, resources }: ManifestResources): true | string {
  const names = new Set<string>();
  const computeEntries: Array<ComputeNamedResource> = [];
  const computeInstances = new Set<string>();

  for (const entry of namedResources) {
    if (names.has(entry.name)) {
      return `Duplicate named resource key "${entry.name}".`;
    }
    names.add(entry.name);
    if (isComputeNamedResource(entry)) {
      const instanceKey = JSON.stringify([entry.connection, entry.type, entry.instance]);
      if (computeInstances.has(instanceKey)) {
        return `Duplicate compute resource instance "${entry.connection}" (${entry.type} "${entry.instance}").`;
      }
      computeInstances.add(instanceKey);
      computeEntries.push(entry);
    }
  }

  for (const entry of namedResources) {
    for (const [argName, targetRef] of Object.entries(setupResourcesOf(entry))) {
      if (typeof targetRef === "string" && !names.has(targetRef)) {
        return `Resource "${entry.name}" references unknown resource "${targetRef}" in setup.resources.${argName}.`;
      }
    }
  }

  const maybeCycle = findDependencyCycle(namedResources);
  if (Option.isSome(maybeCycle)) {
    return `Resource wiring contains a dependency cycle: ${maybeCycle.value.join(" -> ")}.`;
  }

  const bound = new Set<string>();
  for (const bindingEntry of resources) {
    const key = JSON.stringify([bindingEntry.workflow, bindingEntry.resource]);
    if (bound.has(key)) return `Duplicate workflow binding for ${bindingEntry.workflow}.${bindingEntry.resource}.`;
    const pinned = Option.isSome(bindingEntry.immutableId);
    if (isResourceBinding(bindingEntry)) {
      if (
        pinned &&
        computeEntries.some((entry) => Option.isSome(entry.create) && entry.connection === bindingEntry.connection && entry.instance === bindingEntry.instance)
      )
        return `Pinned workflow binding ${bindingEntry.workflow}.${bindingEntry.resource} cannot reference a resource with create.`;
    } else {
      const maybeEntry = findRegistration(computeEntries, bindingEntry);
      if (Option.isNone(maybeEntry))
        return `Workflow binding ${bindingEntry.workflow}.${bindingEntry.resource} references unknown compute resource "${bindingEntry.name}".`;
      if (pinned && (maybeEntry.value.type !== "filesystem" || Option.isSome(maybeEntry.value.create))) {
        return `Pinned workflow binding ${bindingEntry.workflow}.${bindingEntry.resource} must reference an existing filesystem without create.`;
      }
    }
    bound.add(key);
  }

  return true;
}

export function resolveBindings({ namedResources, resources }: ManifestResources): ReadonlyArray<BoundResource> {
  const computeEntries = namedResources.filter(isComputeNamedResource);
  return resources.map((bindingEntry) => {
    const { workflow, resource, immutableId } = bindingEntry;
    if (isResourceBinding(bindingEntry)) {
      return {
        workflow,
        resource,
        immutableId,
        provider: Option.none(),
        type: Option.none(),
        connection: bindingEntry.connection,
        instance: bindingEntry.instance,
      };
    }
    const { provider, type } = bindingEntry;
    const { connection, instance } = Option.getOrThrowWith(findRegistration(computeEntries, bindingEntry), () => new Error("Missing named compute resource"));
    return { workflow, resource, immutableId, provider: Option.some(provider), type: Option.some(type), connection, instance };
  });
}

/**
 * Produces the topologically ordered deploy-time `setup` plan for all generic named resources that declare `setup`.
 * Dependencies are placed before dependents while preserving manifest declaration order among independent entries.
 * Returns an empty array when no resource declares `setup`.
 */
export function resolveDeploySetupPlan({ namedResources }: Pick<ManifestResources, "namedResources">): ReadonlyArray<DeploySetupResource> {
  const check = consistentResources({ namedResources, resources: [] });
  if (check !== true) throw new Error(check);

  const byName = new Map(namedResources.map((entry) => [entry.name, entry]));
  const setups = new Map(
    namedResources.flatMap((entry) => (isOrgNamedResource(entry) ? Array.fromOption(entry.setup).map((setup) => [entry.name, { entry, setup }] as const) : [])),
  );
  // A set keeps the order in which each name first joined it.
  const ordered = new Set<string>();
  const visiting = new Set<string>();
  const visit = (name: string): void => {
    if (visiting.has(name)) return;
    visiting.add(name);
    for (const dependency of dependenciesWithSetup(name)) visit(dependency);
    ordered.add(name);
  };
  const dependenciesWithSetup = (name: string): ReadonlyArray<string> =>
    Array.fromOption(Option.fromUndefinedOr(byName.get(name)))
      .flatMap(namedDependenciesOf)
      .filter((dependency) => setups.has(dependency));
  for (const name of setups.keys()) visit(name);

  const resolveLinked = (targetRef: SetupResourceTarget): DeploySetupLinkedResource => {
    if (typeof targetRef !== "string") {
      const { provider, resourceType, id, connector, parts } = targetRef;
      return { provider, resourceType, id, connector, parts };
    }
    const referenced = Option.getOrThrowWith(Option.fromUndefinedOr(byName.get(targetRef)), () => new Error(`Unknown referenced resource "${targetRef}"`));
    if (isOrgNamedResource(referenced)) {
      const { provider, resourceType, id, connector } = referenced;
      return { provider, resourceType, id, connector, parts: Option.none() };
    }
    const { provider, type, instance, connection } = referenced;
    return { provider, resourceType: type, id: instance, connector: Option.some(connection), parts: Option.none() };
  };

  return Array.getSomes([...ordered].map((name) => Option.fromUndefinedOr(setups.get(name)))).map(({ entry, setup }) => ({
    name: entry.name,
    provider: entry.provider,
    resourceType: entry.resourceType,
    id: entry.id,
    connector: entry.connector,
    dependsOn: dependenciesWithSetup(entry.name),
    setup: {
      resources: Record.map(
        Option.getOrElse(setup.resources, () => ({})),
        resolveLinked,
      ),
      args: Option.getOrElse(setup.args, () => ({})),
    },
  }));
}
