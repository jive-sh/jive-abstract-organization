import { OBSERVABILITY_INGEST_BATCH_ACTION, OBSERVABILITY_METRIC_RESOURCE, OBSERVABILITY_PROVIDER } from "@jive-sh/workflow-platform";
import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { Array, Option, Predicate, Record, Result, Schema } from "effect";
import {
  ORGANIZATION_AUTHZ_POLICY_DEFAULTS,
  createOrganizationAuthzPolicy,
  type OrganizationAuthzPolicy,
  type OrganizationResource,
  type ResourceGrantPermission,
} from "../../src/shared/organization-declaration";
import { DEFAULT_TEAMS_MODULE, resolvePersonTeams, TEAM_AUTH_DEFAULTS, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";
import type { CliCaller } from "./cli-caller";
import { findComponentFunction } from "./component-function";
import { ListedConnection } from "./connection-answers";

const CICD_TELEMETRY_NAMESPACE = "cicd";
const CREATE_PARENT_FIELDS: ReadonlyArray<string> = ["id", "pool", "organization", "owner", "repository", "zone", "namespace"];
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}]/u;

const isSafeImmutableId = (value: string): boolean => value.trim().length > 0 && value === value.trim() && !CONTROL_CHAR_PATTERN.test(value);

const ResolveAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("resolved"), immutableId: Schema.String }),
  Schema.Struct({ status: Schema.Literal("not_found") }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

/** Result of querying a connector resource module's optional `resolve({ connection, organization, name })` action. */
export type ConnectorImmutableIdResolution =
  | { readonly status: "resolved"; readonly immutableId: string }
  | { readonly status: "unsupported" }
  | { readonly status: "not_found" }
  | { readonly status: "refused"; readonly reason: string };

const isMissingComponentFunctionError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : Predicate.isString(error) ? error : "";
  return /(?:no such export|could(?: not|n't) find (?:public |internal )?function|could not find module for:|function not found|not a function)/i.test(message);
};

/**
 * Calls a connector resource module's optional `resolve({ connection, organization, name })` action to map a
 * human-readable resource name to its canonical immutable ID.
 *
 * - Returns `{ status: "unsupported" }` when the connector resource module does not expose `resolve` (types whose
 *   canonical name IS their immutable ID, or pre-`resolve` connectors).
 * - Fails closed on `not_found`, `refused`, malformed/unsafe `immutableId`, or unexpected runtime errors.
 */
export const resolveConnectorImmutableId = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runAction">,
  components: Readonly<Record<string, object>>,
  input: {
    readonly mount: string;
    readonly module: string;
    readonly connection: string;
    readonly organization: string;
    readonly name: string;
  },
): Promise<ConnectorImmutableIdResolution> => {
  const maybeResolve = findComponentFunction<"action">(components, {
    mount: input.mount,
    module: input.module,
    name: "resolve",
  });
  if (Option.isNone(maybeResolve)) return { status: "unsupported" };
  try {
    const raw = await ctx.runAction(maybeResolve.value, {
      connection: input.connection,
      organization: input.organization,
      name: input.name,
    });
    const maybeDecoded = Schema.decodeUnknownOption(ResolveAnswer)(raw);
    if (Option.isNone(maybeDecoded)) {
      return { status: "refused", reason: `Connector ${input.mount} returned an unreadable resolve result for ${input.module} "${input.name}".` };
    }
    const decoded = maybeDecoded.value;
    if (decoded.status === "resolved") {
      if (!isSafeImmutableId(decoded.immutableId)) {
        return { status: "refused", reason: `Connector ${input.mount} returned an invalid immutableId for ${input.module} "${input.name}".` };
      }
      return { status: "resolved", immutableId: decoded.immutableId };
    }
    return decoded;
  } catch (error) {
    if (isMissingComponentFunctionError(error)) return { status: "unsupported" };
    return { status: "refused", reason: `Resolving ${input.module} "${input.name}" on ${input.mount} failed.` };
  }
};

/**
 * Compute-launcher-only connector actions that must never be invoked directly through `connectors:on` or
 * `connectors:call`, even by callers holding wildcard permissions.
 */
export const LAUNCHER_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "createBound",
  "getBound",
  "removeBound",
  "createMachine",
  "getMachine",
  "destroyMachine",
  "listMachines",
]);

/**
 * Optional organization-specific dynamic grant authorizer (for example, DB-stored private npm trust targets enrolled
 * in the organization's own Convex tables, without storing grants inside connector components).
 */
export type ExtraGrantAuthorizer = (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">,
  input: {
    readonly caller: CliCaller;
    readonly connectorMount: string;
    readonly provider: string;
    readonly resourceType: string;
    readonly instance: string;
    readonly permission: string;
  },
) => Promise<Option.Option<{ readonly matchedBy: string; readonly maybeImmutableId: Option.Option<string> }>>;

/** Settings that wire in-code organization authorization into connector and workflow modules. */
export interface OrganizationAuthzSettings extends TeamAuthSettings {
  readonly maybeAuthz: Option.Option<OrganizationAuthzPolicy>;
  readonly maybeAuthorizeGrant: Option.Option<ExtraGrantAuthorizer>;
}

export const ORGANIZATION_AUTHZ_DEFAULTS: OrganizationAuthzSettings = {
  ...TEAM_AUTH_DEFAULTS,
  maybeAuthz: Option.none(),
  maybeAuthorizeGrant: Option.none(),
};

export interface OrganizationAuthzOptions {
  readonly teamsModule: string;
  readonly maybeAuthorizeGrant: Option.Option<ExtraGrantAuthorizer>;
}

export const ORGANIZATION_AUTHZ_OPTIONS_DEFAULTS: OrganizationAuthzOptions = {
  teamsModule: DEFAULT_TEAMS_MODULE,
  maybeAuthorizeGrant: Option.none(),
};

/**
 * Constructs `OrganizationAuthzSettings` enabling in-code authorization for `policy` (and wiring `policy.teamPolicy`
 * into `TeamAuthSettings` at the same time so `organizationDefinition.authzPolicy` is a single source of truth).
 */
export const organizationAuthz = (
  policy: OrganizationAuthzPolicy,
  options: OrganizationAuthzOptions = ORGANIZATION_AUTHZ_OPTIONS_DEFAULTS,
): OrganizationAuthzSettings => ({
  maybeTeams: Option.some(policy.teamPolicy),
  teamsModule: options.teamsModule,
  maybeAuthz: Option.some(policy),
  maybeAuthorizeGrant: options.maybeAuthorizeGrant,
});

/** Resolves the effective `OrganizationAuthzPolicy`, falling back to a team-only policy when only `teamAuth` was wired. */
export const effectiveAuthzPolicy = (organization: string, settings: OrganizationAuthzSettings): Option.Option<OrganizationAuthzPolicy> =>
  Option.orElse(settings.maybeAuthz, () =>
    Option.map(settings.maybeTeams, (teamPolicy) => createOrganizationAuthzPolicy({ ...ORGANIZATION_AUTHZ_POLICY_DEFAULTS, organization, teamPolicy })),
  );

/** Convex execution mode declared on a connector resource operation (`connection:schema`). */
export type ConnectorOperationExecution = "action" | "mutation" | "query";

/** Where a connector action takes a server-supplied caller `owner` string according to its serialized contract. */
export type CallerOwnerTarget = "none" | "arg" | "spec";

/** Minimal serialized view of one connector resource type schema used by in-code org authorization. */
export interface ConnectorActionSchema {
  readonly provider: string;
  readonly name: string;
  readonly module: string;
  readonly requires: {
    readonly create: string;
    readonly get: string;
    readonly list: string;
    readonly update: string;
    readonly remove: string;
  };
  readonly createTakesOwner: boolean;
  readonly operations: ReadonlyArray<{
    readonly name: string;
    readonly requires: string;
    readonly maybeAuthorizeAt: Option.Option<"createdIn">;
    readonly maybeExecution: Option.Option<ConnectorOperationExecution>;
    readonly ownerTarget: CallerOwnerTarget;
    readonly idArguments: ReadonlyArray<{
      readonly argument: string;
      readonly resourceType: string;
      readonly permission: string;
    }>;
  }>;
  readonly maybeIdParts: Option.Option<ReadonlyArray<string>>;
}

export interface EnabledResourceEntry {
  readonly provider: string;
  readonly resourceType: string;
}

export interface ConnectorPermissionCheck {
  readonly provider: string;
  readonly resourceType: string;
  readonly permission: string;
  readonly instance: string;
  /**
   * Optional parent/creation scope (e.g. `"renovate"` for `compute.worker` `create` with
   * `spec: { pool: "renovate", name: "runner" }`). Matches `"exact-or-wildcard"` grants targeting the parent scope.
   */
  readonly maybeParentInstance: Option.Option<string>;
  /**
   * - `"wildcard-only"`: requires an explicit `"*"` grant (e.g. unscoped `list`, which returns resources no named grant covers).
   * - `"named-only"`: requires an explicit non-wildcard matching grant (e.g. operations with `authorizeAt: "createdIn"`).
   * - `"exact-or-wildcard"`: matches either `"*"`, the named instance / immutable ID, or `maybeParentInstance`.
   */
  readonly matchMode: "exact-or-wildcard" | "wildcard-only" | "named-only";
  /** Outgoing argument key in `args` whose value is rewritten to the resolved immutable ID when pinned. */
  readonly maybeArgKey: Option.Option<string>;
}

export type ConnectorAuthzDecision =
  | {
      readonly status: "allowed";
      /** Audit/telemetry principal label (e.g. `"team:admin"`, `"repository:1518534141"`, `"ci-telemetry:42"`). Never sent to connectors. */
      readonly matchedBy: string;
      /** Outgoing connector arguments with `id` (and any `idArguments`) resolved to immutable IDs where declared. */
      readonly resolvedArgs: Readonly<Record<string, unknown>>;
      /** Primary resolved instance ID (immutable ID if pinned, otherwise the requested instance). */
      readonly resolvedInstance: string;
    }
  | { readonly status: "refused"; readonly reason: string };

export type ConnectorIssueAuthzDecision =
  | {
      readonly status: "allowed";
      readonly matchedBy: string;
      readonly resolvedGrant: {
        readonly resourceType: string;
        readonly instance: string;
        readonly permission: string;
      };
    }
  | { readonly status: "refused"; readonly reason: string };

const SerializedObjectFieldSchema = Schema.Struct({
  fieldType: Schema.Unknown,
  optional: Schema.Boolean,
});
const isSerializedObjectField = Schema.is(SerializedObjectFieldSchema);

const SerializedObjectValidatorSchema = Schema.Struct({
  type: Schema.Literal("object"),
  value: Schema.Record(Schema.String, SerializedObjectFieldSchema),
});

const SerializedUnionValidatorSchema = Schema.Struct({
  type: Schema.Literal("union"),
  value: Schema.Array(Schema.Unknown),
});

const hasOwnSerializedField = (fields: Readonly<Record<string, unknown>>, key: string): boolean =>
  Object.hasOwn(fields, key) && Option.exists(Record.get(fields, key), isSerializedObjectField);

const validatorHasOwnField = (validator: unknown, key: string): boolean => {
  const maybeObject = Schema.decodeUnknownOption(SerializedObjectValidatorSchema)(validator);
  if (Option.isSome(maybeObject)) {
    return hasOwnSerializedField(maybeObject.value.value, key);
  }
  const maybeUnion = Schema.decodeUnknownOption(SerializedUnionValidatorSchema)(validator);
  if (Option.isSome(maybeUnion)) {
    return maybeUnion.value.value.some((branch) => validatorHasOwnField(branch, key));
  }
  return false;
};

/** Whether a resource type's `spec` declares a caller-ownership `owner` field (excluding resources whose own ID has an `owner` part). */
export const specTakesOwner = (spec: unknown, maybeIdParts: Option.Option<ReadonlyArray<string>>): boolean => {
  if (Option.exists(maybeIdParts, (parts) => parts.includes("owner"))) return false;
  return validatorHasOwnField(spec, "owner");
};

/**
 * Where a custom connector operation declares a caller-ownership `owner` field (`"arg"` for top-level `args.owner`,
 * `"spec"` for nested `args.spec.owner`, or `"none"`).
 */
export const operationOwnerTarget = (
  args: Readonly<Record<string, unknown>>,
  idArguments: ReadonlyArray<{ readonly argument: string }>,
  maybeIdParts: Option.Option<ReadonlyArray<string>> = Option.none(),
): CallerOwnerTarget => {
  if (!idArguments.some((one) => one.argument === "owner") && hasOwnSerializedField(args, "owner")) {
    return "arg";
  }
  if (!Option.exists(maybeIdParts, (parts) => parts.includes("owner")) && Object.hasOwn(args, "spec")) {
    const maybeSpecField = Option.flatMap(Record.get(args, "spec"), Schema.decodeUnknownOption(SerializedObjectFieldSchema));
    if (Option.exists(maybeSpecField, (field) => validatorHasOwnField(field.fieldType, "owner"))) {
      return "spec";
    }
  }
  return "none";
};

/** Whether a custom connector operation declares a caller-ownership `owner` argument or `spec.owner` field (excluding `idArguments` / `idParts`). */
export const operationTakesOwner = (
  args: Readonly<Record<string, unknown>>,
  idArguments: ReadonlyArray<{ readonly argument: string }>,
  maybeIdParts: Option.Option<ReadonlyArray<string>> = Option.none(),
): boolean => operationOwnerTarget(args, idArguments, maybeIdParts) !== "none";

/** Where the organization must supply a verified caller `owner` for `action` on `schema`, derived strictly from the operation's contract. */
export const callerOwnerTargetOf = (schema: ConnectorActionSchema, action: string): CallerOwnerTarget => {
  if (action === "create") return schema.createTakesOwner ? "spec" : "none";
  const maybeOp = Array.findFirst(schema.operations, (one) => one.name === action);
  return Option.isSome(maybeOp) ? maybeOp.value.ownerTarget : "none";
};

/** Returns the Convex execution mode declared for `action` in `schema`, defaulting to `"action"`. */
export const operationExecutionOf = (schema: ConnectorActionSchema, action: string): ConnectorOperationExecution =>
  Option.getOrElse(
    Option.flatMap(
      Array.findFirst(schema.operations, (one) => one.name === action),
      (op) => op.maybeExecution,
    ),
    () => "action",
  );

/**
 * Derives the server-verified `owner` value for a caller on an `owner`-taking operation:
 * - Signed-in person (`person`): `account:<id>` (`caller.holder`).
 * - Live cloud machine (`worker`): `compute:<worker>` (`caller.holder`), unique per machine and never per workflow.
 * - Any other caller kind (`job`, `ci-job`): refused (fail closed).
 */
export const verifiedCallerOwnerOf = (caller: CliCaller): Result.Result<string, string> => {
  if (caller.kind === "person" || caller.kind === "worker") {
    return caller.holder.trim().length > 0 ? Result.succeed(caller.holder) : Result.fail("The caller has no verified owner identity for this operation.");
  }
  return Result.fail("Only a signed-in person or cloud machine may call an operation that takes an owner.");
};

/**
 * Refuses any caller-supplied `owner` (or `spec.owner` on `create`) for operations whose contract takes `owner`,
 * and injects the verified caller's own `owner` server-side.
 */
export const applyCallerOwner = (input: {
  readonly schema: ConnectorActionSchema;
  readonly action: string;
  readonly caller: CliCaller;
  readonly args: Readonly<Record<string, unknown>>;
}): Result.Result<Readonly<Record<string, unknown>>, string> => {
  const target = callerOwnerTargetOf(input.schema, input.action);
  if (target === "none") return Result.succeed(input.args);

  if (target === "arg") {
    if (Object.hasOwn(input.args, "owner")) {
      return Result.fail("Callers may not supply owner; the organization fills it from the verified caller.");
    }
    return Result.map(verifiedCallerOwnerOf(input.caller), (owner) => ({
      ...input.args,
      owner,
    }));
  }

  if (Object.hasOwn(input.args, "owner")) {
    return Result.fail("Callers may not supply owner; the organization fills it from the verified caller.");
  }
  const maybeRawSpec = Option.filter(Option.filter(Record.get(input.args, "spec"), Predicate.isObject), (value) => !Array.isArray(value));
  if (Option.isNone(maybeRawSpec)) {
    return Result.fail(`${input.schema.provider}.${input.schema.name} ${input.action} requires a spec object.`);
  }
  const rawSpec = maybeRawSpec.value;
  if (Object.hasOwn(rawSpec, "owner")) {
    return Result.fail("Callers may not supply spec.owner; the organization fills it from the verified caller.");
  }
  return Result.map(verifiedCallerOwnerOf(input.caller), (owner) => ({
    ...input.args,
    spec: {
      ...rawSpec,
      owner,
    },
  }));
};

const ConnectorSchemaPayload = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    resourceTypes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        module: Schema.String,
        requires: Schema.Struct({
          create: Schema.String,
          get: Schema.String,
          list: Schema.String,
          update: Schema.String,
          remove: Schema.String,
        }),
        spec: Schema.Record(Schema.String, Schema.Unknown),
        idParts: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
        operations: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            requires: Schema.String,
            authorizeAt: Schema.OptionFromOptionalKey(Schema.Literal("createdIn")),
            execution: Schema.OptionFromOptionalKey(Schema.Literals(["action", "mutation", "query"])),
            args: Schema.Record(Schema.String, SerializedObjectFieldSchema),
            idArguments: Schema.Array(
              Schema.Struct({
                argument: Schema.String,
                resourceType: Schema.String,
                permission: Schema.String,
              }),
            ),
          }),
        ),
      }),
    ),
  }),
);

const ListedConnections = Schema.Array(ListedConnection);

const nonEmptyText = (value: unknown): Option.Option<string> => (Predicate.isString(value) && value.trim().length > 0 ? Option.some(value) : Option.none());

const extractLeadingIdParts = (schema: ConnectorActionSchema, source: Readonly<Record<string, unknown>>): ReadonlyArray<string> => {
  if (Option.isNone(schema.maybeIdParts) || schema.maybeIdParts.value.length === 0) return [];
  const presentPrefix: Array<string> = [];
  for (const part of schema.maybeIdParts.value) {
    const maybePart = nonEmptyText(source[part]);
    if (Option.isNone(maybePart)) break;
    presentPrefix.push(maybePart.value);
  }
  return presentPrefix;
};

const extractListInstance = (
  schema: ConnectorActionSchema,
  args: Readonly<Record<string, unknown>>,
): { readonly instance: string; readonly matchMode: ConnectorPermissionCheck["matchMode"] } => {
  const maybeParent = Option.filter(Record.get(args, "parent"), Predicate.isObject);
  if (Option.isSome(maybeParent)) {
    const parent = maybeParent.value;
    const presentPrefix = extractLeadingIdParts(schema, parent);
    if (presentPrefix.length > 0) {
      return { instance: presentPrefix.join("/"), matchMode: "exact-or-wildcard" };
    }
    for (const field of CREATE_PARENT_FIELDS) {
      const maybeValue = nonEmptyText(parent[field]);
      if (Option.isSome(maybeValue)) {
        return { instance: maybeValue.value, matchMode: "exact-or-wildcard" };
      }
    }
  }
  return { instance: "*", matchMode: "wildcard-only" };
};

const extractCreateInstance = (
  schema: ConnectorActionSchema,
  args: Readonly<Record<string, unknown>>,
): {
  readonly instance: string;
  readonly maybeParentInstance: Option.Option<string>;
  readonly matchMode: ConnectorPermissionCheck["matchMode"];
} => {
  const maybeSpec = Option.filter(Record.get(args, "spec"), Predicate.isObject);
  if (Option.isSome(maybeSpec)) {
    const spec = maybeSpec.value;
    const presentPrefix = extractLeadingIdParts(schema, spec);
    if (presentPrefix.length > 0) {
      const maybeParentInstance = presentPrefix.length >= 2 ? Option.some(presentPrefix.slice(0, -1).join("/")) : Option.none();
      return { instance: presentPrefix.join("/"), maybeParentInstance, matchMode: "exact-or-wildcard" };
    }
    for (const field of CREATE_PARENT_FIELDS) {
      const maybeValue = nonEmptyText(spec[field]);
      if (Option.isSome(maybeValue)) {
        return { instance: maybeValue.value, maybeParentInstance: Option.none(), matchMode: "exact-or-wildcard" };
      }
    }
  }
  const maybeDirectId = Option.flatMap(Record.get(args, "id"), nonEmptyText);
  if (Option.isSome(maybeDirectId)) {
    return { instance: maybeDirectId.value, maybeParentInstance: Option.none(), matchMode: "exact-or-wildcard" };
  }
  return { instance: "*", maybeParentInstance: Option.none(), matchMode: "wildcard-only" };
};

/**
 * Purely extracts every permission check required to execute `action` on `schema` with `args`.
 * Fails closed when the action is undeclared, its required permission is empty, or a required `id` argument is missing.
 */
export const extractPermissionChecks = (
  schema: ConnectorActionSchema,
  action: string,
  args: Readonly<Record<string, unknown>>,
): Result.Result<ReadonlyArray<ConnectorPermissionCheck>, string> => {
  if (LAUNCHER_ONLY_ACTIONS.has(action)) {
    return Result.fail(`Action ${action} is reserved for the compute launcher and cannot be called directly.`);
  }
  const requirePermission = (permission: string): Result.Result<string, string> =>
    permission.trim().length > 0 ? Result.succeed(permission) : Result.fail(`${schema.provider}.${schema.name} ${action} declares no required permission.`);

  if (action === "list") {
    const target = extractListInstance(schema, args);
    return Result.map(requirePermission(schema.requires.list), (permission) => [
      {
        provider: schema.provider,
        resourceType: schema.name,
        permission,
        instance: target.instance,
        maybeParentInstance: Option.none(),
        matchMode: target.matchMode,
        maybeArgKey: Option.none(),
      },
    ]);
  }
  if (action === "create") {
    const target = extractCreateInstance(schema, args);
    return Result.map(requirePermission(schema.requires.create), (permission) => [
      {
        provider: schema.provider,
        resourceType: schema.name,
        permission,
        instance: target.instance,
        maybeParentInstance: target.maybeParentInstance,
        matchMode: target.matchMode,
        maybeArgKey: Option.none(),
      },
    ]);
  }
  if (action === "get" || action === "update" || action === "remove") {
    const maybeId = Option.flatMap(Record.get(args, "id"), nonEmptyText);
    if (Option.isNone(maybeId)) {
      return Result.fail(`${schema.provider}.${schema.name} ${action} requires a non-empty string id.`);
    }
    return Result.map(requirePermission(schema.requires[action]), (permission) => {
      const checks: Array<ConnectorPermissionCheck> = [
        {
          provider: schema.provider,
          resourceType: schema.name,
          permission,
          instance: maybeId.value,
          maybeParentInstance: Option.none(),
          matchMode: "exact-or-wildcard",
          maybeArgKey: Option.some("id"),
        },
      ];
      if (action === "update") {
        const maybeChanges = Option.filter(Record.get(args, "changes"), Predicate.isObject);
        const maybeRenamedId = Option.flatMap(maybeChanges, (changes) => nonEmptyText(changes["id"]));
        if (Option.isSome(maybeRenamedId) && maybeRenamedId.value.toLowerCase() !== maybeId.value.toLowerCase()) {
          checks.push({
            provider: schema.provider,
            resourceType: schema.name,
            permission,
            instance: maybeRenamedId.value,
            maybeParentInstance: Option.none(),
            matchMode: "exact-or-wildcard",
            maybeArgKey: Option.none(),
          });
        }
      }
      return checks;
    });
  }

  const maybeOp = Array.findFirst(schema.operations, (one) => one.name === action);
  if (Option.isNone(maybeOp)) {
    return Result.fail(`${schema.provider}.${schema.name} has no action ${action}.`);
  }
  const op = maybeOp.value;
  const maybeId = Option.flatMap(Record.get(args, "id"), nonEmptyText);
  if (Option.isNone(maybeId)) {
    return Result.fail(`${schema.provider}.${schema.name} ${action} requires a non-empty string id.`);
  }
  return Result.flatMap(requirePermission(op.requires), (permission) => {
    const checks: Array<ConnectorPermissionCheck> = [
      {
        provider: schema.provider,
        resourceType: schema.name,
        permission,
        instance: maybeId.value,
        maybeParentInstance: Option.none(),
        matchMode: Option.contains(op.maybeAuthorizeAt, "createdIn") ? "named-only" : "exact-or-wildcard",
        maybeArgKey: Option.some("id"),
      },
    ];
    for (const idArg of op.idArguments) {
      const maybePresent = Option.flatMap(Record.get(args, idArg.argument), Option.fromUndefinedOr);
      if (Option.isNone(maybePresent)) continue;
      const maybeArgId = Option.flatMap(Option.fromNullOr(maybePresent.value), nonEmptyText);
      if (Option.isNone(maybeArgId)) {
        return Result.fail(`${schema.provider}.${schema.name} ${action} argument "${idArg.argument}" must be a non-empty string id.`);
      }
      if (idArg.permission.trim().length === 0) {
        return Result.fail(`${schema.provider}.${schema.name} ${action} argument "${idArg.argument}" declares no required permission.`);
      }
      checks.push({
        provider: schema.provider,
        resourceType: idArg.resourceType,
        permission: idArg.permission,
        instance: maybeArgId.value,
        maybeParentInstance: Option.none(),
        matchMode: "exact-or-wildcard",
        maybeArgKey: Option.some(idArg.argument),
      });
    }
    return Result.succeed(checks);
  });
};

/**
 * Whether a call is a verified CI job of this organization emitting low-cardinality CI/CD metrics
 * (`observability.metric` `ingestBatch` with `id: "cicd"`) to a connection resolved via repository binding or org
 * default (never an explicit connector override). Evaluated purely in org code with zero connector grants.
 */
export const isBuiltInCiTelemetryIngest = (input: {
  readonly caller: CliCaller;
  readonly provider: string;
  readonly resourceType: string;
  readonly action: string;
  readonly source: "explicit" | "binding" | "default";
  readonly args: Readonly<Record<string, unknown>>;
}): boolean =>
  (input.caller.kind === "job" || input.caller.kind === "ci-job") &&
  (input.source === "binding" || input.source === "default") &&
  input.provider === OBSERVABILITY_PROVIDER &&
  input.resourceType === OBSERVABILITY_METRIC_RESOURCE &&
  input.action === OBSERVABILITY_INGEST_BATCH_ACTION &&
  Option.contains(Record.get(input.args, "id"), CICD_TELEMETRY_NAMESPACE);

interface TaggedGrant {
  readonly source: string;
  readonly grant: ResourceGrantPermission;
}

const matchesGrantTarget = (grant: ResourceGrantPermission, connectorMount: string, check: ConnectorPermissionCheck): boolean => {
  if (grant.connectorMount !== connectorMount) return false;
  if (grant.resourceType !== check.resourceType) return false;
  if (grant.provider !== "" && check.provider !== "" && grant.provider !== check.provider) return false;
  if (!grant.permissions.includes(check.permission)) return false;

  const grantLower = grant.instance.toLowerCase();
  const isExact = grant.instance !== "*" && (grantLower === check.instance.toLowerCase() || Option.contains(grant.maybeImmutableId, check.instance));
  const isParentMatch =
    grant.instance !== "*" &&
    Option.exists(check.maybeParentInstance, (parent) => grantLower === parent.toLowerCase() || Option.contains(grant.maybeImmutableId, parent));

  switch (check.matchMode) {
    case "wildcard-only":
      return grant.instance === "*";
    case "named-only":
      return isExact;
    case "exact-or-wildcard":
      return grant.instance === "*" || isExact || isParentMatch;
  }
};

/**
 * Resolves a resource's declared immutable ID from matching grants and `declaredResources`.
 * Returns `Result.fail(...)` if two matching declarations disagree on the immutable ID (fail-closed).
 */
export const resolveImmutableId = (input: {
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly matchedGrants: ReadonlyArray<ResourceGrantPermission>;
  readonly connectorMount: string;
  readonly provider: string;
  readonly resourceType: string;
  readonly instance: string;
}): Result.Result<Option.Option<string>, string> => {
  if (input.instance === "*") return Result.succeed(Option.none());
  const pins = new Set<string>();
  const lower = input.instance.toLowerCase();

  for (const grant of input.matchedGrants) {
    if (grant.instance === "*" || Option.isNone(grant.maybeImmutableId)) continue;
    if (grant.instance.toLowerCase() === lower || grant.maybeImmutableId.value === input.instance) {
      pins.add(grant.maybeImmutableId.value);
    }
  }
  for (const resource of input.declaredResources) {
    if (
      resource.connector.mount === input.connectorMount &&
      resource.resourceType === input.resourceType &&
      (resource.provider === "" || input.provider === "" || resource.provider === input.provider) &&
      resource.id !== "*" &&
      Option.isSome(resource.maybeImmutableId) &&
      (resource.id.toLowerCase() === lower || resource.maybeImmutableId.value === input.instance)
    ) {
      pins.add(resource.maybeImmutableId.value);
    }
  }

  if (pins.size > 1) {
    return Result.fail(`Conflicting immutable ID declarations for ${input.connectorMount}/${input.resourceType} "${input.instance}".`);
  }
  return Result.succeed(Array.head([...pins]));
};

/** Resolves an immutable ID for an internal organization action from `declaredResources`, falling back to `id`. */
export const resolveDeclaredImmutableId = (
  declaredResources: ReadonlyArray<OrganizationResource>,
  input: {
    readonly connectorMount: string;
    readonly provider: string;
    readonly resourceType: string;
    readonly id: string;
  },
): string => {
  const resolved = resolveImmutableId({
    declaredResources,
    matchedGrants: [],
    connectorMount: input.connectorMount,
    provider: input.provider,
    resourceType: input.resourceType,
    instance: input.id,
  });
  return Result.isSuccess(resolved) ? Option.getOrElse(resolved.success, () => input.id) : input.id;
};

const isResourceEnabled = (maybeEnabled: Option.Option<ReadonlyArray<EnabledResourceEntry>>, provider: string, resourceType: string): boolean => {
  if (Option.isNone(maybeEnabled)) return true;
  return maybeEnabled.value.some((one) => one.resourceType === resourceType && (provider === "" || one.provider === provider));
};

/**
 * Purely evaluates a caller's candidate `grants` against every required `ConnectorPermissionCheck`, enforces enabled
 * resource types on the connection, and rewrites target `id` / `idArguments` to immutable IDs where declared.
 */
export const evaluateResourceGrantChecks = (input: {
  readonly principalLabel: string;
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  readonly grants: ReadonlyArray<TaggedGrant>;
  readonly connectorMount: string;
  readonly checks: ReadonlyArray<ConnectorPermissionCheck>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly maybeEnabledResources: Option.Option<ReadonlyArray<EnabledResourceEntry>>;
}): ConnectorAuthzDecision => {
  const maybeFirstCheck = Array.head(input.checks);
  if (Option.isNone(maybeFirstCheck)) {
    return { status: "refused", reason: "No permission checks were resolved for this call." };
  }
  const resolvedArgs: Record<string, unknown> = { ...input.args };
  let primaryMatchedBy = input.principalLabel;
  let resolvedInstance = maybeFirstCheck.value.instance;

  for (const [index, check] of input.checks.entries()) {
    if (!isResourceEnabled(input.maybeEnabledResources, check.provider, check.resourceType)) {
      return { status: "refused", reason: `${check.resourceType} is not enabled on this connection.` };
    }
    const matching = input.grants.filter(({ grant }) => matchesGrantTarget(grant, input.connectorMount, check));
    if (matching.length === 0) {
      return {
        status: "refused",
        reason: `${input.principalLabel} is not authorized for "${check.permission}" on ${check.resourceType} "${check.instance}".`,
      };
    }
    if (index === 0) {
      const maybeFirst = Array.head(matching);
      if (Option.isSome(maybeFirst)) primaryMatchedBy = maybeFirst.value.source;
    }
    const resolvedPin = resolveImmutableId({
      declaredResources: input.declaredResources,
      matchedGrants: matching.map(({ grant }) => grant),
      connectorMount: input.connectorMount,
      provider: check.provider,
      resourceType: check.resourceType,
      instance: check.instance,
    });
    if (Result.isFailure(resolvedPin)) {
      return { status: "refused", reason: resolvedPin.failure };
    }
    const effectiveId = Option.getOrElse(resolvedPin.success, () => check.instance);
    if (index === 0) resolvedInstance = effectiveId;
    if (Option.isSome(check.maybeArgKey)) {
      resolvedArgs[check.maybeArgKey.value] = effectiveId;
    }
  }

  return {
    status: "allowed",
    matchedBy: primaryMatchedBy,
    resolvedArgs,
    resolvedInstance,
  };
};

/** Purely evaluates whether a workflow's declared `workflowGrants` authorize `checks` on `connectorMount`. */
export const evaluateWorkflowGrantChecks = (input: {
  readonly policy: OrganizationAuthzPolicy;
  readonly workflow: string;
  readonly connectorMount: string;
  readonly checks: ReadonlyArray<ConnectorPermissionCheck>;
  readonly args: Readonly<Record<string, unknown>>;
  readonly maybeEnabledResources: Option.Option<ReadonlyArray<EnabledResourceEntry>>;
}): ConnectorAuthzDecision => {
  const grants: Array<TaggedGrant> = [];
  for (const rule of input.policy.workflowGrants) {
    if (rule.workflow !== input.workflow) continue;
    for (const grant of rule.resourceGrants) {
      grants.push({ source: `workflow:${rule.workflow}`, grant });
    }
  }
  return evaluateResourceGrantChecks({
    principalLabel: `workflow:${input.workflow}`,
    declaredResources: input.policy.declaredResources,
    grants,
    connectorMount: input.connectorMount,
    checks: input.checks,
    args: input.args,
    maybeEnabledResources: input.maybeEnabledResources,
  });
};

const collectCallerGrants = async (
  ctx: TeamAuthCtx,
  input: {
    readonly organization: string;
    readonly caller: CliCaller;
    readonly policy: OrganizationAuthzPolicy;
    readonly teamsModule: string;
  },
): Promise<ReadonlyArray<TaggedGrant>> => {
  const { caller, policy } = input;
  const grants: Array<TaggedGrant> = [];
  if (caller.kind === "person") {
    const effectiveTeams = await resolvePersonTeams(ctx, {
      organization: input.organization,
      person: caller,
      policy: policy.teamPolicy,
      teamsModule: input.teamsModule,
    });
    for (const teamName of effectiveTeams) {
      const maybeTeam = Record.get(policy.teamPolicy.teamsByName, teamName);
      if (Option.isNone(maybeTeam)) continue;
      for (const grant of maybeTeam.value.resourceGrants) {
        grants.push({ source: `team:${teamName}`, grant });
      }
    }
    return grants;
  }

  if (caller.kind === "worker") {
    for (const rule of policy.workflowGrants) {
      if (rule.workflow !== caller.workflow) continue;
      for (const grant of rule.resourceGrants) {
        grants.push({ source: `workflow:${rule.workflow}`, grant });
      }
    }
    return grants;
  }

  if (caller.kind === "job") {
    for (const rule of policy.repositoryGrants) {
      if (rule.scope !== "deploy") continue;
      if (rule.repositoryId !== caller.job.repository.id) continue;
      if (Option.isSome(rule.maybeEnvironment) && rule.maybeEnvironment.value !== caller.job.environment) continue;
      for (const grant of rule.resourceGrants) {
        grants.push({ source: `repository:${rule.repositoryId}`, grant });
      }
    }
    return grants;
  }

  // Narrow shared-pipeline CI job (`ci-job`): strictly matches `scope: "ci"` rules, NEVER deploy-only `scope: "deploy"` rules.
  for (const rule of policy.repositoryGrants) {
    if (rule.scope !== "ci") continue;
    if (rule.repositoryId !== caller.job.repository.id) continue;
    for (const grant of rule.resourceGrants) {
      grants.push({ source: `ci-job:${rule.repositoryId}`, grant });
    }
  }
  return grants;
};

/**
 * Authorizes an authenticated caller (`person`, deploy `job`, or narrow `ci-job`) to invoke a connector action
 * purely in organization code (reading Convex DB only for dynamic human team memberships).
 *
 * Returns outgoing `resolvedArgs` with target resource IDs rewritten to immutable IDs where declared.
 */
export const authorizeConnectorAction = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">,
  input: {
    readonly organization: string;
    readonly settings: OrganizationAuthzSettings;
    readonly caller: CliCaller;
    readonly connectorMount: string;
    readonly schema: ConnectorActionSchema;
    readonly action: string;
    readonly source: "explicit" | "binding" | "default";
    readonly args: Readonly<Record<string, unknown>>;
    readonly maybeEnabledResources: Option.Option<ReadonlyArray<EnabledResourceEntry>>;
  },
): Promise<ConnectorAuthzDecision> => {
  const { organization, settings, caller, connectorMount, schema, action, source, args, maybeEnabledResources } = input;

  if (LAUNCHER_ONLY_ACTIONS.has(action)) {
    return { status: "refused", reason: `Action ${action} is reserved for the compute launcher and cannot be called directly.` };
  }

  const ownerResolved = applyCallerOwner({ schema, action, caller, args });
  if (Result.isFailure(ownerResolved)) {
    return { status: "refused", reason: ownerResolved.failure };
  }
  const argsWithOwner = ownerResolved.success;

  if (
    (caller.kind === "job" || caller.kind === "ci-job") &&
    isBuiltInCiTelemetryIngest({ caller, provider: schema.provider, resourceType: schema.name, action, source, args: argsWithOwner })
  ) {
    if (!isResourceEnabled(maybeEnabledResources, schema.provider, schema.name)) {
      return { status: "refused", reason: `${schema.name} is not enabled on this connection.` };
    }
    return {
      status: "allowed",
      matchedBy: `ci-telemetry:${caller.job.repository.id}`,
      resolvedArgs: { ...argsWithOwner },
      resolvedInstance: CICD_TELEMETRY_NAMESPACE,
    };
  }

  const parsedChecks = extractPermissionChecks(schema, action, args);
  if (Result.isFailure(parsedChecks)) {
    return { status: "refused", reason: parsedChecks.failure };
  }
  const checks = parsedChecks.success;

  const maybePolicy = effectiveAuthzPolicy(organization, settings);
  const grants = Option.isSome(maybePolicy)
    ? await collectCallerGrants(ctx, {
        organization,
        caller,
        policy: maybePolicy.value,
        teamsModule: settings.teamsModule,
      })
    : [];
  const declaredResources = Option.match(maybePolicy, {
    onNone: (): ReadonlyArray<OrganizationResource> => [],
    onSome: (policy) => policy.declaredResources,
  });

  const decision = evaluateResourceGrantChecks({
    principalLabel: caller.holder,
    declaredResources,
    grants,
    connectorMount,
    checks,
    args: argsWithOwner,
    maybeEnabledResources,
  });
  if (decision.status === "allowed") return decision;

  // Optional org-specific extension authorizer (e.g., DB-enrolled private targets) when static grants did not match.
  const maybeFirstCheck = Array.head(checks);
  if (Option.isSome(settings.maybeAuthorizeGrant) && Option.isSome(maybeFirstCheck) && checks.every((check) => check.matchMode !== "wildcard-only")) {
    const resolvedArgs: Record<string, unknown> = { ...argsWithOwner };
    let matchedBy = caller.holder;
    let resolvedInstance = maybeFirstCheck.value.instance;
    let allAllowed = true;
    for (const [index, check] of checks.entries()) {
      if (!isResourceEnabled(maybeEnabledResources, check.provider, check.resourceType)) {
        return { status: "refused", reason: `${check.resourceType} is not enabled on this connection.` };
      }
      const maybeAllowed = await settings.maybeAuthorizeGrant.value(ctx, {
        caller,
        connectorMount,
        provider: check.provider,
        resourceType: check.resourceType,
        instance: check.instance,
        permission: check.permission,
      });
      if (Option.isNone(maybeAllowed)) {
        allAllowed = false;
        break;
      }
      const effectiveId = Option.getOrElse(maybeAllowed.value.maybeImmutableId, () => check.instance);
      if (index === 0) {
        matchedBy = maybeAllowed.value.matchedBy;
        resolvedInstance = effectiveId;
      }
      if (Option.isSome(check.maybeArgKey)) {
        resolvedArgs[check.maybeArgKey.value] = effectiveId;
      }
    }
    if (allAllowed) {
      return { status: "allowed", matchedBy, resolvedArgs, resolvedInstance };
    }
  }

  return decision;
};

/**
 * Resolves any unpinned target argument IDs (`id` and `idArguments`) on an already-authorized connector action by
 * invoking the connector resource module's optional `resolve({ connection, organization, name })` action when
 * `resolveImmutableId` found no static declared immutable ID.
 *
 * - Skips any argument already pinned statically by `declaredResources` or grant `immutableId`.
 * - Fails closed on `not_found` or `refused`.
 * - Falls back cleanly to the caller-provided name when the connector module does not expose `resolve`.
 */
export const resolveAuthorizedActionImmutableIds = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runAction">,
  components: Readonly<Record<string, object>>,
  input: {
    readonly organization: string;
    readonly settings: OrganizationAuthzSettings;
    readonly connectorMount: string;
    readonly componentConnection: string;
    readonly schema: ConnectorActionSchema;
    readonly action: string;
    readonly originalArgs: Readonly<Record<string, unknown>>;
    readonly decision: Extract<ConnectorAuthzDecision, { readonly status: "allowed" }>;
    readonly maybeResolveModule: Option.Option<(provider: string, resourceType: string) => Option.Option<string>>;
  },
): Promise<ConnectorAuthzDecision> => {
  if (input.decision.matchedBy.startsWith("ci-telemetry:")) return input.decision;
  const parsedChecks = extractPermissionChecks(input.schema, input.action, input.decision.resolvedArgs);
  if (Result.isFailure(parsedChecks)) return input.decision;
  const maybePolicy = effectiveAuthzPolicy(input.organization, input.settings);
  const declaredResources = Option.match(maybePolicy, {
    onNone: (): ReadonlyArray<OrganizationResource> => [],
    onSome: (policy) => policy.declaredResources,
  });

  const resolvedArgs: Record<string, unknown> = { ...input.decision.resolvedArgs };
  let resolvedInstance = input.decision.resolvedInstance;

  for (const [index, check] of parsedChecks.success.entries()) {
    if (Option.isNone(check.maybeArgKey) || check.instance === "*") continue;
    const argKey = check.maybeArgKey.value;
    // Static grant or declared-resource pin already rewrote this argument.
    if (resolvedArgs[argKey] !== input.originalArgs[argKey]) continue;
    const staticPin = resolveImmutableId({
      declaredResources,
      matchedGrants: [],
      connectorMount: input.connectorMount,
      provider: check.provider,
      resourceType: check.resourceType,
      instance: check.instance,
    });
    if (Result.isFailure(staticPin)) return { status: "refused", reason: staticPin.failure };
    if (Option.isSome(staticPin.success)) continue;

    const maybeModule =
      check.resourceType === input.schema.name
        ? Option.some(input.schema.module)
        : Option.flatMap(input.maybeResolveModule, (lookup) => lookup(check.provider, check.resourceType));
    if (Option.isNone(maybeModule)) continue;

    const resolution = await resolveConnectorImmutableId(ctx, components, {
      mount: input.connectorMount,
      module: maybeModule.value,
      connection: input.componentConnection,
      organization: input.organization,
      name: check.instance,
    });
    switch (resolution.status) {
      case "resolved":
        resolvedArgs[argKey] = resolution.immutableId;
        if (index === 0) resolvedInstance = resolution.immutableId;
        break;
      case "unsupported":
        break;
      case "not_found":
        return { status: "refused", reason: `${check.resourceType} "${check.instance}" was not found.` };
      case "refused":
        return {
          status: "refused",
          reason: resolution.reason.trim().length > 0 ? resolution.reason : `Could not resolve ${check.resourceType} "${check.instance}".`,
        };
    }
  }

  return {
    ...input.decision,
    resolvedArgs,
    resolvedInstance,
  };
};

/**
 * Authorizes a verified deploy CI job (`caller.kind === "job"`) to request a scoped credential via `connectors:issue`
 * purely in organization code.
 */
export const authorizeConnectorIssue = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">,
  input: {
    readonly organization: string;
    readonly settings: OrganizationAuthzSettings;
    readonly caller: Extract<CliCaller, { readonly kind: "job" }>;
    readonly connectorMount: string;
    readonly grant: {
      readonly resourceType: string;
      readonly instance: string;
      readonly permission: string;
    };
    readonly maybeEnabledResources: Option.Option<ReadonlyArray<EnabledResourceEntry>>;
  },
): Promise<ConnectorIssueAuthzDecision> => {
  const { organization, settings, caller, connectorMount, grant, maybeEnabledResources } = input;
  const check: ConnectorPermissionCheck = {
    provider: "",
    resourceType: grant.resourceType,
    permission: grant.permission,
    instance: grant.instance,
    maybeParentInstance: Option.none(),
    matchMode: "exact-or-wildcard",
    maybeArgKey: Option.some("id"),
  };
  const maybePolicy = effectiveAuthzPolicy(organization, settings);
  const grants = Option.isSome(maybePolicy)
    ? await collectCallerGrants(ctx, {
        organization,
        caller,
        policy: maybePolicy.value,
        teamsModule: settings.teamsModule,
      })
    : [];
  const declaredResources = Option.match(maybePolicy, {
    onNone: (): ReadonlyArray<OrganizationResource> => [],
    onSome: (policy) => policy.declaredResources,
  });

  const decision = evaluateResourceGrantChecks({
    principalLabel: caller.holder,
    declaredResources,
    grants,
    connectorMount,
    checks: [check],
    args: { id: grant.instance },
    maybeEnabledResources,
  });
  if (decision.status === "allowed") {
    return {
      status: "allowed",
      matchedBy: decision.matchedBy,
      resolvedGrant: {
        resourceType: grant.resourceType,
        instance: decision.resolvedInstance,
        permission: grant.permission,
      },
    };
  }

  if (Option.isSome(settings.maybeAuthorizeGrant)) {
    if (!isResourceEnabled(maybeEnabledResources, "", grant.resourceType)) {
      return { status: "refused", reason: `${grant.resourceType} is not enabled on this connection.` };
    }
    const maybeAllowed = await settings.maybeAuthorizeGrant.value(ctx, {
      caller,
      connectorMount,
      provider: "",
      resourceType: grant.resourceType,
      instance: grant.instance,
      permission: grant.permission,
    });
    if (Option.isSome(maybeAllowed)) {
      return {
        status: "allowed",
        matchedBy: maybeAllowed.value.matchedBy,
        resolvedGrant: {
          resourceType: grant.resourceType,
          instance: Option.getOrElse(maybeAllowed.value.maybeImmutableId, () => grant.instance),
          permission: grant.permission,
        },
      };
    }
  }

  return decision;
};

/**
 * Resolves a connector's `ConnectorActionSchema` from its `connection:schema` query by `(connectorMount, module)`.
 * Fails closed (`Option.none()`) when `connection:schema` is unavailable or declares no resource type for `module`.
 */
export const resolveConnectorSchemaAction = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">,
  components: Readonly<Record<string, object>>,
  input: {
    readonly connectorMount: string;
    readonly module: string;
  },
): Promise<Option.Option<ConnectorActionSchema>> => {
  const maybeSchemaQuery = findComponentFunction<"query">(components, {
    mount: input.connectorMount,
    module: "connection",
    name: "schema",
  });
  if (Option.isNone(maybeSchemaQuery)) return Option.none();
  try {
    const raw = await ctx.runQuery(maybeSchemaQuery.value, {});
    const maybeProviders = Schema.decodeUnknownOption(ConnectorSchemaPayload)(raw);
    if (Option.isNone(maybeProviders)) return Option.none();
    for (const providerSchema of maybeProviders.value) {
      const maybeResourceType = Array.findFirst(providerSchema.resourceTypes, (rt) => rt.module === input.module);
      if (Option.isSome(maybeResourceType)) {
        const rt = maybeResourceType.value;
        return Option.some({
          provider: providerSchema.provider,
          name: rt.name,
          module: rt.module,
          requires: rt.requires,
          createTakesOwner: specTakesOwner(rt.spec, rt.idParts),
          operations: rt.operations.map((op) => ({
            name: op.name,
            requires: op.requires,
            maybeAuthorizeAt: op.authorizeAt,
            maybeExecution: op.execution,
            ownerTarget: operationOwnerTarget(op.args, op.idArguments, rt.idParts),
            idArguments: op.idArguments,
          })),
          maybeIdParts: rt.idParts,
        });
      }
    }
    return Option.none();
  } catch {
    return Option.none();
  }
};

/** Reads the enabled `(provider, resourceType)` list for one connection from `connection:forOrganization`. */
export const readConnectionEnabledResources = async (
  ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery">,
  components: Readonly<Record<string, object>>,
  input: {
    readonly organization: string;
    readonly connectorMount: string;
    readonly componentConnection: string;
  },
): Promise<Option.Option<ReadonlyArray<EnabledResourceEntry>>> => {
  const maybeForOrg = findComponentFunction<"query">(components, {
    mount: input.connectorMount,
    module: "connection",
    name: "forOrganization",
  });
  if (Option.isNone(maybeForOrg)) return Option.none();
  try {
    const maybeRows = Schema.decodeUnknownOption(ListedConnections)(await ctx.runQuery(maybeForOrg.value, { organization: input.organization }));
    return Option.flatMap(maybeRows, (list) =>
      Option.flatMap(
        Array.findFirst(list, (one) => one.connection === input.componentConnection),
        (row) => row.resources,
      ),
    );
  } catch {
    return Option.none();
  }
};
