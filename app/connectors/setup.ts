import { internalActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, pipe, Predicate, Record, Result, Schema } from "effect";
import { resolveConnectorImmutableId } from "./authorization";
import { findNamed, nameConnections, readCliState, type NamedConnection } from "./cli-state";
import { isValidProviderName } from "./cli-tables";
import { findComponentFunction, type ComponentFunction } from "./component-function";
import { ProvidedTypes } from "./connection-answers";
import type { InstalledConnector } from "./inventory";

/** Connector component modules reserved for connection/auth management, never callable as resource `setup`. */
const RESERVED_MODULES: ReadonlySet<string> = new Set(["connection", "deviceSignIn", "passkeyReference"]);

/** Call arguments supplied by the organization server, never accepted from manifest `setup.args`. */
const RESERVED_CALL_ARGS: ReadonlySet<string> = new Set(["connection", "organization", "caller", "id", "__proto__", "constructor", "prototype"]);

const UNSAFE_PROPERTY_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const RESOURCE_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MODULE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,60}$/;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

const isValidSetupResourceType = (value: string): boolean => RESOURCE_TYPE_PATTERN.test(value) && !UNSAFE_PROPERTY_NAMES.has(value);

export const deploySetupLinkedResourceValidator = v.object({
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
  connector: v.optional(v.string()),
  parts: v.optional(v.record(v.string(), v.string())),
});
export type DeploySetupLinkedResourceInput = Infer<typeof deploySetupLinkedResourceValidator>;

export const deploySetupConfigValidator = v.object({
  resources: v.optional(v.record(v.string(), deploySetupLinkedResourceValidator)),
  args: v.optional(v.record(v.string(), v.any())),
});
export type DeploySetupConfigInput = Infer<typeof deploySetupConfigValidator>;

export const deploySetupResourceValidator = v.object({
  name: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
  connector: v.optional(v.string()),
  dependsOn: v.optional(v.array(v.string())),
  setup: v.optional(deploySetupConfigValidator),
});
export type DeploySetupResourceInput = Infer<typeof deploySetupResourceValidator>;

export const deploySetupConnectionValidator = v.object({
  ref: v.string(),
  connector: v.string(),
  id: v.string(),
  mount: v.string(),
  connectionId: v.string(),
  source: v.union(v.literal("explicit"), v.literal("default")),
});
export type DeploySetupConnection = Infer<typeof deploySetupConnectionValidator>;

const itemIdentityFields = {
  name: v.string(),
  provider: v.string(),
  resourceType: v.string(),
  id: v.string(),
};

export const deploySetupItemResultValidator = v.union(
  v.object({
    ...itemIdentityFields,
    status: v.literal("ready"),
    connection: deploySetupConnectionValidator,
    resource: v.optional(v.any()),
    /** The `immutableId` of the answered `resource`, where it has one: what a binding to it is pinned to. */
    immutableId: v.optional(v.string()),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("inProgress"),
    connection: deploySetupConnectionValidator,
    retryAfterSeconds: v.number(),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("personNeeded"),
    connection: deploySetupConnectionValidator,
    reason: v.string(),
    url: v.string(),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("passkeyApproval"),
    connection: deploySetupConnectionValidator,
    reason: v.string(),
    url: v.string(),
    rpId: v.string(),
    passkeyId: v.optional(v.string()),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("refused"),
    reason: v.string(),
    connection: v.optional(deploySetupConnectionValidator),
  }),
  v.object({
    ...itemIdentityFields,
    status: v.literal("skipped"),
    reason: v.string(),
  }),
);
export type DeploySetupItemResult = Infer<typeof deploySetupItemResultValidator>;

export const deploySetupReportValidator = v.object({
  status: v.union(v.literal("ready"), v.literal("attention"), v.literal("refused")),
  results: v.array(deploySetupItemResultValidator),
});
export type DeploySetupReport = Infer<typeof deploySetupReportValidator>;

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

/** What a connector's `connection.forOrganization` answers that setup reads. */
const AttachedConnections = Schema.Array(Schema.Struct({ connection: Schema.String }));

/** What a connector's `connection.schema` answers that setup reads. A contract it doesn't know is no contract it may run. */
const ProviderSchemas = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    resourceTypes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        module: Schema.String,
        requires: Schema.OptionFromOptionalKey(
          Schema.Struct({
            get: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
          }),
        ),
        operations: Schema.Array(Schema.Unknown),
        setup: Schema.OptionFromOptionalKey(
          Schema.Struct({
            requires: Schema.NonEmptyString,
            authorizeAt: Schema.OptionFromOptionalKey(Schema.Literal("createdIn")),
            resourceArguments: Schema.Array(
              Schema.Struct({
                argument: Schema.String,
                provider: Schema.String,
                resourceType: Schema.String,
                optional: Schema.Boolean,
              }),
            ),
            args: Schema.Record(Schema.String, Schema.Struct({ fieldType: Schema.Unknown, optional: Schema.Boolean })),
          }),
        ),
      }),
    ),
  }),
);
type ProviderSchemas = typeof ProviderSchemas.Type;

/** What a connector's `setup` answers, beside its `status`. */
const Answer = Schema.Struct({ status: Schema.String });
const Ready = Schema.Struct({ resource: Schema.OptionFromOptionalKey(Schema.Unknown) });
/** The fields of a resource a connector answered, of which setup reads only `immutableId`. */
const ResourceFields = Schema.Record(Schema.String, Schema.Unknown);
const InProgress = Schema.Struct({ retryAfterSeconds: Schema.Finite });
const PersonNeeded = Schema.Struct({ reason: Schema.String, url: Schema.String });
const PasskeyApproval = Schema.Struct({
  reason: Schema.String,
  url: Schema.String,
  rpId: Schema.String,
  passkeyId: Schema.OptionFromOptionalKey(Schema.String),
});
const Refused = Schema.Struct({ reason: Schema.NonEmptyString });
/** What a linked resource's `get` answers when the resource exists. */
const FoundLinkedResource = Schema.Struct({
  status: Schema.Literal("found"),
  resource: Schema.Record(Schema.String, Schema.Unknown),
});

interface ActiveConnection extends NamedConnection {
  readonly types: typeof ProvidedTypes.Type;
  /** None for a connector whose `connection.schema` is missing, fails, or isn't one this server can read. */
  readonly maybeProviders: Option.Option<ProviderSchemas>;
}

/** The organization's connections, and the default one of each provider that has one. */
interface Connections {
  readonly active: ReadonlyArray<ActiveConnection>;
  readonly defaults: ReadonlyMap<string, string>;
}

const isSafeResourceId = (value: string): boolean => value.trim().length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value);

/** Whether a manifest's argument fits a serialized Convex validator (`ValidatorJSON`). One of no known kind takes anything. */
const fitsSerializedValidator = (validator: unknown, value: unknown): boolean => {
  if (!Predicate.isObject(validator)) return true;
  switch (validator["type"]) {
    case "null":
      return Predicate.isNull(value);
    case "boolean":
      return Predicate.isBoolean(value);
    case "string":
    case "id":
      return Predicate.isString(value);
    case "number":
      return Number.isFinite(value);
    case "bigint":
      return Predicate.isBigInt(value);
    case "literal":
      return value === validator["value"];
    case "array":
      return Array.isArray(value) && value.every((item) => fitsSerializedValidator(validator["value"], item));
    case "union": {
      const members = validator["value"];
      return Array.isArray(members) && members.some((member) => fitsSerializedValidator(member, value));
    }
    case "record": {
      const values = validator["values"];
      return (
        Predicate.isObject(value) && (!Predicate.isObject(values) || Object.values(value).every((entry) => fitsSerializedValidator(values["fieldType"], entry)))
      );
    }
    case "object": {
      if (!Predicate.isObject(value)) return false;
      const fields = validator["value"];
      if (!Predicate.isObject(fields)) return true;
      return (
        Object.keys(value).every((name) => Object.hasOwn(fields, name)) &&
        Object.entries(fields).every(
          ([name, field]) =>
            !Predicate.isObject(field) ||
            Option.match(Record.get(value, name), {
              onNone: () => field["optional"] === true,
              onSome: (given) => fitsSerializedValidator(field["fieldType"], given),
            }),
        )
      );
    }
    default:
      return true;
  }
};

const provides = (connection: ActiveConnection, provider: string, resourceType: string): boolean =>
  connection.types.some((provided) => provided.provider === provider && provided.type === resourceType);

interface ResolvedConnection {
  readonly connection: ActiveConnection;
  readonly source: DeploySetupConnection["source"];
}

/**
 * The connection a resource is reached through, or why there is none:
 * - the one its `connector` names, `<connector>.<connectionId>` or `<mount>:<componentConnection>`;
 * - otherwise the organization's default for the provider (`connectorProviderDefaults`), while that is active;
 * - otherwise the only active connection providing `<provider>.<resourceType>`. Of several, none is chosen.
 */
const resolveConnection = (
  connections: Connections,
  resource: { readonly provider: string; readonly resourceType: string; readonly maybeConnector: Option.Option<string> },
): Result.Result<ResolvedConnection, string> => {
  const { provider, resourceType, maybeConnector } = resource;
  if (Option.isSome(maybeConnector)) {
    const connector = maybeConnector.value;
    return pipe(
      findNamed(connections.active, connector),
      Result.fromOption(() => `Connection ${connector} is not an active connection of this organization.`),
      Result.filterOrFail(
        (connection) => provides(connection, provider, resourceType),
        () => `Connection ${connector} does not provide ${provider}.${resourceType}.`,
      ),
      Result.map((connection) => ({ connection, source: "explicit" })),
    );
  }
  const candidates = connections.active.filter((connection) => provides(connection, provider, resourceType));
  const maybeDefault = Option.flatMap(Option.fromUndefinedOr(connections.defaults.get(provider)), (configured) =>
    Array.findFirst(candidates, ({ connectionId }) => connectionId === configured),
  );
  if (Option.isNone(maybeDefault) && candidates.length > 1) {
    return Result.fail(
      `Multiple active connections provide ${provider}.${resourceType}; configure a default for ${provider} or declare an explicit connector reference.`,
    );
  }
  return pipe(
    Option.orElse(maybeDefault, () => Array.head(candidates)),
    Result.fromOption(() => `No active connection provides ${provider}.${resourceType} for this organization.`),
    Result.map((connection) => ({ connection, source: "default" })),
  );
};

/**
 * The connection a linked resource is reached through. One it names has to be there and provide it. Where it names none,
 * the resource may be of a provider the organization has no connection for, or can't tell apart, and is passed on without.
 */
const resolveLinkedConnection = (connections: Connections, linked: DeploySetupLinkedResourceInput): Result.Result<Option.Option<ActiveConnection>, string> => {
  const maybeConnector = Option.fromUndefinedOr(linked.connector);
  const resolved = Result.map(resolveConnection(connections, { ...linked, maybeConnector }), ({ connection }) => connection);
  return Option.isSome(maybeConnector) ? Result.map(resolved, Option.some) : Result.succeed(Result.getSuccess(resolved));
};

/** One resource of the deploy, as setup reads it. */
interface SetupEntry {
  readonly identity: { readonly name: string; readonly provider: string; readonly resourceType: string; readonly id: string };
  readonly maybeConnector: Option.Option<string>;
  readonly dependsOn: ReadonlyArray<string>;
  readonly maybeSetup: Option.Option<{
    readonly resources: Readonly<Record<string, DeploySetupLinkedResourceInput>>;
    readonly args: Readonly<Record<string, unknown>>;
  }>;
}

const readEntry = (resource: DeploySetupResourceInput): SetupEntry => ({
  identity: { name: resource.name, provider: resource.provider, resourceType: resource.resourceType, id: resource.id },
  maybeConnector: Option.fromUndefinedOr(resource.connector),
  dependsOn: Option.getOrElse(Option.fromUndefinedOr(resource.dependsOn), () => []),
  maybeSetup: Option.map(Option.fromUndefinedOr(resource.setup), (setup) => ({
    resources: Option.getOrElse(Option.fromUndefinedOr(setup.resources), () => ({})),
    args: Option.getOrElse(Option.fromUndefinedOr(setup.args), () => ({})),
  })),
});

/** A linked resource's `ResourceRef` prepared for `setup`, before any server-side `immutableId` lookup. */
interface PlannedResourceRef {
  readonly provider: string;
  readonly resourceType: string;
  readonly id: string;
  readonly maybeSystem: Option.Option<string>;
  readonly maybeParts: Option.Option<Readonly<Record<string, string>>>;
}

/** One linked resource whose `immutableId` is read from its own connector before the target `setup` runs. */
interface LinkedResourceLookup {
  readonly argument: string;
  readonly provider: string;
  readonly resourceType: string;
  readonly id: string;
  readonly module: string;
  readonly get: ComponentFunction<"action">;
  readonly permission: string;
  readonly connection: ActiveConnection;
}

/** A connector's `setup` with all it takes, checked, the linked lookups to resolve first, and the one permission it needs on the resource. */
interface SetupCall {
  readonly module: string;
  readonly setup: ComponentFunction<"action">;
  readonly permission: string;
  /**
   * Whether the contract's `id` names the place its resource is created in (`authorizeAt: "createdIn"`): the resource may
   * not exist yet, so nothing resolves it by name first, and its `ready` answer names what it made by immutable id.
   */
  readonly namesCreationPlace: boolean;
  readonly args: Readonly<Record<string, unknown>>;
  readonly resources: Readonly<Record<string, PlannedResourceRef>>;
  readonly lookups: ReadonlyArray<LinkedResourceLookup>;
}

const encodeResourceRef = (reference: PlannedResourceRef, maybeImmutableId: Option.Option<string>): Readonly<Record<string, unknown>> => ({
  provider: reference.provider,
  resourceType: reference.resourceType,
  id: reference.id,
  ...Record.getSomes({ system: reference.maybeSystem, immutableId: maybeImmutableId }),
  ...Record.getSomes({ parts: reference.maybeParts }),
});

/**
 * Plans the `get` lookup for a linked resource when its bound connector's live schema declares `requires.get`.
 * Returns `None` when the linked resource has no bound connection or its schema declares no `get` operation.
 * Fails closed when `requires.get` is declared but the module is unsafe or `<mount>:<module>:get` is missing.
 */
const planLinkedLookup = (input: {
  readonly components: Readonly<Record<string, object>>;
  readonly argument: string;
  readonly linked: DeploySetupLinkedResourceInput;
  readonly maybeConnection: Option.Option<ActiveConnection>;
}): Result.Result<Option.Option<LinkedResourceLookup>, string> => {
  const { components, argument, linked, maybeConnection } = input;
  if (Option.isNone(maybeConnection)) return Result.succeed(Option.none());
  const connection = maybeConnection.value;
  const maybeDeclared = pipe(
    connection.maybeProviders,
    Option.flatMap((providers) => Array.findFirst(providers, ({ provider }) => provider === linked.provider)),
    Option.flatMap(({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === linked.resourceType)),
    Option.flatMap(({ module, requires }) =>
      Option.map(
        Option.flatMap(requires, ({ get }) => get),
        (permission) => ({ module, permission }),
      ),
    ),
  );
  if (Option.isNone(maybeDeclared)) return Result.succeed(Option.none());
  const { module, permission } = maybeDeclared.value;
  const { system } = connection.connector.identity;
  if (!MODULE_NAME_PATTERN.test(module) || RESERVED_MODULES.has(module)) {
    return Result.fail(`Setup resource argument "${argument}": module "${module}" is not a callable resource module.`);
  }
  return pipe(
    findComponentFunction<"action">(components, { mount: connection.connector.mount, module, name: "get" }),
    Result.fromOption(
      () => `Setup resource argument "${argument}": connector ${system} does not expose ${module}:get for ${linked.provider}.${linked.resourceType}.`,
    ),
    Result.map((get) =>
      Option.some({
        argument,
        provider: linked.provider,
        resourceType: linked.resourceType,
        id: linked.id,
        module,
        get,
        permission,
        connection,
      }),
    ),
  );
};

/** Reads a linked resource's authoritative `immutableId` from its connector's `get` answer, failing closed on any miss, refusal, or invalid immutableId. */
const readLinkedImmutableId = (answer: unknown, lookup: LinkedResourceLookup): Result.Result<Option.Option<string>, string> => {
  const { system } = lookup.connection.connector.identity;
  const linkedKind = `${lookup.provider}.${lookup.resourceType}`;
  const maybeStatus = Option.map(Schema.decodeUnknownOption(Answer)(answer), ({ status }) => status);
  if (Option.isNone(maybeStatus)) {
    return Result.fail(`Connector ${system} returned an unreadable lookup result for linked resource "${lookup.argument}" (${linkedKind}).`);
  }
  switch (maybeStatus.value) {
    case "found":
      return pipe(
        Schema.decodeUnknownOption(FoundLinkedResource)(answer),
        Option.filter(({ resource }) => !Array.isArray(resource)),
        Result.fromOption(() => `Connector ${system} returned an invalid found result for linked resource "${lookup.argument}" (${linkedKind}).`),
        Result.flatMap(({ resource }) =>
          Option.match(Record.get(resource, "immutableId"), {
            onNone: () => Result.succeed(Option.none<string>()),
            onSome: (value) =>
              Predicate.isString(value) && isSafeResourceId(value)
                ? Result.succeed(Option.some(value))
                : Result.fail(`Connector ${system} returned an invalid immutableId for linked resource "${lookup.argument}" (${linkedKind}).`),
          }),
        ),
      );
    case "missing":
      return Result.fail(`Linked resource "${lookup.argument}" (${linkedKind} "${lookup.id}") was not found on ${system}.`);
    case "refused":
      return Result.fail(
        Option.match(Schema.decodeUnknownOption(Refused)(answer), {
          onNone: () => `Connector ${system} refused reading linked resource "${lookup.argument}".`,
          onSome: ({ reason }) => `Connector ${system} refused reading linked resource "${lookup.argument}": ${reason}`,
        }),
      );
    default:
      return Result.fail(`Connector ${system} returned unknown lookup status "${maybeStatus.value}" for linked resource "${lookup.argument}".`);
  }
};

/** Checks a resource's `setup` against the contract its connector declares, or says what is wrong with it. Calls nothing. */
const planSetupCall = (input: {
  readonly components: Readonly<Record<string, object>>;
  readonly connections: Connections;
  readonly connection: ActiveConnection;
  readonly identity: SetupEntry["identity"];
  readonly given: { readonly resources: Readonly<Record<string, DeploySetupLinkedResourceInput>>; readonly args: Readonly<Record<string, unknown>> };
}): Result.Result<SetupCall, string> =>
  Result.gen(function* () {
    const { connections, connection, given } = input;
    const { system } = connection.connector.identity;
    const wanted = `${input.identity.provider}.${input.identity.resourceType}`;
    const providers = yield* Result.fromOption(connection.maybeProviders, () => `Connector ${system} does not expose connection.schema.`);
    const { module, setup: maybeContract } = yield* pipe(
      Array.findFirst(providers, ({ provider }) => provider === input.identity.provider),
      Option.flatMap(({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === input.identity.resourceType)),
      Result.fromOption(() => `Connector ${system} does not provide ${wanted}.`),
    );
    const contract = yield* Result.fromOption(maybeContract, () => `${wanted} does not declare a setup operation on ${system}.`);
    if (!MODULE_NAME_PATTERN.test(module) || RESERVED_MODULES.has(module)) {
      return yield* Result.fail(`Module "${module}" is not a callable resource module.`);
    }
    const setup = yield* Result.fromOption(
      findComponentFunction<"action">(input.components, { mount: connection.connector.mount, module, name: "setup" }),
      () => `Connector ${system} does not expose ${module}:setup for ${wanted}.`,
    );

    const resourceArguments = new Map(contract.resourceArguments.map((declared) => [declared.argument, declared]));
    const references: Array<readonly [string, PlannedResourceRef]> = [];
    const lookups: Array<LinkedResourceLookup> = [];
    for (const [name, linked] of Object.entries(given.resources)) {
      const declared = yield* Result.fromOption(
        Option.fromUndefinedOr(resourceArguments.get(name)),
        () => `Unknown setup resource argument "${name}" for ${wanted}.`,
      );
      if (linked.provider !== declared.provider || linked.resourceType !== declared.resourceType) {
        return yield* Result.fail(
          `Setup resource argument "${name}" expects ${declared.provider}.${declared.resourceType}, got ${linked.provider}.${linked.resourceType}.`,
        );
      }
      if (!isSafeResourceId(linked.id)) return yield* Result.fail(`Setup resource argument "${name}" has an invalid resource id.`);
      const maybeLinkedConnection = yield* Result.mapError(
        resolveLinkedConnection(connections, linked),
        (reason) => `Setup resource argument "${name}": ${reason}`,
      );
      const maybeLookup = yield* planLinkedLookup({ components: input.components, argument: name, linked, maybeConnection: maybeLinkedConnection });
      if (Option.isSome(maybeLookup)) lookups.push(maybeLookup.value);
      references.push([
        name,
        {
          provider: linked.provider,
          resourceType: linked.resourceType,
          id: linked.id,
          maybeSystem: Option.map(maybeLinkedConnection, ({ connector }) => connector.identity.system),
          maybeParts: Option.fromUndefinedOr(linked.parts),
        },
      ]);
    }
    for (const { argument, provider, resourceType, optional } of contract.resourceArguments) {
      if (!optional && !Object.hasOwn(given.resources, argument)) {
        return yield* Result.fail(`Missing required setup resource argument "${argument}" (${provider}.${resourceType}) for ${wanted}.`);
      }
    }

    for (const [name, value] of Object.entries(given.args)) {
      if (RESERVED_CALL_ARGS.has(name)) return yield* Result.fail(`Setup argument "${name}" is reserved by the organization server.`);
      if (resourceArguments.has(name)) return yield* Result.fail(`Setup argument "${name}" is a resource argument and must be passed in setup.resources.`);
      const { fieldType } = yield* Result.fromOption(Record.get(contract.args, name), () => `Unknown setup argument "${name}" for ${wanted}.`);
      if (!fitsSerializedValidator(fieldType, value)) return yield* Result.fail(`Invalid value for setup argument "${name}" on ${wanted}.`);
    }
    for (const [name, { optional }] of Object.entries(contract.args)) {
      if (!optional && !Object.hasOwn(given.args, name)) return yield* Result.fail(`Missing required setup argument "${name}" for ${wanted}.`);
    }
    return {
      module,
      setup,
      permission: contract.requires,
      namesCreationPlace: Option.isSome(contract.authorizeAt),
      args: given.args,
      resources: Object.fromEntries(references),
      lookups,
    };
  });

/**
 * A resource's result from what its connector's `setup` answered. An answer it can't read is a refusal, and so is a
 * `ready` resource whose `immutableId` isn't plain text, or, for a setup whose `id` names where its resource is created,
 * one with none: a binding to what it made could then only hold its name, which another resource can take later.
 */
const readAnswer = (input: {
  readonly answer: unknown;
  readonly answered: SetupEntry["identity"] & { readonly connection: DeploySetupConnection };
  readonly namesCreationPlace: boolean;
}): DeploySetupItemResult => {
  const { answer, answered } = input;
  const system = answered.connection.connector;
  const what = `${answered.provider}.${answered.resourceType} "${answered.id}"`;
  const refuse = (reason: string): DeploySetupItemResult => ({ ...answered, status: "refused", reason });
  const maybeStatus = Option.map(Schema.decodeUnknownOption(Answer)(answer), ({ status }) => status);
  if (Option.isNone(maybeStatus)) return refuse(`Connector ${system} returned an unreadable setup result for ${answered.provider}.${answered.resourceType}.`);
  const status = maybeStatus.value;
  const invalid = () => refuse(`Connector ${system} returned an invalid ${status} result.`);
  switch (status) {
    case "ready":
      return Option.match(Schema.decodeUnknownOption(Ready)(answer), {
        onNone: invalid,
        onSome: (ready): DeploySetupItemResult => {
          const maybeImmutableIdField = pipe(
            ready.resource,
            Option.flatMap(Schema.decodeUnknownOption(ResourceFields)),
            Option.flatMap((fields) => Record.get(fields, "immutableId")),
          );
          const maybeImmutableId = Option.filter(Option.filter(maybeImmutableIdField, Predicate.isString), isSafeResourceId);
          if (Option.isSome(maybeImmutableIdField) && Option.isNone(maybeImmutableId)) {
            return refuse(`Connector ${system} returned an invalid immutableId for ${what}.`);
          }
          if (input.namesCreationPlace && Option.isNone(maybeImmutableId)) {
            return refuse(`Connector ${system} set up ${what} without answering its immutable id, so nothing could be bound to exactly that resource.`);
          }
          return { ...answered, status, ...Record.getSomes({ resource: ready.resource }), ...Record.getSomes({ immutableId: maybeImmutableId }) };
        },
      });
    case "inProgress":
      return Option.match(Schema.decodeUnknownOption(InProgress)(answer), { onNone: invalid, onSome: (progress) => ({ ...answered, status, ...progress }) });
    case "personNeeded":
      return Option.match(Schema.decodeUnknownOption(PersonNeeded)(answer), { onNone: invalid, onSome: (needed) => ({ ...answered, status, ...needed }) });
    case "passkeyApproval":
      return Option.match(Schema.decodeUnknownOption(PasskeyApproval)(answer), {
        onNone: invalid,
        onSome: ({ reason, url, rpId, passkeyId }) => ({ ...answered, status, reason, url, rpId, ...Record.getSomes({ passkeyId }) }),
      });
    case "refused":
      return Option.match(Schema.decodeUnknownOption(Refused)(answer), {
        onNone: () => refuse(`Connector ${system} refused setup.`),
        onSome: ({ reason }) => refuse(reason),
      });
    default:
      return refuse(`Connector ${system} returned unknown setup status "${status}".`);
  }
};

/**
 * Generic deploy-time cross-resource `setup` orchestration for an organization's Convex server.
 *
 * Exposes `runDeploySetup` as an **internal** Convex action (callable only by the deployment's deploy/admin key during
 * `jive-organization cicd deploy`, never over any unauthenticated or public surface). Dispatches strictly from each
 * connector's live `connection.schema` with zero provider- or system-specific code.
 */
export const deploySetupFunctions = (input: {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  /** The Convex module exporting the connector functions, whose `_cliState` this reads. */
  readonly module: string;
}) => {
  const { organization, installed, components, module } = input;
  const readProviders = async (ctx: GenericActionCtx<GenericDataModel>, mount: string): Promise<Option.Option<ProviderSchemas>> => {
    const maybeSchema = findComponentFunction<"query">(components, { mount, module: "connection", name: "schema" });
    if (Option.isNone(maybeSchema)) return Option.none();
    try {
      return Schema.decodeUnknownOption(ProviderSchemas)(await ctx.runQuery(maybeSchema.value, {}));
    } catch {
      return Option.none();
    }
  };

  const readConnections = async (ctx: GenericActionCtx<GenericDataModel>): Promise<Connections> => {
    const state = await readCliState(ctx, module);
    const nameConnection = nameConnections(state);
    const active: Array<ActiveConnection> = [];
    for (const connector of installed) {
      const { mount } = connector;
      const maybeReads = Option.all({
        types: findComponentFunction<"query">(components, { mount, module: "connection", name: "types" }),
        forOrganization: findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }),
      });
      if (Option.isNone(maybeReads)) continue;
      const types = Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(maybeReads.value.types, {}));
      const attached = Schema.decodeUnknownSync(AttachedConnections)(await ctx.runQuery(maybeReads.value.forOrganization, { organization }));
      const maybeProviders = await readProviders(ctx, mount);
      active.push(...attached.map(({ connection }) => ({ ...nameConnection(connector, connection), types, maybeProviders })));
    }
    return { active, defaults: new Map(state.defaults.map(({ provider, connectionId }) => [provider, connectionId])) };
  };

  /**
   * Reads a linked resource's authoritative `immutableId` from its own connector directly (no connector-side grants),
   * preferring the resource module's optional `resolve({ connection, organization, name })` action and falling back to
   * `get` when `resolve` is not exposed. Fails closed on miss, refusal, invalid immutableId, or error without leaking
   * error text.
   */
  const resolveLinkedImmutableId = async (
    ctx: GenericActionCtx<GenericDataModel>,
    lookup: LinkedResourceLookup,
  ): Promise<Result.Result<Option.Option<string>, string>> => {
    const { system } = lookup.connection.connector.identity;
    const linkedKind = `${lookup.provider}.${lookup.resourceType}`;
    const dynamicResolved = await resolveConnectorImmutableId(ctx, components, {
      mount: lookup.connection.connector.mount,
      module: lookup.module,
      connection: lookup.connection.componentConnection,
      organization,
      name: lookup.id,
    });
    switch (dynamicResolved.status) {
      case "resolved":
        return Result.succeed(Option.some(dynamicResolved.immutableId));
      case "not_found":
        return Result.fail(`Linked resource "${lookup.argument}" (${linkedKind} "${lookup.id}") was not found on ${system}.`);
      case "refused":
        return Result.fail(
          dynamicResolved.reason.trim().length > 0
            ? `Connector ${system} refused resolving linked resource "${lookup.argument}": ${dynamicResolved.reason}`
            : `Connector ${system} refused resolving linked resource "${lookup.argument}".`,
        );
      case "unsupported":
        break;
    }
    try {
      const answer = await ctx.runAction(lookup.get, {
        connection: lookup.connection.componentConnection,
        organization,
        id: lookup.id,
      });
      return readLinkedImmutableId(answer, lookup);
    } catch {
      return Result.fail(`Reading linked resource "${lookup.argument}" via ${lookup.module}:get on ${system} failed.`);
    }
  };

  /**
   * Calls a connector's `setup` directly as the organization server (no connector-side grants or `caller`).
   * An error's text may repeat what the connector was given, so none is passed on.
   */
  const runSetupCall = async (
    ctx: GenericActionCtx<GenericDataModel>,
    call: SetupCall,
    immutableIds: ReadonlyMap<string, string>,
    connection: ActiveConnection,
    answered: SetupEntry["identity"] & { readonly connection: DeploySetupConnection },
  ): Promise<DeploySetupItemResult> => {
    const { id } = answered;
    let targetId = id;
    // Where `id` names the place a resource is created in, the resource may not exist yet: its connector finds or makes it there.
    if (!call.namesCreationPlace) {
      const dynamicTarget = await resolveConnectorImmutableId(ctx, components, {
        mount: connection.connector.mount,
        module: call.module,
        connection: connection.componentConnection,
        organization,
        name: id,
      });
      switch (dynamicTarget.status) {
        case "resolved":
          targetId = dynamicTarget.immutableId;
          break;
        case "unsupported":
          break;
        case "not_found":
          return {
            ...answered,
            status: "refused",
            reason: `${answered.provider}.${answered.resourceType} "${id}" was not found on ${answered.connection.connector}.`,
          };
        case "refused":
          return {
            ...answered,
            status: "refused",
            reason:
              dynamicTarget.reason.trim().length > 0
                ? dynamicTarget.reason
                : `Connector ${answered.connection.connector} refused resolving ${answered.provider}.${answered.resourceType} "${id}".`,
          };
      }
    }
    const resolvedResources = Object.fromEntries(
      Object.entries(call.resources).map(([name, reference]) => [name, encodeResourceRef(reference, Option.fromUndefinedOr(immutableIds.get(name)))]),
    );
    try {
      const answer = await ctx.runAction(call.setup, {
        ...call.args,
        ...resolvedResources,
        connection: connection.componentConnection,
        organization,
        id: targetId,
      });
      return readAnswer({ answer, answered, namesCreationPlace: call.namesCreationPlace });
    } catch {
      return { ...answered, status: "refused", reason: `Running ${call.module}:setup on ${answered.connection.connector} failed.` };
    }
  };

  const setUp = async (
    ctx: GenericActionCtx<GenericDataModel>,
    entry: SetupEntry,
    connections: Connections,
    refusedNames: ReadonlySet<string>,
  ): Promise<DeploySetupItemResult> => {
    const { identity } = entry;
    const refuse = (reason: string): DeploySetupItemResult => ({ ...identity, status: "refused", reason });
    if (Option.isNone(entry.maybeSetup)) return { ...identity, status: "skipped", reason: "No setup declared for this resource." };
    const maybeRefusedDependency = Array.findFirst(entry.dependsOn, (name) => refusedNames.has(name));
    if (Option.isSome(maybeRefusedDependency)) return refuse(`Dependency "${maybeRefusedDependency.value}" failed setup.`);
    if (!isValidProviderName(identity.provider) || !isValidSetupResourceType(identity.resourceType)) {
      return refuse(`Invalid resource provider or type "${identity.provider}.${identity.resourceType}".`);
    }
    if (!isSafeResourceId(identity.id)) return refuse(`Invalid resource id for "${identity.name}".`);

    const resolved = resolveConnection(connections, { ...identity, maybeConnector: entry.maybeConnector });
    if (Result.isFailure(resolved)) return refuse(resolved.failure);
    const { connection, source } = resolved.success;
    const answered = {
      ...identity,
      connection: {
        ref: connection.ref,
        connector: connection.connector.identity.system,
        id: connection.id,
        mount: connection.connector.mount,
        connectionId: connection.connectionId,
        source,
      },
    };
    const call = planSetupCall({ components, connections, connection, identity, given: entry.maybeSetup.value });
    if (Result.isFailure(call)) return { ...answered, status: "refused", reason: call.failure };
    const immutableIds = new Map<string, string>();
    for (const lookup of call.success.lookups) {
      const resolvedId = await resolveLinkedImmutableId(ctx, lookup);
      if (Result.isFailure(resolvedId)) return { ...answered, status: "refused", reason: resolvedId.failure };
      if (Option.isSome(resolvedId.success)) immutableIds.set(lookup.argument, resolvedId.success.value);
    }
    return await runSetupCall(ctx, call.success, immutableIds, connection, answered);
  };

  return {
    /**
     * Runs deploy-time `setup` operations for wired organization resources in caller-supplied topological order.
     * Strictly internal: callable only with the deployment's admin/deploy key during organization deploy.
     */
    runDeploySetup: internalAction({
      args: {
        resources: v.array(deploySetupResourceValidator),
      },
      returns: deploySetupReportValidator,
      handler: async (ctx, { resources }): Promise<DeploySetupReport> => {
        if (resources.length === 0) return { status: "ready", results: [] };
        const connections = await readConnections(ctx);
        const refusedNames = new Set<string>();
        const results: Array<DeploySetupItemResult> = [];
        for (const resource of resources) {
          const result = await setUp(ctx, readEntry(resource), connections, refusedNames);
          if (result.status === "refused") refusedNames.add(result.name);
          results.push(result);
        }
        if (refusedNames.size > 0) return { status: "refused", results };
        return { status: results.every(({ status }) => status === "ready" || status === "skipped") ? "ready" : "attention", results };
      },
    }),
  };
};
