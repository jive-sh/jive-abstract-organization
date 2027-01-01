import { Array, Effect, Option, pipe, Predicate, Record, Result, Schema } from "effect";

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
 * A named resource declared in an organization's `package.json`, of any `<provider>.<resourceType>`. Optional `connector`
 * binds `<connector>.<connectionId>`; when omitted, deploy setup resolves the organization's default connection for
 * `<provider>`. Optional `setup` wires cross-resource references and extra arguments invoked on deploy via the
 * connector's `setup` operation. A workflow binds one by its name (`{ workflow, resource, name }`), which needs its
 * `connector` (0.98.0).
 */
export const NamedResource = exact({
  name: ResourceKey,
  provider: ProviderKind,
  resourceType: ResourceTypeName,
  id: ResourceId,
  connector: Schema.OptionFromOptionalKey(ConnectorRef),
  setup: Schema.OptionFromOptionalKey(ResourceSetupConfig),
});
export type NamedResource = typeof NamedResource.Type;

/**
 * A workflow's resource, and the immutable id its binding may pin it to, in its system's own form. The manifest checks only
 * that the id is plain text: the resource's connector checks it against what its system answers.
 */
const local = { workflow: Schema.NonEmptyString, resource: Schema.NonEmptyString, immutableId: Schema.OptionFromOptionalKey(ResourceId) };
/**
 * A binding of a connection and instance written out may state the resource's immutable id in its system's own form; the
 * deploy checks it against what the connector answers, where the resource has one (`workflows:bindingImmutableIds`).
 */
export const ResourceBinding = exact({ ...local, connection: Schema.NonEmptyString, instance: Schema.NonEmptyString });
const isResourceBinding = Schema.is(ResourceBinding);
/** A binding of a workflow's resource to a named resource, whose provider, type, connector and id the deploy binds (0.98.0). */
export const NamedBinding = exact({ ...local, name: ResourceKey });
export const ManifestBinding = Schema.Union([ResourceBinding, NamedBinding]);

/** The compute-only manifest forms 0.98.0 removed, read only to say how to write each in the generic form. */
const RemovedComputeNamedResource = Schema.Struct({
  name: Schema.String,
  provider: Schema.String,
  type: Schema.String,
  connection: Schema.String,
  instance: Schema.String,
});
const RemovedComputeBinding = Schema.Struct({
  workflow: Schema.String,
  resource: Schema.String,
  provider: Schema.String,
  name: Schema.String,
  type: Schema.String,
});
/** A list of the manifest's, read as anything, and empty when it is left out. */
const AnyEntries = Schema.Array(Schema.Unknown).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));
const OrganizationLists = Schema.Struct({ namedResources: AnyEntries, resources: AnyEntries });
const ManifestLists = Schema.fromJsonString(Schema.Struct({ jive: Schema.Struct({ organization: OrganizationLists }) }));
const isRemovedComputeNamedResource = Schema.is(RemovedComputeNamedResource);
const isRemovedComputeBinding = Schema.is(RemovedComputeBinding);

/**
 * Why a `package.json`'s `jive.organization` can't be read, where it still uses a compute-only form 0.98.0 removed: the
 * first such entry, written out in the generic form. None where it uses neither (or isn't one this can read at all).
 */
export const findRemovedComputeForm = (text: string): Option.Option<string> => {
  const maybeOrganization = Option.map(Schema.decodeUnknownOption(ManifestLists)(text), ({ jive }) => jive.organization);
  const maybeNamed = Option.flatMap(maybeOrganization, ({ namedResources }) => Array.findFirst(namedResources, isRemovedComputeNamedResource));
  const maybeBinding = Option.flatMap(maybeOrganization, ({ resources }) => Array.findFirst(resources, isRemovedComputeBinding));
  const maybeNamedReason = Option.map(maybeNamed, ({ name, provider, type, connection, instance }) => {
    const separator = connection.indexOf(":");
    const written = JSON.stringify({ name, provider, resourceType: type, id: instance, connector: `<system>.${connection.slice(separator + 1)}` });
    return `namedResources entry "${name}" uses the compute-only form { name, provider, type, connection, instance }, which jive-abstract-organization 0.98.0 removed. Write it as ${written}, where <system> is the system the connector mounted as ${connection.slice(0, Math.max(separator, 0))} connects to (digitalocean for jive-connector-digitalocean).`;
  });
  const maybeBindingReason = Option.map(maybeBinding, ({ workflow, resource, name }) => {
    const written = JSON.stringify({ workflow, resource, name });
    return `resources entry ${workflow}.${resource} uses the compute-only form { workflow, resource, provider, name, type }, which jive-abstract-organization 0.98.0 removed. Write it as ${written}: the named resource gives the provider, type, connector and id.`;
  });
  return Option.orElse(maybeNamedReason, () => maybeBindingReason);
};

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

/** The resources a named resource's `setup` names, by argument: none for one that declares no setup, or names none in it. */
const setupResourcesOf = (entry: NamedResource): Readonly<Record<string, SetupResourceTarget>> =>
  pipe(
    entry.setup,
    Option.flatMap(({ resources }) => resources),
    Option.getOrElse(() => ({})),
  );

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
 * - Every workflow binding by name names a declared resource that names its connector, and no resource is bound twice;
 * - Every named `setup.resources` reference resolves to a declared resource key;
 * - No dependency cycles across wired resources.
 */
export function consistentResources({ namedResources, resources }: ManifestResources): true | string {
  const names = new Set<string>();
  for (const entry of namedResources) {
    if (names.has(entry.name)) {
      return `Duplicate named resource key "${entry.name}".`;
    }
    names.add(entry.name);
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

  const byName = new Map(namedResources.map((entry) => [entry.name, entry]));
  const bound = new Set<string>();
  for (const bindingEntry of resources) {
    const key = JSON.stringify([bindingEntry.workflow, bindingEntry.resource]);
    if (bound.has(key)) return `Duplicate workflow binding for ${bindingEntry.workflow}.${bindingEntry.resource}.`;
    if (!isResourceBinding(bindingEntry)) {
      const what = `Workflow binding ${bindingEntry.workflow}.${bindingEntry.resource}`;
      const maybeEntry = Option.fromUndefinedOr(byName.get(bindingEntry.name));
      if (Option.isNone(maybeEntry)) return `${what} references unknown named resource "${bindingEntry.name}".`;
      if (Option.isNone(maybeEntry.value.connector)) {
        return `${what} references named resource "${bindingEntry.name}", which names no connector: a resource a workflow binds names "<connector>.<connection id>".`;
      }
      if (Option.isSome(bindingEntry.immutableId) && Option.isSome(maybeEntry.value.setup)) {
        return `${what} pins named resource "${bindingEntry.name}" to the existing immutable id ${bindingEntry.immutableId.value}, and "${bindingEntry.name}" declares setup, which may create it: drop the immutableId to bind what the deploy sets up, or drop setup to bind the existing resource.`;
      }
    }
    bound.add(key);
  }

  return true;
}

/** A connector the organization installs, as its `src/index.ts` declares it: where it is mounted, and the system it connects to. */
export interface InstalledConnectorName {
  readonly mount: string;
  readonly system: string;
}

/**
 * The connection a named resource's `<connector>.<connection id>` is, as `workflows:bindResources` takes it:
 * `<mount>:<connection id>` of the one installed connector connecting to that system (or mounted under that name), or
 * why there is none, listing the installed connectors to choose from.
 */
export const connectionOfConnector = (connector: string, installed: ReadonlyArray<InstalledConnectorName>): Result.Result<string, string> => {
  const separator = connector.indexOf(".");
  const name = connector.slice(0, separator);
  const id = connector.slice(separator + 1);
  const matching = installed.filter(({ mount, system }) => system.toLowerCase() === name.toLowerCase() || mount === name);
  const listed = (connectors: ReadonlyArray<InstalledConnectorName>): string => {
    if (connectors.length === 0) return "none";
    return connectors.map(({ mount, system }) => `${system} (mounted as ${mount})`).join(", ");
  };
  const maybeOne = Option.filter(Array.head(matching), () => matching.length === 1);
  if (Option.isSome(maybeOne)) return Result.succeed(`${maybeOne.value.mount}:${id}`);
  if (matching.length === 0) {
    return Result.fail(`Connector ${connector} names ${name}, which no connector this organization installs connects to. Installed: ${listed(installed)}.`);
  }
  return Result.fail(
    `Connector ${connector} names ${name}, which several installed connectors connect to: ${listed(matching)}. Install one connector for each system a resource is bound through.`,
  );
};

/**
 * The bindings the deploy sends `workflows:bindResources`: each written-out binding as the manifest gives it, and each
 * binding by name with its named resource's provider, type and id, on the connection its connector names (0.98.0); or
 * why one can't be bound.
 */
export function resolveBindings(
  { namedResources, resources }: ManifestResources,
  installed: ReadonlyArray<InstalledConnectorName>,
): Result.Result<ReadonlyArray<BoundResource>, string> {
  const byName = new Map(namedResources.map((entry) => [entry.name, entry]));
  const bound: Array<BoundResource> = [];
  for (const bindingEntry of resources) {
    const { workflow, resource, immutableId } = bindingEntry;
    if (isResourceBinding(bindingEntry)) {
      bound.push({
        workflow,
        resource,
        immutableId,
        provider: Option.none(),
        type: Option.none(),
        connection: bindingEntry.connection,
        instance: bindingEntry.instance,
      });
      continue;
    }
    const what = `Workflow binding ${workflow}.${resource}`;
    const maybeEntry = Option.fromUndefinedOr(byName.get(bindingEntry.name));
    if (Option.isNone(maybeEntry)) return Result.fail(`${what} references unknown named resource "${bindingEntry.name}".`);
    const { provider, resourceType, id, connector } = maybeEntry.value;
    if (Option.isNone(connector)) return Result.fail(`${what} references named resource "${bindingEntry.name}", which names no connector.`);
    const connection = connectionOfConnector(connector.value, installed);
    if (Result.isFailure(connection)) return Result.fail(`${what}: ${connection.failure}`);
    bound.push({
      workflow,
      resource,
      immutableId,
      provider: Option.some(provider),
      type: Option.some(resourceType),
      connection: connection.success,
      instance: id,
    });
  }
  return Result.succeed(bound);
}

/** A workflow's resource the manifest binds by name to a named resource that declares `setup`. */
export interface SetupBinding {
  readonly workflow: string;
  readonly resource: string;
  /** The named resource, whose `connectors:runDeploySetup` result is reported under this name. */
  readonly name: string;
}

/**
 * The manifest's bindings by name to a named resource that declares `setup`, in manifest order. The deploy pins each to
 * the immutable id its resource's setup answers, so a binding holds the resource the deploy made, never one that later
 * takes its name.
 */
export const setupBindingsOf = ({ namedResources, resources }: ManifestResources): ReadonlyArray<SetupBinding> => {
  const withSetup = new Set(namedResources.flatMap((entry) => (Option.isSome(entry.setup) ? [entry.name] : [])));
  return resources.flatMap((bindingEntry) =>
    !isResourceBinding(bindingEntry) && withSetup.has(bindingEntry.name)
      ? [{ workflow: bindingEntry.workflow, resource: bindingEntry.resource, name: bindingEntry.name }]
      : [],
  );
};

/**
 * Produces the topologically ordered deploy-time `setup` plan for all generic named resources that declare `setup`.
 * Dependencies are placed before dependents while preserving manifest declaration order among independent entries.
 * Returns an empty array when no resource declares `setup`.
 */
export function resolveDeploySetupPlan({ namedResources }: Pick<ManifestResources, "namedResources">): ReadonlyArray<DeploySetupResource> {
  const check = consistentResources({ namedResources, resources: [] });
  if (check !== true) throw new Error(check);

  const byName = new Map(namedResources.map((entry) => [entry.name, entry]));
  const setups = new Map(namedResources.flatMap((entry) => Array.fromOption(entry.setup).map((setup) => [entry.name, { entry, setup }] as const)));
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
    const { provider, resourceType, id, connector } = referenced;
    return { provider, resourceType, id, connector, parts: Option.none() };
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
