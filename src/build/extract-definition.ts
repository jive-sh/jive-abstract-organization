/**
 * Writes what the build generates the Convex app from: the organization definition an entrypoint exports, as JSON.
 *
 * The build runs this file's text as `bun -e <text> <file URL of src/index.ts>` in the organization's folder, so that the
 * organization's own Bun and packages load its module (build-organization.ts). It imports only `effect` and
 * `@jive-sh/workflow-platform`, which every organization installs, and writes one line of JSON: `{ "status": "missing" }`
 * when the module exports neither a default nor `organizationDefinition`, else `{ "status": "loaded", raw, extracted }`,
 * which build-organization.ts decodes. It reads the definition as plain JavaScript would: a property that isn't there is
 * left out, as JSON leaves out an undefined one, and reading a property of null or undefined, or spreading what isn't a
 * list, fails the build with a TypeError.
 */
import { Array as Arr, Console, Effect, Option, Predicate } from "effect";
import { WORKFLOW_COMMENTS_SERVICE } from "@jive-sh/workflow-platform";

type Json = Readonly<Record<string, unknown>>;

/** The TypeError plain JavaScript throws for reading `key` of null or undefined. */
const cannotRead = (key: string): never => {
  throw new TypeError(`Cannot read properties of null or undefined (reading '${key}')`);
};

/** `value?.[key]`: none where that would be undefined for want of the property. */
const read = (value: unknown, key: string): Option.Option<unknown> => (Predicate.hasProperty(value, key) ? Option.some(value[key]) : Option.none());

/** `value.a.key`, where `value.a` may be missing, null or undefined: a TypeError then, none when it has no such property. */
const getFrom = (maybeValue: Option.Option<unknown>, key: string): Option.Option<unknown> =>
  Option.match(Option.flatMap(maybeValue, Option.fromNullishOr), { onNone: () => cannotRead(key), onSome: (value) => read(value, key) });

/** `value.key`: a TypeError when `value` is null or undefined, none when it has no such property. */
const get = (value: unknown, key: string): Option.Option<unknown> => getFrom(Option.some(value), key);

/** A property as JSON.stringify writes one that may be missing: left out when it is. */
const field = (key: string, maybeValue: Option.Option<unknown>): Json =>
  Option.match(maybeValue, { onNone: () => ({}), onSome: (value) => ({ [key]: value }) });

const isList = (value: unknown): value is ReadonlyArray<unknown> => Arr.isArray(value);

/** `Array.isArray(value.key) ? value.key : []`. */
const listAt = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const maybeProperty = get(value, key);
  return Option.isSome(maybeProperty) && Arr.isArray(maybeProperty.value) ? maybeProperty.value : [];
};

/** `[...value.key]`: a TypeError, as JavaScript throws, when it isn't iterable. */
const spreadAt = (value: unknown, key: string): ReadonlyArray<unknown> => {
  const maybeProperty = get(value, key);
  if (Option.isSome(maybeProperty) && (Predicate.isIterable(maybeProperty.value) || Predicate.isString(maybeProperty.value))) {
    return Arr.fromIterable(maybeProperty.value);
  }
  throw new TypeError(`${key} is not iterable`);
};

/** `Boolean(value.key)`. */
const flagAt = (value: unknown, key: string): boolean => Option.exists(get(value, key), (property) => Boolean(property));

/** The value a property holds when it is an Option that is set: none when it is missing, not an Option, or none. */
const someOf = (maybeProperty: Option.Option<unknown>): Option.Option<unknown> =>
  Option.flatMap(maybeProperty, (property) => (Option.isOption(property) ? property : Option.none()));

/** An Option property as the build reads it: whether it is set, and its value as text, or "". */
interface OptionalText {
  readonly present: boolean;
  readonly value: string;
}

const optionalText = (maybeProperty: Option.Option<unknown>): OptionalText =>
  Option.match(someOf(maybeProperty), { onNone: () => ({ present: false, value: "" }), onSome: (value) => ({ present: true, value: String(value) }) });

/** `value.key` when it is text, else "". */
const textIn = (maybeValue: Option.Option<unknown>, key: string): string =>
  Option.getOrElse(
    Option.filter(
      Option.flatMap(maybeValue, (value) => read(value, key)),
      Predicate.isString,
    ),
    () => "",
  );

/** `value && value.key && typeof value.key === "object" ? value.key : {}`. */
const objectAt = (value: unknown, key: string): unknown => Option.getOrElse(Option.filter(read(value, key), Predicate.isObjectOrArray), () => ({}));

const connectorOf = (connector: unknown) => {
  const declaredPackage = optionalText(get(connector, "maybePackage"));
  const system = textIn(read(connector, "identity"), "system");
  return {
    ...field("mount", get(connector, "mount")),
    packageName: declaredPackage.present ? declaredPackage.value : system.length > 0 ? `jive-connector-${system}` : "",
    ...field("identity", get(connector, "identity")),
    requestedResources: flagAt(connector, "requestedResources"),
    modelGroups: flagAt(connector, "modelGroups"),
    movesFrom: listAt(connector, "movesFrom"),
    componentEnv: objectAt(connector, "componentEnv"),
  };
};

/** Whether a step's access lists the comments service. */
const listsCommentsService = (step: unknown): boolean =>
  Option.exists(read(step, "access"), (access) => Boolean(access) && listAt(access, "services").includes(WORKFLOW_COMMENTS_SERVICE));

/**
 * Whether a workflow has a step whose access lists the comments service: the platform lets only a run of the workflow that
 * answers comments call them, and only from such a step.
 */
const answersComments = (workflow: unknown): boolean =>
  Option.exists(get(workflow, "graph"), (graph) => Boolean(graph) && listAt(graph, "steps").some(listsCommentsService));

const workflowEntryOf = (workflow: unknown) => {
  const maybePackage = someOf(get(workflow, "package"));
  const maybeReview = Option.filter(someOf(get(workflow, "maybeReview")), (review) => Option.exists(read(review, "step"), Predicate.isString));
  return {
    ...field("name", get(workflow, "name")),
    packageName: textIn(maybePackage, "name"),
    packageVersion: textIn(maybePackage, "version"),
    answersComments: answersComments(workflow),
    review: Option.match(maybeReview, {
      onNone: () => ({ present: false }),
      onSome: (review) => ({
        present: true,
        ...field("step", read(review, "step")),
        ...field("revision", read(review, "revision")),
        ...field("approval", read(review, "approval")),
        ...field("rejection", read(review, "rejection")),
        ...field("failure", read(review, "failure")),
      }),
    }),
  };
};

const resourceOf = (resource: unknown) => {
  const immutableId = optionalText(get(resource, "maybeImmutableId"));
  const name = optionalText(get(resource, "maybeName"));
  return {
    ...field("provider", get(resource, "provider")),
    ...field("resourceType", get(resource, "resourceType")),
    ...field("module", get(resource, "module")),
    ...field("connectorMount", getFrom(get(resource, "connector"), "mount")),
    ...field("id", get(resource, "id")),
    immutableId: immutableId.value,
    hasImmutableId: immutableId.present,
    name: name.value,
    hasName: name.present,
    availablePermissions: listAt(resource, "availablePermissions"),
  };
};

const grantOf = (grant: unknown) => {
  const immutableId = optionalText(get(grant, "maybeImmutableId"));
  const resourceName = optionalText(get(grant, "maybeResourceName"));
  return {
    ...field("provider", get(grant, "provider")),
    ...field("resourceType", get(grant, "resourceType")),
    ...field("module", get(grant, "module")),
    ...field("connectorMount", get(grant, "connectorMount")),
    ...field("instance", get(grant, "instance")),
    immutableId: immutableId.value,
    hasImmutableId: immutableId.present,
    resourceName: resourceName.value,
    hasResourceName: resourceName.present,
    permissions: listAt(grant, "permissions"),
  };
};

const teamOf = (team: unknown) => {
  const description = optionalText(get(team, "maybeDescription"));
  return {
    ...field("name", get(team, "name")),
    description: description.value,
    hasDescription: description.present,
    capabilities: listAt(team, "capabilities"),
    passkeys: listAt(team, "passkeys").map((passkey) => ({
      ...field("kind", get(passkey, "kind")),
      ...field("rpId", get(passkey, "rpId")),
      ...field("action", get(passkey, "action")),
    })),
    resourceGrants: listAt(team, "resourceGrants").map(grantOf),
  };
};

const repositoryGrantOf = (grant: unknown) => {
  const repository = optionalText(get(grant, "maybeRepository"));
  const environment = optionalText(get(grant, "maybeEnvironment"));
  return {
    ...field("repositoryId", get(grant, "repositoryId")),
    repository: repository.value,
    hasRepository: repository.present,
    ...field("scope", get(grant, "scope")),
    environment: environment.value,
    hasEnvironment: environment.present,
    resourceGrants: listAt(grant, "resourceGrants").map(grantOf),
  };
};

const workflowGrantOf = (grant: unknown) => ({
  ...field("workflow", get(grant, "workflow")),
  resourceGrants: listAt(grant, "resourceGrants").map(grantOf),
});

const twoFactorRuleOf = (rule: unknown) => {
  const immutableId = optionalText(get(rule, "maybeImmutableId"));
  const resourceName = optionalText(get(rule, "maybeResourceName"));
  const description = optionalText(get(rule, "maybeDescription"));
  const maybeFunctions = Option.filter(someOf(get(rule, "maybeFunctions")), isList);
  return {
    ...field("provider", get(rule, "provider")),
    ...field("resourceType", get(rule, "resourceType")),
    ...field("module", get(rule, "module")),
    ...field("connectorMount", get(rule, "connectorMount")),
    ...field("instance", get(rule, "instance")),
    immutableId: immutableId.value,
    hasImmutableId: immutableId.present,
    resourceName: resourceName.value,
    hasResourceName: resourceName.present,
    permissions: listAt(rule, "permissions"),
    functions: Option.getOrElse(maybeFunctions, (): ReadonlyArray<unknown> => []),
    hasFunctions: Option.isSome(maybeFunctions),
    human: flagAt(rule, "human"),
    agent: flagAt(rule, "agent"),
    description: description.value,
    hasDescription: description.present,
  };
};

/** `{ present: false }` for an Option property that is missing or none, else `{ present: true, …the value's parts }`. */
const optionalPart = (maybeProperty: Option.Option<unknown>, parts: (value: unknown) => Json): Json =>
  Option.match(someOf(maybeProperty), { onNone: () => ({ present: false }), onSome: (value) => ({ present: true, ...parts(value) }) });

const retractionOf = (retraction: unknown): Json => ({
  ...field("endState", get(retraction, "endState")),
  keepWhenEndedAs: listAt(retraction, "keepWhenEndedAs"),
  changesThatStay: objectAt(retraction, "changesThatStay"),
});

const feedbackOf = (feedback: unknown): Json => {
  const retraction = optionalPart(get(feedback, "maybeRetraction"), retractionOf);
  return {
    ...field("workflow", get(feedback, "workflow")),
    ...field("textFile", get(feedback, "textFile")),
    ...field("earlierTriesFile", get(feedback, "earlierTriesFile")),
    retraction,
  };
};

const workersOf = (workers: unknown): Json => {
  const workerScopedPool = optionalText(get(workers, "maybeWorkerScopedPool"));
  const feedback = optionalPart(get(workers, "maybeFeedback"), feedbackOf);
  return {
    workWorkflows: spreadAt(workers, "workWorkflows"),
    intakeWorkflows: spreadAt(workers, "intakeWorkflows"),
    ...field("workerModelResources", get(workers, "workerModelResources")),
    requirePackageVersionFor: spreadAt(workers, "requirePackageVersionFor"),
    workerScopedPool,
    feedback,
  };
};

const computeOf = (compute: unknown): Json => ({
  ...field("mount", get(compute, "mount")),
  ...field("system", get(compute, "system")),
  workerScopedPool: optionalText(get(compute, "maybeWorkerScopedPool")),
  launcher: flagAt(compute, "launcher"),
});

const repositoryAccountsOf = (accounts: unknown): Json => ({ additionalAccountMounts: spreadAt(accounts, "additionalAccountMounts") });

const dependenciesOf = (dependencies: unknown): Json => ({
  checkWriteAccess: flagAt(dependencies, "checkWriteAccess"),
  trackedLockAdd: flagAt(dependencies, "trackedLockAdd"),
  verifyPublicSourceHead: flagAt(dependencies, "verifyPublicSourceHead"),
  installBlocked: optionalText(get(dependencies, "maybeInstallBlocked")),
});

const extensionsOf = (extensions: unknown): Json => ({
  ...field("directory", get(extensions, "directory")),
  extraTablesModule: optionalText(get(extensions, "maybeExtraTablesModule")),
  extraHttpModule: optionalText(get(extensions, "maybeExtraHttpModule")),
  overrideModules: spreadAt(extensions, "overrideModules"),
});

/** The connector mounts of what a grant list holds, the part `validateOrganizationDefinition` reads. */
const grantMounts = (grants: ReadonlyArray<Json>): ReadonlyArray<Json> => grants.map((grant) => field("connectorMount", read(grant, "connectorMount")));

const program = Effect.gen(function* () {
  const url = Option.getOrThrow(Arr.get(process.argv, 1));
  const loaded: unknown = yield* Effect.promise(() => import(url));
  // A module that exports `default` as undefined is missing it, and its `organizationDefinition` isn't read.
  const maybeDefinition = Option.filter(
    Option.orElse(read(loaded, "default"), () => read(loaded, "organizationDefinition")),
    Predicate.isNotUndefined,
  );
  if (Option.isNone(maybeDefinition)) {
    yield* Console.log(JSON.stringify({ status: "missing" }));
    return yield* Effect.sync(() => process.exit(0));
  }
  const definition = maybeDefinition.value;

  const connectors = listAt(definition, "connectors").map(connectorOf);
  const workflowEntries = listAt(definition, "workflows").map(workflowEntryOf);
  const resources = listAt(definition, "resources").map(resourceOf);
  const teams = listAt(definition, "teams").map(teamOf);
  const repositoryGrants = listAt(definition, "repositoryGrants").map(repositoryGrantOf);
  const workflowGrants = listAt(definition, "workflowGrants").map(workflowGrantOf);
  const twoFactorRules = listAt(definition, "twoFactorRules").map(twoFactorRuleOf);

  yield* Console.log(
    JSON.stringify({
      status: "loaded",
      raw: {
        ...field("_tag", get(definition, "_tag")),
        ...field("name", get(definition, "name")),
        connectors: connectors.map((connector) => field("mount", read(connector, "mount"))),
        teams: teams.map((team) => ({
          ...field("name", read(team, "name")),
          capabilities: team.capabilities,
          resourceGrants: grantMounts(team.resourceGrants),
        })),
        teamNames: listAt(definition, "teamNames"),
        repositoryGrants: repositoryGrants.map((grant) => ({
          ...field("repositoryId", read(grant, "repositoryId")),
          ...field("scope", read(grant, "scope")),
          hasEnvironment: grant.hasEnvironment,
          resourceGrants: grantMounts(grant.resourceGrants),
        })),
        workflowGrants: workflowGrants.map((grant) => ({ ...field("workflow", read(grant, "workflow")), resourceGrants: grantMounts(grant.resourceGrants) })),
        twoFactorRules: twoFactorRules.map((rule) => ({ ...field("connectorMount", read(rule, "connectorMount")), human: rule.human, agent: rule.agent })),
      },
      extracted: {
        ...field("name", get(definition, "name")),
        connectors,
        workflowNames: listAt(definition, "workflowNames"),
        workflowEntries,
        resources,
        teams,
        repositoryGrants,
        workflowGrants,
        twoFactorRules,
        workers: optionalPart(get(definition, "maybeWorkers"), workersOf),
        compute: optionalPart(get(definition, "maybeCompute"), computeOf),
        repositoryAccounts: optionalPart(get(definition, "maybeRepositoryAccounts"), repositoryAccountsOf),
        dependencies: optionalPart(get(definition, "maybeDependencies"), dependenciesOf),
        comments: flagAt(definition, "comments"),
        proposals: flagAt(definition, "proposals"),
        extensions: optionalPart(get(definition, "maybeExtensions"), extensionsOf),
      },
    }),
  );
});

await Effect.runPromise(program);
