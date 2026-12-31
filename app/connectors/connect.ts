import { actionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array, Option, Record, Result, Schema } from "effect";
import { DEFAULT_CONNECTION_OPTION_ID } from "jive-abstract-connector";
import { pipelineIdentitiesOf } from "../ci-gate/claims";
import type { TeamAuthSettings } from "../teams/index";
import { requestedResourceValidator } from "./catalog";
import { ownerOf } from "./cli-caller";
import { readCliState } from "./cli-state";
import { isValidConnectionAlias, isValidConnectorSlug } from "./cli-tables";
import { componentFunction, findComponentFunction } from "./component-function";
import { readConnectOptions, resolveConnectOption, validInputs, type ConnectDeclaration } from "./connect-declaration";
import type { ConnectRecords } from "./connect-records";
import { ProvidedTypes, ResourceType } from "./connection-answers";
import { DevicePoll, DeviceStart, DeviceStarted, deviceStepOf, deviceStepValidator } from "./device-sign-in";
import { registerEdgeWebhookRoute } from "./edge-routes";
import type { InstalledConnector } from "./inventory";
import { installMissing, type InstallConnector } from "./missing-connector";
import { signInReachOf } from "./reach";
import type { RepositoryAccounts } from "./repository-accounts";

const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;

const CONNECTOR_PACKAGE_PREFIX = "jive-connector-";

export const connectResultValidator = v.union(
  v.object({
    status: v.literal("installing"),
    connector: v.string(),
    package: v.string(),
    version: v.string(),
    commit: v.string(),
    repository: v.string(),
    alreadyPending: v.boolean(),
  }),
  v.object({
    status: v.literal("waiting"),
    connector: v.string(),
    mount: v.string(),
    id: v.string(),
    ref: v.string(),
    requestId: v.string(),
    step: deviceStepValidator,
  }),
  v.object({
    status: v.literal("connected"),
    connector: v.string(),
    mount: v.string(),
    id: v.string(),
    ref: v.string(),
    connectionId: v.string(),
    account: v.object({ id: v.string(), name: v.string() }),
  }),
  v.object({ status: v.literal("needsGitHost"), reason: v.string() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
export type ConnectResult = Infer<typeof connectResultValidator>;

const refused = (reason: string) => ({ status: "refused" as const, reason });
const UNAVAILABLE = refused("This connector sign-in is unavailable.");
const EXPIRED = refused("This connector sign-in expired. Start it again.");
const AWAITS_REDIRECT = refused("This connector signs in through a redirect back to Jive, which organization servers don't take yet.");
const INVALID_NAME = refused("Connection id must start with a letter or digit and use only letters, digits, hyphens, and underscores.");

const Account = Schema.Struct({ id: Schema.String, name: Schema.String });
const Attached = Schema.Array(Schema.Struct({ connection: Schema.String }));
const AttachedAccounts = Schema.Array(Schema.Struct({ connection: Schema.String, account: Account }));
/** What a connector's `connection.connect` answers when it took the credential. */
const Connected = Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String, account: Account });
const Explained = Schema.Struct({ reason: Schema.String });
const SchemaResourceTypes = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    resourceTypes: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
);

type Context = GenericActionCtx<GenericDataModel>;
interface Named {
  readonly connector: InstalledConnector;
  /** The name the connection gets. */
  readonly alias: string;
}
const describe = ({
  connector: {
    mount,
    identity: { system },
  },
  alias,
}: Named) => ({ connector: system, mount, id: alias, ref: `${system}.${alias}` });
const firstStep = ({ steps }: ConnectDeclaration) => Option.map(Array.head(steps), ({ kind }) => kind);

/**
 * `connect <connector>`: signs an owner in to a connector, by a credential they give or a device code they approve, and
 * names the new connection. A connector the organization doesn't install is added first. Members and CI jobs are refused.
 */
export const connectFunctions = (
  input: TeamAuthSettings & {
    readonly organization: string;
    readonly installed: ReadonlyArray<InstalledConnector>;
    readonly components: Readonly<Record<string, object>>;
    /** The Convex module that exports the connector functions, whose `_cliState` this reads. */
    readonly module: string;
    readonly dependenciesModule: string;
    readonly maybeRepositoryAccounts: Option.Option<RepositoryAccounts>;
    readonly maybeInstallConnector: Option.Option<InstallConnector>;
    readonly records: ConnectRecords;
  },
) => {
  const { organization, components, module, records, dependenciesModule, maybeRepositoryAccounts, maybeInstallConnector, maybeTeams, teamsModule } = input;
  const caller = { organization, pipelineIdentities: pipelineIdentitiesOf(input.installed), maybeTeams, teamsModule };

  const read = (mount: string, name: "types" | "forOrganization") => componentFunction<"query">(components, { mount, module: "connection", name });
  const reconcile = async (ctx: Context, mount: string, starting: boolean) => {
    if (Option.isSome(maybeRepositoryAccounts)) await maybeRepositoryAccounts.value.reconcileSignIn(ctx, mount, starting);
  };

  /** A person names a connector by its system or its package, which are the same but for the package's prefix. */
  const systemNamed = (name: string): string => {
    const lower = name.trim().toLowerCase();
    return lower.startsWith(CONNECTOR_PACKAGE_PREFIX) ? lower.slice(CONNECTOR_PACKAGE_PREFIX.length) : lower;
  };
  /** The installed connector a person names: by its system, its package, or its mount. */
  const findConnector = (name: string): Option.Option<InstalledConnector> => {
    const system = systemNamed(name);
    return Array.findFirst(input.installed, ({ mount, identity }) => identity.system.toLowerCase() === system || mount === name.trim());
  };

  /** Lets a connector that has an account take another one. One that doesn't need telling has no such function, or fails it. */
  const allowAnotherAccount = async (ctx: Context, mount: string) => {
    if (Option.isSome(maybeRepositoryAccounts)) return await reconcile(ctx, mount, true);
    const maybeActivate = findComponentFunction<"mutation">(components, { mount, module: "connection", name: "activateAdditionalAccounts" });
    if (Option.isNone(maybeActivate)) return;
    try {
      await ctx.runMutation(maybeActivate.value, { organization });
    } catch {
      // The sign-in itself says whether another account is refused.
    }
  };

  /** Every resource type the connector declares, read from `connection.schema` with fallback to `connection.types`. */
  const readProvided = async (ctx: Context, mount: string): Promise<ReadonlyArray<typeof ResourceType.Type>> => {
    const maybeSchema = findComponentFunction<"query">(components, { mount, module: "connection", name: "schema" });
    if (Option.isSome(maybeSchema)) {
      try {
        const maybeDecoded = Schema.decodeUnknownOption(SchemaResourceTypes)(await ctx.runQuery(maybeSchema.value, {}));
        if (Option.isSome(maybeDecoded)) {
          return maybeDecoded.value.flatMap(({ provider, resourceTypes }) => resourceTypes.map(({ name }) => ({ provider, resourceType: name })));
        }
      } catch {
        // Fall back to `connection.types` for connectors without a readable `connection.schema`.
      }
    }
    return Schema.decodeUnknownSync(ProvidedTypes)(await ctx.runQuery(read(mount, "types"), {})).map(({ provider, type }) => ({
      provider,
      resourceType: type,
    }));
  };

  const recordConnection = async (ctx: Context, { connector, alias }: Named, componentConnection: string): Promise<string> => {
    const {
      mount,
      identity: { system },
    } = connector;
    const connectionId = `${mount}:${componentConnection}`;
    await records.nameConnection(ctx, { connector: system, mount, alias, connectionId });
    return connectionId;
  };

  interface Asked {
    readonly requested: ReadonlyArray<typeof ResourceType.Type>;
    /** What a sign-in may act on, in the connector's own names. */
    readonly reach: ReadonlyArray<string>;
  }

  /** Connects with the credential an owner gave, for a connector without an interactive sign-in. */
  const connectWithCredential = async (
    ctx: Context,
    named: Named,
    blob: string,
    maybeMethod: Option.Option<string>,
    { requested, reach }: Asked,
  ): Promise<ConnectResult> => {
    const { mount } = named.connector;
    const options = await readConnectOptions(ctx, components, named.connector, organization);
    let maybeForwardMethod = Option.none<string>();
    if (options.length === 0) {
      if (Option.isSome(maybeMethod) && maybeMethod.value !== DEFAULT_CONNECTION_OPTION_ID) {
        return refused(`${named.connector.identity.name} does not support connection option "${maybeMethod.value}".`);
      }
    } else {
      const resolved = resolveConnectOption(named.connector, options, maybeMethod);
      if (Result.isFailure(resolved)) return refused(resolved.failure);
      if (!Option.contains(firstStep(resolved.success.option), "done")) {
        return refused("This connector uses interactive sign-in rather than a direct credential blob.");
      }
      maybeForwardMethod = resolved.success.maybeForwardMethod;
    }
    const maybeConnect = findComponentFunction<"action">(components, { mount, module: "connection", name: "connect" });
    if (Option.isNone(maybeConnect)) return UNAVAILABLE;
    const answer = await ctx.runAction(maybeConnect.value, {
      organization,
      reach,
      blob,
      ...Record.getSomes({ method: maybeForwardMethod }),
      requested: requested.length > 0 ? requested : await readProvided(ctx, mount),
    });
    const maybeConnected = Schema.decodeUnknownOption(Connected)(answer);
    if (Option.isNone(maybeConnected)) {
      return refused(
        Option.match(Schema.decodeUnknownOption(Explained)(answer), { onNone: () => "The connector refused the sign-in.", onSome: ({ reason }) => reason }),
      );
    }
    const { connection, account } = maybeConnected.value;
    const connectionId = await recordConnection(ctx, named, connection);
    await reconcile(ctx, mount, false);
    await registerEdgeWebhookRoute({ connector: named.connector, connectionId, account, maybeFetch: Option.none() });
    return { status: "connected", ...describe(named), connectionId, account };
  };

  /** Starts a sign-in by device code, and keeps whose it is and the name its connection gets until it ends. */
  const startDevice = async (
    ctx: Context,
    named: Named,
    owner: string,
    maybeMethod: Option.Option<string>,
    inputs: Readonly<Record<string, string>>,
    asked: Asked["requested"],
  ): Promise<ConnectResult> => {
    const { connector, alias } = named;
    const { mount, requestedResources } = connector;
    const maybeDeviceFns = Option.all({
      start: findComponentFunction<"action">(components, { mount, module: "deviceSignIn", name: "start" }),
      poll: findComponentFunction<"action">(components, { mount, module: "deviceSignIn", name: "poll" }),
      present: findComponentFunction<"query">(components, { mount, module: "deviceSignIn", name: "present" }),
    });
    if (Option.isNone(maybeDeviceFns)) return UNAVAILABLE;
    const options = await readConnectOptions(ctx, components, connector, organization);
    if (options.length === 0) return UNAVAILABLE;
    const resolved = resolveConnectOption(connector, options, maybeMethod);
    if (Result.isFailure(resolved)) return refused(resolved.failure);
    const { option, maybeForwardMethod } = resolved.success;
    const maybeFirst = firstStep(option);
    if (Option.contains(maybeFirst, "oauth-pkce")) return AWAITS_REDIRECT;
    if (!Option.contains(maybeFirst, "device-code")) return refused("This connector requires credentials to connect.");
    if (!validInputs(option, inputs)) return refused("Enter the requested connector inputs.");
    const requested = requestedResources && asked.length === 0 ? await readProvided(ctx, mount) : asked;
    if (requestedResources && requested.length === 0) return refused("Select at least one resource to enable.");
    if (!requestedResources && requested.length > 0) return refused("This connector does not support resource selection.");
    await reconcile(ctx, mount, true);
    const started = Schema.decodeUnknownSync(DeviceStart)(
      await ctx.runAction(maybeDeviceFns.value.start, {
        owner,
        organization,
        ...(Object.keys(inputs).length === 0 ? {} : { inputs }),
        ...(requestedResources ? { requested } : {}),
        ...Record.getSomes({ method: maybeForwardMethod }),
      }),
    );
    if (started.status === "refused") return refused(started.reason);
    const { requestId, expiresAt, pollAfterMs } = started;
    await records.keepPending(ctx, { mount, connector: connector.identity.system, alias, requestId, owner, expiresAt });
    return { status: "waiting", ...describe(named), requestId, step: deviceStepOf(started, pollAfterMs) };
  };

  return {
    /**
     * Connects an account for `<connector>` under an optional `<id>` (`<connector>.<id>`, defaulting to `"default"`).
     * If `<connector>` is not installed on the organization yet, automatically initiates installing
     * `jive-connector-<connector>` through `dependencies:add` and returns `{ status: "installing", ... }`.
     * Strictly restricted to organization owners — never members or CI OIDC callers.
     */
    connect: action({
      args: {
        connector: v.string(),
        id: v.optional(v.string()),
        method: v.optional(v.string()),
        inputs: v.optional(v.record(v.string(), v.string())),
        requested: v.optional(v.array(requestedResourceValidator)),
        blob: v.optional(v.string()),
        reach: v.optional(v.array(v.string())),
        sessionToken: v.string(),
      },
      returns: connectResultValidator,
      handler: async (ctx, args): Promise<ConnectResult> => {
        const sessionToken = args.sessionToken;
        const owner = await ownerOf(ctx, { ...caller, sessionToken });
        if (Result.isFailure(owner)) return owner.failure;
        const maybeName = Option.fromUndefinedOr(args.id);
        const alias = Option.getOrElse(maybeName, () => "default");
        if (!isValidConnectionAlias(alias)) return INVALID_NAME;

        const maybeConnector = findConnector(args.connector);
        if (Option.isNone(maybeConnector)) {
          const system = systemNamed(args.connector);
          if (!isValidConnectorSlug(system)) return refused(`"${args.connector}" is not a valid connector name.`);
          return await installMissing(ctx, {
            connector: system,
            package: `${CONNECTOR_PACKAGE_PREFIX}${system}`,
            maybeInstallConnector,
            dependenciesModule,
            sessionToken,
          });
        }
        const connector = maybeConnector.value;
        const {
          mount,
          identity: { system },
        } = connector;
        if (Option.isNone(findComponentFunction<"query">(components, { mount, module: "connection", name: "forOrganization" }))) return UNAVAILABLE;
        const signInReach = signInReachOf(connector);
        if (signInReach.status === "refused") return refused(signInReach.reason);

        const { aliases } = await readCliState(ctx, module);
        const attached = Schema.decodeUnknownSync(Attached)(await ctx.runQuery(read(mount, "forOrganization"), { organization }));
        const isAttached = (connectionId: string) => attached.some(({ connection }) => `${mount}:${connection}` === connectionId);
        if (aliases.some((row) => row.connector === system && row.alias === alias && isAttached(row.connectionId))) {
          return refused(
            Option.isNone(maybeName)
              ? `Connection ${system}.default already exists; pass an explicit id to connect another account.`
              : `Connection ${system}.${alias} is already connected. Disconnect it first or choose a different id.`,
          );
        }
        if (attached.length > 0) await allowAnotherAccount(ctx, mount);

        const named = { connector, alias };
        const maybeMethod = Option.fromUndefinedOr(args.method);
        const requested = Option.getOrElse(Option.fromUndefinedOr(args.requested), () => []);
        const maybeReach = Option.filter(Option.fromUndefinedOr(args.reach), Array.isReadonlyArrayNonEmpty);
        const effectiveReach = Option.getOrElse(maybeReach, () => signInReach.reach);
        const maybeBlob = Option.fromUndefinedOr(args.blob);
        if (Option.isNone(maybeBlob)) {
          const inputs = Option.getOrElse(Option.fromUndefinedOr(args.inputs), () => ({}));
          const options = await readConnectOptions(ctx, components, connector, organization);
          if (options.length > 0) {
            const resolved = resolveConnectOption(connector, options, maybeMethod);
            if (Result.isFailure(resolved)) return refused(resolved.failure);
            if (Option.contains(firstStep(resolved.success.option), "done") && resolved.success.option.inputs.length > 0) {
              if (!validInputs(resolved.success.option, inputs)) {
                return refused("Enter the requested connector inputs.");
              }
              return await connectWithCredential(ctx, named, JSON.stringify(inputs), maybeMethod, {
                requested,
                reach: effectiveReach,
              });
            }
          }
          return await startDevice(ctx, named, owner.success, maybeMethod, inputs, requested);
        }
        return await connectWithCredential(ctx, named, maybeBlob.value, maybeMethod, {
          requested,
          reach: effectiveReach,
        });
      },
    }),

    /**
     * Polls an in-flight device-code `connect` request and binds the chosen `<connector>.<id>` alias on completion.
     * Strictly restricted to organization owners.
     */
    pollConnect: action({
      args: {
        connector: v.string(),
        requestId: v.string(),
        id: v.optional(v.string()),
        sessionToken: v.string(),
      },
      returns: connectResultValidator,
      handler: async (ctx, args): Promise<ConnectResult> => {
        const { requestId } = args;
        const owner = await ownerOf(ctx, {
          ...caller,
          sessionToken: args.sessionToken,
        });
        if (Result.isFailure(owner)) return owner.failure;
        const maybeConnector = findConnector(args.connector);
        if (Option.isNone(maybeConnector)) return UNAVAILABLE;
        const connector = maybeConnector.value;
        const { mount } = connector;
        const maybeDeviceFns = Option.all({
          poll: findComponentFunction<"action">(components, { mount, module: "deviceSignIn", name: "poll" }),
          present: findComponentFunction<"query">(components, { mount, module: "deviceSignIn", name: "present" }),
        });
        if (Option.isNone(maybeDeviceFns)) return UNAVAILABLE;
        const options = await readConnectOptions(ctx, components, connector, organization);
        if (options.length === 0) return UNAVAILABLE;
        if (!options.some((option) => Option.contains(firstStep(option), "device-code"))) {
          return options.some((option) => Option.contains(firstStep(option), "oauth-pkce")) ? AWAITS_REDIRECT : UNAVAILABLE;
        }
        const signInReach = signInReachOf(connector);
        if (signInReach.status === "refused") return refused(signInReach.reason);

        const maybePending = await records.findPending(ctx, { mount, requestId });
        if (Option.exists(maybePending, (pending) => pending.owner !== owner.success)) return refused("This connect request belongs to another owner.");
        const alias = Option.match(maybePending, {
          onNone: () => Option.getOrElse(Option.fromUndefinedOr(args.id), () => "default"),
          onSome: (pending) => pending.alias,
        });
        if (!isValidConnectionAlias(alias)) return INVALID_NAME;

        const named = { connector, alias };
        const result = Schema.decodeUnknownSync(DevicePoll)(
          await ctx.runAction(maybeDeviceFns.value.poll, {
            owner: owner.success,
            requestId,
            organization,
            uses: [{ organization, reach: signInReach.reach }],
          }),
        );
        switch (result.status) {
          case "pending": {
            const presented = await ctx.runQuery(maybeDeviceFns.value.present, { owner: owner.success, organization, requestId });
            const maybeWaiting = Option.filter(Schema.decodeUnknownOption(DeviceStarted)(presented), (instructions) => instructions.requestId === requestId);
            if (Option.isSome(maybeWaiting))
              return { status: "waiting", ...describe(named), requestId, step: deviceStepOf(maybeWaiting.value, result.pollAfterMs) };
            await records.forgetPending(ctx, { mount, requestId });
            return EXPIRED;
          }
          case "connected": {
            if (Option.isNone(result.connectionId)) return UNAVAILABLE;
            const componentConnection = result.connectionId.value;
            const connectionId = await recordConnection(ctx, named, componentConnection);
            await records.forgetPending(ctx, { mount, requestId });
            await reconcile(ctx, mount, false);
            const accounts = Schema.decodeUnknownSync(AttachedAccounts)(await ctx.runQuery(read(mount, "forOrganization"), { organization }));
            const maybeAccount = Option.map(
              Array.findFirst(accounts, ({ connection }) => connection === componentConnection),
              ({ account }) => account,
            );
            const account = Option.getOrElse(maybeAccount, () => ({ id: result.account, name: result.account }));
            await registerEdgeWebhookRoute({ connector, connectionId, account, maybeFetch: Option.none() });
            return {
              status: "connected",
              ...describe(named),
              connectionId,
              account,
            };
          }
          case "expired":
            await records.forgetPending(ctx, { mount, requestId });
            return EXPIRED;
          case "denied":
          case "refused":
            await records.forgetPending(ctx, { mount, requestId });
            return refused(result.reason);
        }
      },
    }),
  };
};
