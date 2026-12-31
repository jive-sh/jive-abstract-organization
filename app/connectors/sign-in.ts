import type { OrganizationWorkflow, resourceTables } from "@jive-sh/workflow-platform";
import {
  actionGeneric,
  queryGeneric,
  type ActionBuilder,
  type DataModelFromSchemaDefinition,
  type GenericDataModel,
  type GenericQueryCtx,
  type QueryBuilder,
  type SchemaDefinition,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { accountStatus, flatSetupStepDescriptor, setupStepState, type SetupStepDescriptor } from "jive-abstract-connector";
import { Array, Option, Record, Result, Schema } from "effect";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { sourceRepositoryOf } from "../dependencies/source-repository";
import type { keyTables } from "../keys/index";
import type { SessionSyncAuthCtx, sessionSyncTables } from "../session-sync/index";
import { authorizePersonCapability, type OrganizationResource, type TeamAuthCtx, type TeamAuthSettings, type teamTables } from "../teams/index";
import { callerOfCall } from "./caller";
import { readStoredCliState } from "./cli-state";
import type { connectorCliTables } from "./cli-tables";
import { componentFunction, findComponentFunction } from "./component-function";
import {
  canonicalConnectionIdOf,
  connectDeclarationValidator,
  connectOptionValidator,
  flatStepsForOption,
  matchConnectOption,
  NO_SIGN_IN,
  readConnectOptions,
  readSetupStepDescriptors,
  resolveConnectOption,
  setupStepsForOption,
  singleDeclarationOf,
  validInputs,
  type ConnectDeclaration,
  type ConnectOption,
} from "./connect-declaration";
import { ListedConnection, ProvidedTypesWithPermissions, Refused } from "./connection-answers";
import { DevicePoll, DeviceStart, DeviceStarted, deviceStepOf, deviceStepValidator } from "./device-sign-in";
import { registerEdgeWebhookRoute } from "./edge-routes";
import type { InstalledConnector } from "./inventory";
import { passkeySetupOf, passkeySetupValidator, SetupStep } from "./passkey";
import { signInReachOf } from "./reach";
import type { RepositoryAccounts } from "./repository-accounts";
import { NOOP_CONNECTOR_TELEMETRY_EMITTER, type ConnectorSignInOutcome, type ConnectorTelemetryEmitter } from "./telemetry";
import {
  neededByResource,
  neededByValidator,
  neededForByResource,
  usedByItem,
  usedByItemsConnection,
  type ConnectionUsageTarget,
  type UsedByItem,
} from "./usage";

/**
 * THE APP'S CONNECTORS FLOW on the organization's own server, for a person whose access token Jive's server signed: the
 * organization's connectors grouped by the provider each implements (`groups`, any member), and a sign-in to one of them
 * (`startSignIn`, then `pollSignIn`, owners only), each the shape Jive's server answered before the move
 * (`organizations:connectorGroups`, `connections:start` and `connections:poll` in jive-sh/server), with each connector's
 * mount added. Device codes and direct credentials go to the connector's component, which seals the credential
 * under this server's key. A sign-in that needs a redirect back (`oauth-pkce`) is refused here until Jive's common
 * redirect route exists.
 */

type SignInModel = DataModelFromSchemaDefinition<
  SchemaDefinition<
    typeof teamTables & typeof keyTables & typeof connectorCliTables & typeof sessionSyncTables & Pick<typeof resourceTables, "resourceBindings">,
    true
  >
>;

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;
const query: QueryBuilder<SignInModel, "public"> = queryGeneric;

const requestedResource = v.object({
  provider: v.string(),
  resourceType: v.string(),
});
const resourcePermission = v.object({
  ...requestedResource.fields,
  label: v.string(),
  description: v.string(),
  permissions: v.array(v.string()),
  permissionCapabilities: v.optional(v.record(v.string(), v.array(v.string()))),
  neededFor: v.array(v.string()),
  neededBy: v.optional(neededByValidator),
});
const linkedConnector = v.object({
  connectionId: v.string(),
  canonicalId: v.optional(v.string()),
  method: v.optional(v.string()),
  accountName: v.union(v.string(), v.null()),
  /** The connection's resources, or null while nothing lists them: no connector's listing runs here yet, so the app shows them as unknown. */
  resources: v.union(
    v.array(
      v.object({
        type: v.string(),
        id: v.string(),
        name: v.string(),
        url: v.optional(v.string()),
      }),
    ),
    v.null(),
  ),
  enabled: v.array(requestedResource),
  /** Human-readable consumer labels (e.g. `"Organization repository"`, workflow names) currently bound to this connection. */
  usedBy: v.array(v.string()),
  usedByItems: v.optional(v.array(usedByItem)),
  /** Whether the account works, as its connector says. Absent for a connector older than jive-abstract-connector 0.14.0, which says nothing. */
  status: v.optional(accountStatus),
  /** What a person does at the connector's own system after signing in, and whether it is done. */
  setup: v.optional(v.array(setupStepState)),
  passkeySetup: v.optional(passkeySetupValidator),
  flatSteps: v.optional(v.array(flatSetupStepDescriptor)),
});
const groupedConnector = v.object({
  mount: v.string(),
  system: v.string(),
  name: v.string(),
  connectHosts: v.array(v.union(v.literal("app"), v.literal("extension"))),
  connect: v.union(connectDeclarationValidator, v.null()),
  connectOptions: v.array(connectOptionValidator),
  resourceTypes: v.array(v.string()),
  resourcePermissions: v.array(resourcePermission),
  connections: v.array(linkedConnector),
  repositories: v.optional(
    v.array(
      v.object({
        id: v.string(),
        name: v.string(),
        connectionId: v.union(v.string(), v.null()),
      }),
    ),
  ),
});
export const connectorGroupsValidator = v.object({
  canConnect: v.boolean(),
  installBlocked: v.optional(v.string()),
  categories: v.array(
    v.object({
      kind: v.string(),
      name: v.string(),
      connectors: v.array(groupedConnector),
    }),
  ),
});
type GroupedConnector = Infer<typeof groupedConnector>;
type Category = Infer<typeof connectorGroupsValidator>["categories"][number];
type LinkedConnector = Infer<typeof linkedConnector>;
type ResourcePermission = Infer<typeof resourcePermission>;

/** One account as its connector lists it (`connection.forOrganization`). One older than jive-abstract-connector 0.14.0 says no status and no setup. */
const AttachedAccount = Schema.Struct({
  ...ListedConnection.fields,
  account: Schema.Struct({ id: Schema.OptionFromOptionalKey(Schema.String), name: Schema.String }),
  status: Schema.OptionFromOptionalKey(
    Schema.Union([
      Schema.Struct({ _tag: Schema.Literal("Connected") }),
      Schema.Struct({
        _tag: Schema.Literal("SetupIncomplete"),
        missing: Schema.mutable(Schema.Array(Schema.String)),
      }),
      Schema.Struct({ _tag: Schema.Literal("SignInExpired") }),
    ]),
  ),
  setup: Schema.OptionFromOptionalKey(Schema.Array(SetupStep)),
});
const PermissionCapabilities = Schema.Record(Schema.String, Schema.mutable(Schema.Array(Schema.String)));
const SchemaResourcePermissions = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    resourceTypes: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        label: Schema.String,
        description: Schema.String,
        permissions: Schema.Array(Schema.String),
        permissionCapabilities: Schema.optionalKey(PermissionCapabilities),
      }),
    ),
  }),
);
const RequestAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("ready"), warning: Schema.String }), Refused]);
const ConnectAnswer = Schema.Union([Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.NonEmptyString }), Refused]);
const encodeSetup = Schema.encodeSync(Schema.mutable(Schema.Array(SetupStep)));
/** The app shows null as unknown. */
const encodeUnknownResources = Schema.encodeSync(Schema.Struct({ resources: Schema.OptionFromNullOr(Schema.Never) }));

const setupStepToDescriptor = (step: SetupStep): SetupStepDescriptor =>
  step._tag === "OrganizationPasskey"
    ? { _tag: "OrganizationPasskey", step: step.step, rpId: step.rpId }
    : {
        _tag: "OrganizationSshKey",
        step: step.step,
        ...Record.getSomes({ canAutomate: step.canAutomate }),
      };

const linkedConnectorOf = (input: {
  readonly mount: string;
  readonly connectorName: string;
  readonly connectOptions: ReadonlyArray<ConnectOption>;
  readonly hasPermissions: boolean;
  readonly attached: typeof AttachedAccount.Type;
  readonly maybeOrgSshPublicKey: Option.Option<string>;
  readonly usedByItems: Array<UsedByItem>;
}): LinkedConnector => {
  const {
    mount,
    connectorName,
    connectOptions,
    hasPermissions,
    attached: { connection, account, method, resources, status, setup },
    maybeOrgSshPublicKey,
    usedByItems,
  } = input;
  const maybeSetup = Option.map(Option.filter(setup, Array.isReadonlyArrayNonEmpty), (steps) =>
    steps.map((step) => (step._tag === "OrganizationSshKey" && Option.isNone(step.sshPublicKey) ? { ...step, sshPublicKey: maybeOrgSshPublicKey } : step)),
  );
  const maybeCanonicalId = canonicalConnectionIdOf({
    options: connectOptions,
    maybeMethod: method,
    maybeVendorId: account.id,
    fallbackVendorId: account.name,
  });
  const maybeMatchedOption = matchConnectOption(connectOptions, method);
  const liveSetupDescriptors = Option.match(maybeSetup, {
    onNone: () => [],
    onSome: (steps) => steps.map(setupStepToDescriptor),
  });
  const maybeFlatSteps = Option.map(maybeMatchedOption, (option) =>
    flatStepsForOption({
      connectorName,
      option,
      hasPermissions,
      setupSteps: liveSetupDescriptors,
    }),
  );
  return {
    connectionId: `${mount}:${connection}`,
    ...Record.getSomes({ canonicalId: maybeCanonicalId }),
    accountName: account.name,
    ...encodeUnknownResources({ resources: Option.none() }),
    enabled: [...Option.getOrElse(resources, () => [])],
    usedBy: usedByItems.map(({ label }) => label),
    usedByItems,
    ...Record.getSomes({ method }),
    ...Record.getSomes({ status }),
    ...Record.getSomes({
      setup: Option.map(maybeSetup, (steps) => encodeSetup([...steps])),
    }),
    ...Record.getSomes({
      passkeySetup: Option.flatMap(maybeSetup, passkeySetupOf),
    }),
    ...Record.getSomes({ flatSteps: maybeFlatSteps }),
  };
};
const oauthStep = v.object({
  kind: v.literal("oauth-pkce"),
  authorizationUrl: v.string(),
  expiresAt: v.number(),
  pollAfterMs: v.number(),
});
export const signInResultValidator = v.union(
  v.object({
    status: v.literal("waiting"),
    requestId: v.string(),
    step: v.union(deviceStepValidator, oauthStep),
  }),
  v.object({
    status: v.literal("completed"),
    step: v.object({ kind: v.literal("done"), connectionId: v.string() }),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
type SignInResult = Infer<typeof signInResultValidator>;
type SignInRefused = Extract<SignInResult, { readonly status: "refused" }>;

const refused = (reason: string): SignInRefused => ({
  status: "refused",
  reason,
});
const UNAVAILABLE = refused("This connector sign-in is unavailable.");
const EXPIRED = refused("This connector sign-in expired. Start it again.");
const NOT_AN_OWNER = refused("Only an owner of this organization may connect it.");
const AWAITS_REDIRECT = refused("This connector signs in through a redirect back to Jive, which organization servers don't take yet.");

const usesDeviceCode = ({ steps }: ConnectDeclaration): boolean => Option.exists(Array.head(steps), ({ kind }) => kind === "device-code");
const takesCredential = ({ steps }: ConnectDeclaration): boolean => Option.exists(Array.head(steps), ({ kind }) => kind === "done");
const signsInHere = (option: ConnectDeclaration): boolean => usesDeviceCode(option) || takesCredential(option);
const awaitsRedirect = ({ steps }: ConnectDeclaration): boolean => Option.exists(Array.head(steps), ({ kind }) => kind === "oauth-pkce");
const methodKindOf = (option: ConnectDeclaration): string => {
  if (takesCredential(option)) return "credential";
  if (usesDeviceCode(option)) return "device-code";
  if (awaitsRedirect(option)) return "oauth-pkce";
  return "unknown";
};

const kindName = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll("-", " ");

export const signInFunctions = (
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
    readonly declaredResources: ReadonlyArray<OrganizationResource>;
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
    /** Why this organization takes no new connector, for the app to show. */
    readonly maybeInstallBlocked: Option.Option<string>;
  },
  emitTelemetry: ConnectorTelemetryEmitter = NOOP_CONNECTOR_TELEMETRY_EMITTER,
) => {
  const { organization, components, maybeRepositoryAccounts } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);
  const connection = (mount: string, name: "types" | "forOrganization" | "request") =>
    componentFunction<"query">(components, {
      mount,
      module: "connection",
      name,
    });
  const findInstalled = (mount: string) => Array.findFirst(input.installed, (one) => one.mount === mount);

  /** The account of the authorized connector manager signing in, as their session/token names it; anyone else is refused. */
  const ownerOf = async (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken: string): Promise<Result.Result<string, SignInRefused>> => {
    const who = await callerOfCall(ctx, {
      organization,
      pipelineIdentities,
      credential: { sessionToken },
    });
    if (who.status !== "allowed") return Result.fail(refused(who.reason));
    if (who.caller.kind !== "person") return Result.fail(NOT_AN_OWNER);
    const allowed = await authorizePersonCapability(ctx, {
      organization,
      person: who.caller,
      teams: input,
      capability: "connectors:manage",
      ownerOnlyFallback: true,
    });
    if (!allowed) return Result.fail(NOT_AN_OWNER);
    return Result.succeed(who.caller.account);
  };
  const refuseAnyoneButMembers = async (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken: string) => {
    const who = await callerOfCall(ctx, {
      organization,
      pipelineIdentities,
      credential: { sessionToken },
    });
    if (who.status !== "allowed" || who.caller.kind !== "person") throw new Error("Only a member of this organization may read its connectors.");
    const canRead = await authorizePersonCapability(ctx, {
      organization,
      person: who.caller,
      teams: input,
      capability: "connectors:read",
      ownerOnlyFallback: false,
    });
    if (!canRead) throw new Error("Only a member of this organization may read its connectors.");
    return who.caller;
  };

  /** Derives selectable resource permissions from `connection.schema`, falling back to `connection.types`. */
  const readResourcePermissions = async (
    ctx: GenericQueryCtx<SignInModel>,
    mount: string,
    types: typeof ProvidedTypesWithPermissions.Type,
    neededForOf: (provider: string, resourceType: string) => Array<string>,
  ): Promise<Array<ResourcePermission>> => {
    const maybeSchema = findComponentFunction<"query">(components, {
      mount,
      module: "connection",
      name: "schema",
    });
    if (Option.isSome(maybeSchema)) {
      try {
        const maybeDecoded = Schema.decodeUnknownOption(SchemaResourcePermissions)(await ctx.runQuery(maybeSchema.value, {}));
        if (Option.isSome(maybeDecoded)) {
          return maybeDecoded.value.flatMap(({ provider, resourceTypes }) =>
            resourceTypes.map((resourceType) => ({
              provider,
              resourceType: resourceType.name,
              label: resourceType.label,
              description: resourceType.description,
              permissions: [...resourceType.permissions],
              ...Record.getSomes({ permissionCapabilities: Option.fromUndefinedOr(resourceType.permissionCapabilities) }),
              neededFor: neededForOf(provider, resourceType.name),
            })),
          );
        }
      } catch {
        // Fall back to `connection.types` for connectors without a readable `connection.schema`.
      }
    }
    return types.map(({ provider, type, permissions }) => ({
      provider,
      resourceType: type,
      label: type,
      description: "",
      permissions: [...Option.getOrElse(permissions, () => [])],
      neededFor: neededForOf(provider, type),
    }));
  };

  return {
    /** The organization's connectors, grouped by the provider each implements, with their connections; any member reads it. */
    groups: query({
      args: { sessionToken: v.string() },
      returns: connectorGroupsValidator,
      handler: async (ctx, args) => {
        const caller = await refuseAnyoneButMembers(ctx, args.sessionToken);
        const state = await readStoredCliState(ctx.db, organization);
        const neededForOf = neededForByResource({
          workflows: input.workflows,
          workflowResourceBindings: state.workflowResourceBindings,
        });
        let maybeCachedSshKey = Option.none<Option.Option<string>>();
        const readOrgSshPublicKey = async (): Promise<Option.Option<string>> => {
          if (Option.isSome(maybeCachedSshKey)) return maybeCachedSshKey.value;
          const maybeLoaded = Option.map(
            Option.fromNullOr(
              await ctx.db
                .query("organizationSshKeys")
                .withIndex("by_organization", (q) => q.eq("organization", organization))
                .unique(),
            ),
            ({ publicKey }) => publicKey,
          );
          maybeCachedSshKey = Option.some(maybeLoaded);
          return maybeLoaded;
        };

        const usageTargets: Array<ConnectionUsageTarget> = [];
        const knownRepositories = Option.isSome(maybeRepositoryAccounts) ? await maybeRepositoryAccounts.value.knownRepositories(ctx) : [];
        const allRepositoryAccounts: Array<{
          readonly id: string;
          readonly name: string;
          readonly connectionId: Option.Option<string>;
        }> = [];
        const described: Array<{
          readonly connector: InstalledConnector;
          readonly connectOptions: Array<ConnectOption>;
          readonly setupStepDescriptors: Array<SetupStepDescriptor>;
          readonly types: typeof ProvidedTypesWithPermissions.Type;
          readonly accounts: ReadonlyArray<typeof AttachedAccount.Type>;
          readonly maybeOrgSshPublicKey: Option.Option<string>;
          readonly resourcePermissions: Array<ResourcePermission>;
          readonly maybeRepositories: Option.Option<Awaited<ReturnType<RepositoryAccounts["list"]>>>;
        }> = [];

        for (const connector of input.installed) {
          const { mount } = connector;
          const types = Schema.decodeUnknownSync(ProvidedTypesWithPermissions)(await ctx.runQuery(connection(mount, "types"), {}));
          const accounts = Schema.decodeUnknownSync(Schema.Array(AttachedAccount))(
            await ctx.runQuery(connection(mount, "forOrganization"), {
              organization,
            }),
          );
          const connectOptions = await readConnectOptions(ctx, components, connector, organization);
          const setupStepDescriptors = connectOptions.some(signsInHere) ? await readSetupStepDescriptors(ctx, components, connector) : [];
          const needsSshKey = accounts.some(({ setup }) =>
            Option.exists(setup, (steps) => steps.some((step) => step._tag === "OrganizationSshKey" && Option.isNone(step.sshPublicKey))),
          );
          const maybeOrgSshPublicKey = needsSshKey ? await readOrgSshPublicKey() : Option.none();
          const resourcePermissions = connector.requestedResources ? await readResourcePermissions(ctx, mount, types, neededForOf) : [];
          const maybeManaged = Option.filter(maybeRepositoryAccounts, (known) => known.supportsMultipleAccounts(mount));
          const maybeRepositories = await Option.match(maybeManaged, {
            onNone: () => Promise.resolve(Option.none<Awaited<ReturnType<RepositoryAccounts["list"]>>>()),
            onSome: async (known) => {
              const listed = await known.list(ctx, mount, Option.some(knownRepositories));
              for (const repo of listed) {
                allRepositoryAccounts.push({
                  id: repo.id,
                  name: repo.name,
                  connectionId: Option.fromNullOr(repo.connectionId),
                });
              }
              return Option.some(listed);
            },
          });
          const plainTypes = types.map(({ provider, type }) => ({
            provider,
            type,
          }));
          for (const account of accounts) {
            usageTargets.push({
              mount,
              connectionId: `${mount}:${account.connection}`,
              types: plainTypes,
              enabled: [...Option.getOrElse(account.resources, () => [])],
            });
          }
          described.push({
            connector,
            connectOptions,
            setupStepDescriptors,
            types,
            accounts,
            maybeOrgSshPublicKey,
            resourcePermissions,
            maybeRepositories,
          });
        }

        const maybeSourceRepository = Result.getSuccess(sourceRepositoryOf(process.env));
        const usedByItemsOf = usedByItemsConnection({
          installed: input.installed,
          connections: usageTargets,
          workflowResourceBindings: state.workflowResourceBindings,
          cliBindings: state.bindings,
          defaults: state.defaults,
          knownRepositories,
          repositoryAccounts: allRepositoryAccounts,
          hasRepositoryAccounts: Option.isSome(maybeRepositoryAccounts),
          maybeSourceRepository,
        });
        const neededByOf = neededByResource({
          workflows: input.workflows,
          workflowResourceBindings: state.workflowResourceBindings,
          cliBindings: state.bindings,
          declaredResources: input.declaredResources,
          knownRepositories,
          repositoryAccounts: allRepositoryAccounts,
          maybeSourceRepository,
        });

        const categories = new Map<string, Category>();
        for (const {
          connector,
          connectOptions,
          setupStepDescriptors,
          types,
          accounts,
          maybeOrgSshPublicKey,
          resourcePermissions,
          maybeRepositories,
        } of described) {
          const { mount, identity } = connector;
          const enrichedResourcePermissions: Array<ResourcePermission> = resourcePermissions.map((permission) => ({
            ...permission,
            neededBy: neededByOf(permission.provider, permission.resourceType, Option.some(mount)),
          }));
          const hasPermissions = enrichedResourcePermissions.length > 0;
          const appOptions: Array<ConnectOption> = connectOptions.filter(signsInHere).map((option) => ({
            ...option,
            flatSteps: flatStepsForOption({
              connectorName: identity.name,
              option,
              hasPermissions,
              setupSteps: setupStepsForOption(option, setupStepDescriptors),
            }),
          }));
          const maybeConnect = Option.filter(singleDeclarationOf(connectOptions), signsInHere);
          const connections = accounts.map((attached) =>
            linkedConnectorOf({
              mount,
              connectorName: identity.name,
              connectOptions,
              hasPermissions,
              attached,
              maybeOrgSshPublicKey,
              usedByItems: usedByItemsOf(`${mount}:${attached.connection}`),
            }),
          );
          for (const kind of [...new Set(types.map(({ provider }) => provider))]) {
            const listed: GroupedConnector = {
              ...Record.getSomes({ repositories: maybeRepositories }),
              mount,
              system: identity.system,
              name: identity.name,
              connectHosts: appOptions.length > 0 ? ["app"] : [],
              ...Option.match(maybeConnect, {
                onNone: () => NO_SIGN_IN,
                onSome: (connect) => ({ connect }),
              }),
              connectOptions: appOptions,
              resourceTypes: [...new Set(types.filter(({ provider }) => provider === kind).map(({ type }) => type))].sort(),
              resourcePermissions: enrichedResourcePermissions,
              connections,
            };
            const category = Option.getOrElse(Option.fromUndefinedOr(categories.get(kind)), (): Category => ({ kind, name: kindName(kind), connectors: [] }));
            category.connectors.push(listed);
            categories.set(kind, category);
          }
        }
        const canConnect = await authorizePersonCapability(ctx, {
          organization,
          person: caller,
          teams: input,
          capability: "connectors:manage",
          ownerOnlyFallback: true,
        });
        return {
          canConnect,
          ...Record.getSomes({ installBlocked: input.maybeInstallBlocked }),
          categories: [...categories.values()],
        };
      },
    }),
    /** The connector's warning for a new credential before its sign-in starts. */
    request: query({
      args: {
        mount: v.string(),
        requested: v.array(requestedResource),
        method: v.optional(v.string()),
        sessionToken: v.string(),
      },
      returns: v.object({ warning: v.string() }),
      handler: async (ctx, args) => {
        const { mount, requested } = args;
        await refuseAnyoneButMembers(ctx, args.sessionToken);
        const maybeConnector = findInstalled(mount);
        if (Option.isNone(maybeConnector) || !maybeConnector.value.requestedResources) throw new Error("This connector does not support resource selection.");
        const options = await readConnectOptions(ctx, components, maybeConnector.value, organization);
        const resolved = resolveConnectOption(maybeConnector.value, options, Option.fromUndefinedOr(args.method));
        if (Result.isFailure(resolved)) throw new Error(resolved.failure);
        const answer = Schema.decodeUnknownSync(RequestAnswer)(
          await ctx.runQuery(connection(mount, "request"), {
            requested,
            ...Option.match(resolved.success.maybeForwardMethod, {
              onNone: () => ({}),
              onSome: (method) => ({ method }),
            }),
          }),
        );
        if (answer.status === "refused") throw new Error(answer.reason);
        return { warning: answer.warning };
      },
    }),
    /** Connects with the owner's credential or starts a device sign-in for the owner to approve. */
    startSignIn: action({
      args: {
        mount: v.string(),
        method: v.optional(v.string()),
        inputs: v.record(v.string(), v.string()),
        requested: v.optional(v.array(requestedResource)),
        sessionToken: v.string(),
      },
      returns: signInResultValidator,
      handler: async (ctx, args): Promise<SignInResult> => {
        const { mount, inputs } = args;
        const owner = await ownerOf(ctx, args.sessionToken);
        if (Result.isFailure(owner)) return owner.failure;
        const startedAt = Date.now();
        const maybeCallerHolder = Option.some(`account:${owner.success}`);
        let connectorSystem = "";
        let method = "unknown";
        const emit = async (outcome: ConnectorSignInOutcome, maybeReason: Option.Option<string>): Promise<void> => {
          await emitTelemetry(ctx, {
            kind: "signin",
            operation: "startSignIn",
            connectorSystem,
            connectorMount: mount,
            method,
            outcome,
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeCallerHolder,
            maybeReason,
          });
        };
        const finish = async (result: SignInResult, outcome: ConnectorSignInOutcome, maybeReason: Option.Option<string>): Promise<SignInResult> => {
          await emit(outcome, maybeReason);
          return result;
        };
        const finishRefused = (result: SignInRefused): Promise<SignInResult> => finish(result, "refused", Option.some(result.reason));

        try {
          const maybeConnector = findInstalled(mount);
          if (Option.isNone(maybeConnector)) return await finishRefused(UNAVAILABLE);
          const connector = maybeConnector.value;
          connectorSystem = connector.identity.system;
          const options = await readConnectOptions(ctx, components, connector, organization);
          if (options.length === 0) return await finishRefused(UNAVAILABLE);
          const resolved = resolveConnectOption(connector, options, Option.fromUndefinedOr(args.method));
          if (Result.isFailure(resolved)) return await finishRefused(refused(resolved.failure));
          const { option, maybeForwardMethod } = resolved.success;
          method = methodKindOf(option);
          if (awaitsRedirect(option)) return await finishRefused(AWAITS_REDIRECT);
          if (!signsInHere(option)) return await finishRefused(UNAVAILABLE);
          if (!validInputs(option, inputs)) return await finishRefused(refused("Enter the requested connector inputs."));
          const requested = Option.getOrElse(Option.fromUndefinedOr(args.requested), () => []);
          if (connector.requestedResources && requested.length === 0) return await finishRefused(refused("Select at least one resource to enable."));
          if (!connector.requestedResources && requested.length > 0) return await finishRefused(refused("This connector does not support resource selection."));
          const reach = signInReachOf(connector);
          if (reach.status === "refused") return await finishRefused(refused(reach.reason));
          const direct = takesCredential(option);
          const maybeStart = findComponentFunction<"action">(
            components,
            direct ? { mount, module: "connection", name: "connect" } : { mount, module: "deviceSignIn", name: "start" },
          );
          if (Option.isNone(maybeStart)) return await finishRefused(UNAVAILABLE);
          const selection = {
            organization,
            ...(connector.requestedResources ? { requested } : {}),
            ...Record.getSomes({ method: maybeForwardMethod }),
          };
          if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, true);
          if (direct) {
            const answer = Schema.decodeUnknownSync(ConnectAnswer)(
              await ctx.runAction(maybeStart.value, {
                ...selection,
                reach: connector.identity.reach === "account" ? [organization] : reach.reach,
                blob: JSON.stringify(inputs),
              }),
            );
            if (answer.status === "refused") return await finishRefused(refused(answer.reason));
            if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, false);
            return await finish({ status: "completed", step: { kind: "done", connectionId: `${mount}:${answer.connection}` } }, "completed", Option.none());
          }
          const started = Schema.decodeUnknownSync(DeviceStart)(
            await ctx.runAction(maybeStart.value, {
              ...selection,
              owner: owner.success,
              ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
            }),
          );
          if (started.status === "refused") return await finishRefused(refused(started.reason));
          return await finish(
            {
              status: "waiting",
              requestId: started.requestId,
              step: deviceStepOf(started, started.pollAfterMs),
            },
            "waiting",
            Option.none(),
          );
        } catch (error) {
          await emit("error", Option.none());
          throw error;
        }
      },
    }),
    /** Where an owner's sign-in is: still waiting on the device code, connected, or ended. */
    pollSignIn: action({
      args: {
        mount: v.string(),
        requestId: v.string(),
        method: v.optional(v.string()),
        sessionToken: v.string(),
      },
      returns: signInResultValidator,
      handler: async (ctx, args): Promise<SignInResult> => {
        const { mount, requestId } = args;
        const owner = await ownerOf(ctx, args.sessionToken);
        if (Result.isFailure(owner)) return owner.failure;
        const startedAt = Date.now();
        const maybeCallerHolder = Option.some(`account:${owner.success}`);
        let connectorSystem = "";
        let method = "device-code";
        const emit = async (outcome: ConnectorSignInOutcome, maybeReason: Option.Option<string>): Promise<void> => {
          await emitTelemetry(ctx, {
            kind: "signin",
            operation: "pollSignIn",
            connectorSystem,
            connectorMount: mount,
            method,
            outcome,
            durationMs: Math.max(0, Date.now() - startedAt),
            maybeCallerHolder,
            maybeReason,
          });
        };
        const finish = async (result: SignInResult, outcome: ConnectorSignInOutcome, maybeReason: Option.Option<string>): Promise<SignInResult> => {
          await emit(outcome, maybeReason);
          return result;
        };
        const finishRefused = (result: SignInRefused): Promise<SignInResult> => finish(result, "refused", Option.some(result.reason));

        try {
          const maybeConnector = findInstalled(mount);
          const maybeDeviceFns = Option.all({
            poll: findComponentFunction<"action">(components, { mount, module: "deviceSignIn", name: "poll" }),
            present: findComponentFunction<"query">(components, { mount, module: "deviceSignIn", name: "present" }),
          });
          if (Option.isNone(maybeConnector) || Option.isNone(maybeDeviceFns)) return await finishRefused(UNAVAILABLE);
          const connector = maybeConnector.value;
          connectorSystem = connector.identity.system;
          const options = await readConnectOptions(ctx, components, connector, organization);
          if (options.length === 0) return await finishRefused(UNAVAILABLE);
          const maybeMethod = Option.fromUndefinedOr(args.method);
          if (Option.isSome(maybeMethod)) {
            const resolved = resolveConnectOption(connector, options, maybeMethod);
            if (Result.isFailure(resolved)) return await finishRefused(refused(resolved.failure));
            method = methodKindOf(resolved.success.option);
            if (awaitsRedirect(resolved.success.option)) return await finishRefused(AWAITS_REDIRECT);
            if (!usesDeviceCode(resolved.success.option)) return await finishRefused(UNAVAILABLE);
          } else if (!options.some(usesDeviceCode)) {
            if (options.some(awaitsRedirect)) {
              method = "oauth-pkce";
              return await finishRefused(AWAITS_REDIRECT);
            }
            return await finishRefused(UNAVAILABLE);
          }
          const reach = signInReachOf(connector);
          if (reach.status === "refused") return await finishRefused(refused(reach.reason));
          const result = Schema.decodeUnknownSync(DevicePoll)(
            await ctx.runAction(maybeDeviceFns.value.poll, {
              owner: owner.success,
              requestId,
              organization,
              uses: [{ organization, reach: reach.reach }],
            }),
          );
          switch (result.status) {
            case "pending": {
              const presented = await ctx.runQuery(maybeDeviceFns.value.present, {
                owner: owner.success,
                organization,
                requestId,
              });
              const maybeWaiting = Option.filter(Schema.decodeUnknownOption(DeviceStarted)(presented), (instructions) => instructions.requestId === requestId);
              if (Option.isNone(maybeWaiting)) return await finish(EXPIRED, "expired", Option.some(EXPIRED.reason));
              return await finish(
                {
                  status: "waiting",
                  requestId,
                  step: deviceStepOf(maybeWaiting.value, result.pollAfterMs),
                },
                "waiting",
                Option.none(),
              );
            }
            case "connected": {
              if (Option.isNone(result.connectionId)) return await finishRefused(UNAVAILABLE);
              const componentConnection = result.connectionId.value;
              const connectionId = `${mount}:${componentConnection}`;
              if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, false);
              const maybeAccounts = Schema.decodeUnknownOption(
                Schema.Array(Schema.Struct({ connection: Schema.String, account: Schema.Struct({ id: Schema.String, name: Schema.String }) })),
              )(await ctx.runQuery(connection(mount, "forOrganization"), { organization }));
              const maybeAccount = Option.flatMap(maybeAccounts, (accounts) =>
                Option.map(
                  Array.findFirst(accounts, ({ connection: id }) => id === componentConnection),
                  ({ account }) => account,
                ),
              );
              await registerEdgeWebhookRoute({
                connector,
                connectionId,
                account: Option.getOrElse(maybeAccount, () => ({ id: result.account, name: result.account })),
                maybeFetch: Option.none(),
              });
              return await finish(
                {
                  status: "completed",
                  step: {
                    kind: "done",
                    connectionId,
                  },
                },
                "completed",
                Option.none(),
              );
            }
            case "expired":
              return await finish(EXPIRED, "expired", Option.some(EXPIRED.reason));
            case "denied":
              return await finish(refused(result.reason), "denied", Option.some(result.reason));
            case "refused":
              return await finishRefused(refused(result.reason));
          }
        } catch (error) {
          await emit("error", Option.none());
          throw error;
        }
      },
    }),
  };
};
