import type { CallerCredential } from "../callers";
import {
  actionGeneric,
  internalActionGeneric,
  internalQueryGeneric,
  type ActionBuilder,
  type FunctionType,
  type GenericActionCtx,
  type GenericDataModel,
  type QueryBuilder,
} from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Predicate, Record, Result, Schema } from "effect";
import { sealCredential } from "jive-abstract-connector";
import { COMPUTE_PROVIDER, workerReportPath, type OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import { ciArguments, ciOperation, ciPipelineOperation } from "../ci-gate/http";
import { DEFAULT_KEYS_MODULE } from "../keys/index";
import { authorizePersonCapability, type OrganizationResource } from "../teams/index";
import { TWO_FACTOR_DEFAULTS, enforceKnownActionTwoFactor, permissionForSchemaAction, type TwoFactorSettings } from "../two-factor/index";
import {
  ORGANIZATION_AUTHZ_DEFAULTS,
  authorizeConnectorAction,
  authorizeConnectorIssue,
  operationExecutionOf,
  readConnectionEnabledResources,
  resolveAuthorizedActionImmutableIds,
  resolveConnectorImmutableId,
  resolveConnectorSchemaAction,
  resolveImmutableId,
  type OrganizationAuthzSettings,
} from "./authorization";
import { callerOfCall } from "./caller";
import { cliFunctions } from "./cli";
import { cliCallerOf } from "./cli-caller";
import { DEFAULT_CONNECTORS_MODULE, DEFAULT_DEPENDENCIES_MODULE } from "./cli-tables";
import { componentFunction, findComponentFunction } from "./component-function";
import { ProvidedTypes } from "./connection-answers";
import { connectionMoveFunctions } from "./connection-moves";
import { reconcileDeclaredResources } from "./declared-resources";
import { handoffFunctions } from "./handoff";
import { connectionValidator, ConnectorInventory, type ConnectionAddress, type InstalledConnector, type InventoryReader } from "./inventory";
import type { InstallConnector } from "./missing-connector";
import { passkeyConnectorFunctions } from "./passkey";
import type { RepositoryAccounts } from "./repository-accounts";
import { invokeResourceFunction, resourceFunctionOf } from "./resource-function";
import { deploySetupFunctions } from "./setup";
import { signInFunctions } from "./sign-in";
import { createConnectorTelemetryEmitter } from "./telemetry";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;
const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;
const internalQuery: QueryBuilder<GenericDataModel, "internal"> = internalQueryGeneric;

const refused = (reason: string) => ({ status: "refused" as const, reason });
const encodeIdToken = Schema.encodeSync(Schema.Struct({ idToken: Schema.OptionFromNullOr(Schema.String) }));

/** One connector mount's read-back answer from `connectors:readback`. */
export const connectorReadbackEntryValidator = v.union(
  v.object({
    status: v.literal("ok"),
    mount: v.string(),
    system: v.string(),
    types: v.array(v.object({ provider: v.string(), type: v.string() })),
  }),
  v.object({
    status: v.literal("failed"),
    mount: v.string(),
    system: v.string(),
    reason: v.string(),
  }),
);
export type ConnectorReadbackEntry = Infer<typeof connectorReadbackEntryValidator>;

/** What an organization's app may say of its connectors beside their list. `CONNECTOR_DEFAULTS` is what one says that says nothing. */
export interface ConnectorSettings extends OrganizationAuthzSettings, TwoFactorSettings {
  /** The account of each connector that each repository uses, for an organization that keeps several (`repositoryAccountFunctions`). */
  readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
  /** Why this organization takes no new connector, for the app to show. */
  readonly maybeInstallBlocked: Option.Option<string>;
  /** The mounts whose sign-in attempts `signInDiagnostics` lists. */
  readonly signInDiagnosticMounts: ReadonlyArray<string>;
  /**
   * For each connector the deploy connects from a pipeline variable (`jive.organization.connect` in `package.json`),
   * how that variable's value becomes the connector's sign-in (`npmBlob` for npm's token). Connector-specific, so the
   * organization's app gives it from the connector's own package.
   */
  readonly signInOf: Readonly<Record<string, (value: string) => string>>;
  /** The Convex module exporting `keyFunctions`. */
  readonly keysModule: string;
  /** The Convex module exporting these functions, used for references to its internal functions. */
  readonly module: string;
  /** The Convex module exporting `dependencyFunctions`, used when `connect` adds a connector the organization doesn't install. */
  readonly dependenciesModule: string;
  /** The app's own way to add such a connector, in place of that module. */
  readonly maybeInstallConnector: Option.Option<InstallConnector>;
  /** Resources declared in the organization's IaC, reconciled on deploy and surfaced on `connectors:discover`. */
  readonly declaredResources: ReadonlyArray<OrganizationResource>;
  /** Workflows installed in the organization (`organizationDefinition.workflows`), used to derive `neededFor`. */
  readonly workflows: ReadonlyArray<OrganizationWorkflow>;
}
export const CONNECTOR_DEFAULTS: ConnectorSettings = {
  maybeRepositoryAccounts: Option.none(),
  maybeInstallBlocked: Option.none(),
  signInDiagnosticMounts: [],
  signInOf: {},
  keysModule: DEFAULT_KEYS_MODULE,
  module: DEFAULT_CONNECTORS_MODULE,
  dependenciesModule: DEFAULT_DEPENDENCIES_MODULE,
  maybeInstallConnector: Option.none(),
  declaredResources: [],
  workflows: [],
  ...ORGANIZATION_AUTHZ_DEFAULTS,
  ...TWO_FACTOR_DEFAULTS,
};

/** What a connector's `connection.connect` answers when it took the credential. */
const Connected = Schema.Struct({
  status: Schema.Literal("connected"),
  connection: Schema.String,
  previousNotEnded: Schema.OptionFromOptionalKey(Schema.String),
});
const Explained = Schema.Struct({ reason: Schema.String });
const isDisconnected = Schema.is(Schema.Struct({ status: Schema.Literal("disconnected") }));

/** One permission on one instance of a connector's resource type, which a credential is made for. */
interface Grant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
}
const isGrant = (value: unknown): value is Grant =>
  Predicate.isObject(value) && Object.keys(value).length === 3 && [value["resourceType"], value["instance"], value["permission"]].every(ciArguments.string);
const maybeText = Option.liftPredicate(Predicate.isString);

/**
 * The Convex functions over the organization's connectors, given its list (`installed.ts`, the one `installConnectors`
 * mounts) and the app's `components`. `organization` is the name the connectors keep this organization's connections
 * under: every function names it and no other, so a connection stored for another organization is reached by none.
 */
export const connectorFunctions = (
  input: ConnectorSettings & {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
  },
) => {
  const { organization, components, maybeRepositoryAccounts } = input;
  const pipelineIdentities = pipelineIdentitiesOf(input.installed);
  const inventory = new ConnectorInventory(input);
  const emitTelemetry = createConnectorTelemetryEmitter({
    organization,
    installed: input.installed,
    components,
    connectorsModule: input.module,
  });
  const cli = cliFunctions(input, emitTelemetry);
  const connectorNamed = (mount: string): InstalledConnector =>
    Option.getOrThrowWith(
      Array.findFirst(input.installed, (one) => one.mount === mount),
      () => new Error(`${mount} is no connector this organization installs`),
    );
  const connectionFunction = <Type extends FunctionType>(mount: string, name: "connect" | "disconnect" | "issue") =>
    componentFunction<Type>(components, { mount: connectorNamed(mount).mount, module: "connection", name });

  /** The connection a caller named, if it is one of this organization's. */
  const findOwnConnection = async (ctx: InventoryReader, connection: string): Promise<Option.Option<ConnectionAddress>> =>
    Option.flatMap(await inventory.findConnection(ctx, connection), () => inventory.findAddress(connection));

  const call = async (
    ctx: GenericActionCtx<GenericDataModel>,
    args: {
      readonly connection: string;
      readonly module: string;
      readonly function: string;
      readonly args: unknown;
      readonly credential: CallerCredential;
      readonly maybeTwoFactorApprovalId: Option.Option<string>;
    },
  ): Promise<unknown> => {
    const who = await cliCallerOf(ctx, {
      organization,
      pipelineIdentities,
      allowNarrowCiJob: false,
      credential: args.credential,
    });
    if (who.status !== "allowed") return refused(who.reason);
    const target = await resourceFunctionOf({
      findAddress: () => findOwnConnection(ctx, args.connection),
      components,
      module: args.module,
      function: args.function,
      args: args.args,
    });
    if (target.status === "refused") return target;
    const { connector, componentConnection } = target.address;
    const maybeSchema = await resolveConnectorSchemaAction(ctx, components, {
      connectorMount: connector.mount,
      module: args.module,
    });
    if (Option.isNone(maybeSchema)) {
      return refused(`Connector ${connector.identity.system} does not expose a verifiable schema for ${args.module}.${args.function}.`);
    }
    const maybeEnabledResources = await readConnectionEnabledResources(ctx, components, {
      organization,
      connectorMount: connector.mount,
      componentConnection,
    });
    const rawAuthzDecision = await authorizeConnectorAction(ctx, {
      organization,
      settings: input,
      caller: who.caller,
      connectorMount: connector.mount,
      schema: maybeSchema.value,
      action: args.function,
      source: "explicit",
      args: target.args,
      maybeEnabledResources,
    });
    if (rawAuthzDecision.status === "refused") return refused(rawAuthzDecision.reason);
    const authzDecision = await resolveAuthorizedActionImmutableIds(ctx, components, {
      organization,
      settings: input,
      connectorMount: connector.mount,
      componentConnection,
      schema: maybeSchema.value,
      action: args.function,
      originalArgs: target.args,
      decision: rawAuthzDecision,
      maybeResolveModule: Option.none(),
    });
    if (authzDecision.status === "refused") return refused(authzDecision.reason);
    // TODO(ci-2fa): CI action 2FA config will likely integrate with GitHub Actions human approvals / environments.
    if (who.caller.kind === "person" && Option.isSome(input.maybeTwoFactor)) {
      const gate = await enforceKnownActionTwoFactor(ctx, {
        settings: input,
        actor: "human",
        requestedBy: who.caller.holder,
        provider: maybeSchema.value.provider,
        resourceType: maybeSchema.value.name,
        module: args.module,
        connectorMount: connector.mount,
        maybeConnectionId: Option.some(`${connector.mount}:${componentConnection}`),
        instance: authzDecision.resolvedInstance,
        maybePermission: permissionForSchemaAction(maybeSchema.value, args.function),
        functionName: args.function,
        actionArgs: authzDecision.resolvedArgs,
        maybeSubmittedActionArgs: Option.some(target.args),
        maybeResourceTypeLabel: Option.none(),
        maybeDeviceId: who.caller.maybeDeviceId,
        maybeDeviceName: who.caller.maybeDeviceName,
        maybeWorkflow: Option.none(),
        maybeStep: Option.none(),
        maybeRun: Option.none(),
        maybeApprovalId: args.maybeTwoFactorApprovalId,
      });
      if (gate.status === "two_factor_required") return gate.response;
      if (gate.status === "refused") return refused(gate.reason);
    }
    return await invokeResourceFunction(ctx, components, {
      mount: connector.mount,
      module: args.module,
      function: args.function,
      execution: operationExecutionOf(maybeSchema.value, args.function),
      args: {
        ...authzDecision.resolvedArgs,
        connection: componentConnection,
        organization,
      },
    });
  };

  const issue = async (
    ctx: GenericActionCtx<GenericDataModel>,
    args: {
      readonly connection: string;
      readonly grant: Grant;
      readonly maybeIdToken: Option.Option<string>;
      readonly credential: CallerCredential;
    },
  ): Promise<unknown> => {
    const who = await callerOfCall(ctx, {
      organization,
      pipelineIdentities,
      credential: args.credential,
    });
    if (who.status !== "allowed") return refused(who.reason);
    if (who.caller.kind !== "job") return refused("a credential is made for a job of the CI gate, never a person");
    const maybeAddress = await findOwnConnection(ctx, args.connection);
    if (Option.isNone(maybeAddress)) return refused("that is no connection of this organization's");
    const { connector, componentConnection } = maybeAddress.value;
    const maybeEnabledResources = await readConnectionEnabledResources(ctx, components, {
      organization,
      connectorMount: connector.mount,
      componentConnection,
    });
    const authzDecision = await authorizeConnectorIssue(ctx, {
      organization,
      settings: input,
      caller: who.caller,
      connectorMount: connector.mount,
      grant: args.grant,
      maybeEnabledResources,
    });
    if (authzDecision.status === "refused") return refused(authzDecision.reason);
    const { job } = who.caller;
    return await ctx.runAction(connectionFunction<"action">(connector.mount, "issue"), {
      connection: componentConnection,
      organization,
      grant: authzDecision.resolvedGrant,
      job: { repository: job.repository, environment: job.environment, step: "deploy", ...encodeIdToken({ idToken: args.maybeIdToken }) },
    });
  };

  const functions = {
    ...signInFunctions(input, emitTelemetry),
    ...connectionMoveFunctions(input),
    ...handoffFunctions({ ...input, records: cli.records }),
    ...passkeyConnectorFunctions(input, emitTelemetry),
    ...deploySetupFunctions(input),
    reconcileDeclaredResources: reconcileDeclaredResources(input, emitTelemetry),
    ...cli.functions,
    /**
     * Every connection of the organization's installed connectors, with the provider and type pairs its connector
     * provides: what a workflow's resource may be bound to. Internal: the deploy and the organization's own functions
     * read it; it names accounts, never a credential.
     */
    connections: internalQuery({
      args: {},
      returns: v.array(connectionValidator),
      handler: async (ctx) => [...(await inventory.connections(ctx))],
    }),
    signInDiagnostics: internalQuery({
      args: {},
      handler: async (ctx): Promise<ReadonlyArray<{ readonly mount: string; readonly rows: unknown }>> =>
        await Promise.all(
          input.signInDiagnosticMounts.map(async (mount) => ({
            mount,
            rows: await ctx.runQuery(componentFunction<"query">(components, { mount, module: "deviceSignIn", name: "diagnostics" }), { organization }),
          })),
        ),
    }),
    disconnect: action({
      args: {
        connectionId: v.optional(v.string()),
        connection: v.optional(v.string()),
        forgetUnreadable: v.optional(v.boolean()),
        sessionToken: v.string(),
      },
      handler: async (ctx, args) => {
        const who = await callerOfCall(ctx, {
          organization,
          credential: { sessionToken: args.sessionToken },
        });
        if (who.status !== "allowed") return refused(who.reason);
        if (who.caller.kind !== "person") return refused("Only an owner can disconnect an account.");
        const canManage = await authorizePersonCapability(ctx, {
          organization,
          person: who.caller,
          teams: input,
          capability: "connectors:manage",
          ownerOnlyFallback: true,
        });
        if (!canManage) return refused("Only an owner can disconnect an account.");
        const maybeNamed = Option.filter(
          Option.orElse(Option.fromUndefinedOr(args.connection), () => Option.fromUndefinedOr(args.connectionId)),
          (name) => name.trim() !== "",
        );
        if (Option.isNone(maybeNamed)) return refused("That account is not connected.");
        const maybeActive = await cli.findActive(ctx, maybeNamed.value);
        const maybeAddress = Option.isSome(maybeActive) ? maybeActive : await findOwnConnection(ctx, maybeNamed.value);
        if (Option.isNone(maybeAddress)) return refused("That account is not connected.");
        const {
          connector: { mount },
          componentConnection,
        } = maybeAddress.value;
        const connectionId = `${mount}:${componentConnection}`;
        const result = await ctx.runAction(connectionFunction<"action">(mount, "disconnect"), {
          connection: componentConnection,
          organization,
          ...(Option.contains(Option.fromUndefinedOr(args.forgetUnreadable), true) ? { forgetUnreadable: true } : {}),
        });
        if (!isDisconnected(result)) return refused("Could not disconnect that account.");
        await cli.forgetConnection(ctx, connectionId);
        return { status: "disconnected" as const, connectionId, ...Record.getSomes({ ref: Option.map(maybeActive, ({ ref }) => ref) }) };
      },
    }),
    /**
     * The variables the organization's connectors need from this server's own address, which its deploy sets after each
     * push: a compute connector's `WORKER_REPORT_URL`, this server's worker report route. A migration leaves that
     * route on the source mount until its existing workers have finished and the mount is retired. It is an action so
     * each connector's `types` query runs under its own one-second limit: on a server that has just started, every
     * connector's component is loaded from source on its first call, and inside one query those loads share one second.
     */
    serverEnvironment: internalAction({
      args: {},
      returns: v.array(v.object({ name: v.string(), value: v.string() })),
      handler: async (ctx) => {
        const installedCompute = await inventory.providing(ctx, COMPUTE_PROVIDER);
        const compute = installedCompute.filter(
          (connector) => !connector.movesFrom.some(({ mount }) => installedCompute.some((source) => source.mount === mount)),
        );
        if (compute.length > 1) throw new Error(`the organization installs ${compute.length} compute connectors; WORKER_REPORT_URL names one route`);
        const maybeSite = Option.filter(Option.fromUndefinedOr(process.env["CONVEX_SITE_URL"]), (site) => site !== "");
        return Array.fromOption(maybeSite).flatMap((site) =>
          compute.map(({ identity }) => ({ name: "WORKER_REPORT_URL", value: `${site.replace(/\/+$/, "")}${workerReportPath(identity.system)}` })),
        );
      },
    }),
    /**
     * Reads back every installed connector mount after a deploy by querying its `connection:types`.
     * Reads zero database documents and runs as an internal action so a scoped deploy key can invoke it directly
     * and each mount's component query runs under its own execution limit.
     */
    readback: internalAction({
      args: {},
      returns: v.array(connectorReadbackEntryValidator),
      handler: async (ctx) => {
        const results: Array<ConnectorReadbackEntry> = [];
        for (const { mount, identity } of input.installed) {
          const maybeTypes = findComponentFunction<"query">(components, { mount, module: "connection", name: "types" });
          if (Option.isNone(maybeTypes)) {
            results.push({ status: "failed", mount, system: identity.system, reason: "connection:types is not mounted" });
            continue;
          }
          try {
            const raw = await ctx.runQuery(maybeTypes.value, {});
            const maybeDecoded = Schema.decodeUnknownOption(ProvidedTypes)(raw);
            if (Option.isNone(maybeDecoded)) {
              results.push({ status: "failed", mount, system: identity.system, reason: "connection:types returned an unreadable response" });
              continue;
            }
            results.push({
              status: "ok",
              mount,
              system: identity.system,
              types: maybeDecoded.value.map(({ provider, type }) => ({ provider, type })),
            });
          } catch {
            results.push({ status: "failed", mount, system: identity.system, reason: "connection:types did not answer" });
          }
        }
        return results;
      },
    }),
    /**
     * Removes one resource through one of the organization's connections (`<connector>.<id>` or `<mount>:<id>`), as the
     * organization, resolving any declared immutable ID before invoking the connector directly. Internal: only the
     * deployment's admin runs it. It answers what the connector's `remove` answers, unchanged.
     */
    removeResource: internalAction({
      args: { connection: v.string(), provider: v.string(), resourceType: v.string(), id: v.string() },
      handler: async (ctx, { connection, provider, resourceType, id }): Promise<unknown> => {
        const maybeActive = await cli.findActive(ctx, connection);
        if (Option.isNone(maybeActive)) return refused("that is no connection of this organization's");
        const { connector, maybeProviders } = maybeActive.value;
        const { system } = connector.identity;
        if (Option.isNone(maybeProviders))
          return refused(`Connector ${system} does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later.`);
        const maybeType = Option.flatMap(
          Array.findFirst(maybeProviders.value, (one) => one.provider === provider),
          ({ resourceTypes }) => Array.findFirst(resourceTypes, ({ name }) => name === resourceType),
        );
        if (Option.isNone(maybeType)) return refused(`Connector ${system} does not provide ${provider}.${resourceType}.`);
        const { module } = maybeType.value;
        const staticResolved = resolveImmutableId({
          declaredResources: input.declaredResources,
          matchedGrants: [],
          connectorMount: connector.mount,
          provider,
          resourceType,
          instance: id,
        });
        if (Result.isFailure(staticResolved)) return refused(staticResolved.failure);
        let resolvedId = Option.getOrElse(staticResolved.success, () => id);
        if (Option.isNone(staticResolved.success)) {
          const dynamicResolved = await resolveConnectorImmutableId(ctx, components, {
            mount: connector.mount,
            module,
            connection: maybeActive.value.componentConnection,
            organization,
            name: id,
          });
          switch (dynamicResolved.status) {
            case "resolved":
              resolvedId = dynamicResolved.immutableId;
              break;
            case "unsupported":
              break;
            case "not_found":
              return refused(`${resourceType} "${id}" was not found.`);
            case "refused":
              return refused(dynamicResolved.reason.trim().length > 0 ? dynamicResolved.reason : `Could not resolve ${resourceType} "${id}".`);
          }
        }
        const target = await resourceFunctionOf({
          findAddress: () => Promise.resolve(maybeActive),
          components,
          module,
          function: "remove",
          args: { id: resolvedId },
        });
        if (target.status === "refused") return target;
        const { address } = target;
        return await ctx.runAction(target.reference, {
          ...target.args,
          connection: address.componentConnection,
          organization,
        });
      },
    }),
    /**
     * Connects one of the organization's connectors from a pipeline variable's value, as its `signInOf` makes the
     * sign-in. Internal: the organization's deploy calls it with its admin key over HTTP, so the value is never on a
     * command line or in a log; it answers the connection, never the value.
     */
    connectFromVariable: internalAction({
      args: { mount: v.string(), reach: v.array(v.string()), value: v.string() },
      handler: async (ctx, { mount, reach, value }) => {
        const maybeSignInOf = Record.get(input.signInOf, mount);
        if (Option.isNone(maybeSignInOf)) return refused(`${mount} is connected from no pipeline variable`);
        const answer = await ctx.runAction(connectionFunction<"action">(mount, "connect"), { organization, reach, blob: maybeSignInOf.value(value) });
        const maybeConnected = Schema.decodeUnknownOption(Connected)(answer);
        if (Option.isNone(maybeConnected)) {
          return refused(
            Option.match(Schema.decodeUnknownOption(Explained)(answer), { onNone: () => "the connector refused the sign-in", onSome: ({ reason }) => reason }),
          );
        }
        if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, false);
        const { connection, previousNotEnded } = maybeConnected.value;
        return { status: "connected" as const, connection: `${mount}:${connection}`, ...Record.getSomes({ previousNotEnded }) };
      },
    }),
    /**
     * Seals a credential moved from elsewhere (another server's connection, opened there) under this server's
     * `CONNECTION_KEY`, bound to this organization and the connector's system as the connector binds what it seals, so
     * the connector opens it. The plaintext is used here, in-process, and never logged or returned; the sealed value
     * goes to the connector's own `connection:store`, which only the deployment's admin can run
     * (`convex run --component <mount> connection:store`), since a component's internal functions are no app's to call.
     * It binds to the organization, as a connection kept per organization is (npm's, DigitalOcean's, Cloudflare's); a
     * shared GitHub sign-in is kept for its owner's account and is made by signing in, never imported.
     */
    sealForImport: internalAction({
      args: { mount: v.string(), credential: v.string() },
      returns: v.union(
        v.object({ status: v.literal("sealed"), sealed: v.string(), keyVersion: v.number(), organization: v.string(), system: v.string() }),
        v.object({ status: v.literal("refused"), reason: v.string() }),
      ),
      handler: async (_ctx, args) => {
        const maybeConnector = Array.findFirst(input.installed, (one) => one.mount === args.mount);
        if (Option.isNone(maybeConnector)) return refused(`${args.mount} is no connector this organization installs`);
        const { system } = maybeConnector.value.identity;
        // The connector's own binding (`bindingOf` in jive-abstract-connector): its organization and system, as JSON.
        const sealed = await sealCredential(Option.fromUndefinedOr(process.env["CONNECTION_KEY"]), args.credential, JSON.stringify([organization, system]));
        if (typeof sealed === "string") return refused(`this server's CONNECTION_KEY can't seal (${sealed})`);
        return { status: "sealed" as const, sealed: sealed.sealed, keyVersion: sealed.keyVersion, organization, system };
      },
    }),
    /**
     * Calls one function of one of the organization's connections for a job the CI gate let in or a person Jive signed a
     * token for: a resource type's function (`repositories.get`, `workers.create`), never the connection's own or `setup`.
     * Organization code authorizes the caller against the compiled policy, resolves the immutable resource ID, enforces
     * declarative 2FA for humans, and invokes the connector directly without passing `caller`.
     */
    call: action({
      args: {
        connection: v.string(),
        module: v.string(),
        function: v.string(),
        args: v.optional(v.any()),
        twoFactorApprovalId: v.optional(v.string()),
        sessionToken: v.string(),
      },
      handler: async (ctx, asked) =>
        await call(ctx, {
          connection: asked.connection,
          module: asked.module,
          function: asked.function,
          args: asked.args,
          credential: { sessionToken: asked.sessionToken },
          maybeTwoFactorApprovalId: Option.fromUndefinedOr(asked.twoFactorApprovalId),
        }),
    }),
    /**
     * A credential for a job the CI gate let in, made by the connection's connector for one grant the job's repository
     * holds (`npm` makes a publish token for one package). `idToken` is the job's own ID token for the audience the
     * system asks for, where it needs one. A person's token is refused: a credential is made for a job.
     */
    issue: action({
      args: {
        connection: v.string(),
        grant: v.object({ resourceType: v.string(), instance: v.string(), permission: v.string() }),
        idToken: v.optional(v.string()),
        sessionToken: v.string(),
      },
      handler: async (ctx, args) =>
        await issue(ctx, {
          connection: args.connection,
          grant: args.grant,
          maybeIdToken: Option.fromUndefinedOr(args.idToken),
          credential: { sessionToken: args.sessionToken },
        }),
    }),
  };

  return {
    ...functions,
    /**
     * @deprecated Cutover compatibility shim for legacy `/ci/connectors/{discover,on,call,issue}` HTTP routes until
     * `jive login --ci` (`POST /ci/session`) completes rollout. Verifies GitHub OIDC via `installCiHttp` and delegates
     * directly into in-code `authorization.ts` + `{ connection, organization, ... }` connector calls (zero
     * `connection:allow`, `grants`, or `caller`).
     */
    ci: {
      "/ci/connectors/call": ciOperation(
        (
          ctx,
          asked: {
            readonly connection: string;
            readonly module: string;
            readonly function: string;
            readonly args: unknown;
          },
        ) => call(ctx, { ...asked, credential: { ci: true }, maybeTwoFactorApprovalId: Option.none() }),
        {
          connection: ciArguments.string,
          module: ciArguments.string,
          function: ciArguments.string,
          args: ciArguments.optional,
        },
      ),
      "/ci/connectors/issue": ciOperation(
        (
          ctx,
          {
            idToken,
            ...asked
          }: {
            readonly connection: string;
            readonly grant: Grant;
            readonly idToken: unknown;
          },
        ) =>
          issue(ctx, {
            ...asked,
            maybeIdToken: maybeText(idToken),
            credential: { ci: true },
          }),
        {
          connection: ciArguments.string,
          idToken: ciArguments.optionalString,
          grant: isGrant,
        },
      ),
      [cli.ciPaths.discover]: ciPipelineOperation((ctx) => cli.discoverAction(ctx), {}),
      [cli.ciPaths.on]: ciPipelineOperation(
        (
          ctx,
          {
            connector,
            ...asked
          }: {
            readonly provider: string;
            readonly resource: string;
            readonly action: string;
            readonly connector: unknown;
            readonly args: unknown;
          },
        ) =>
          cli.dispatchOn(ctx, {
            ...asked,
            maybeConnector: maybeText(connector),
            maybeWorkflow: Option.none(),
            credential: { ci: true },
            maybeTwoFactorApprovalId: Option.none(),
          }),
        {
          provider: ciArguments.string,
          resource: ciArguments.string,
          action: ciArguments.string,
          connector: ciArguments.optionalString,
          args: ciArguments.optional,
        },
      ),
    },
  };
};
