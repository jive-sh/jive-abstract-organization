import { MODEL_BINDING_DEFAULTS, type ActivityModelBinding, type BoundResource } from "@jive-sh/workflow-platform";
import { v, type Infer } from "convex/values";
import { Array, Option, Predicate, Record, Schema } from "effect";
import type { ConnectorIdentity } from "jive-abstract-connector";
import { findEnabledAccount } from "../named-resources/account";
import { componentFunction, findComponentFunction, type ComponentFunction } from "./component-function";
import { AttachedConnections, ProvidedTypes } from "./connection-answers";

/**
 * One connector the organization installs: the name its component is mounted under, and the connector package's own
 * identity (`githubIdentity`): the system it connects to, its name, and how a person signs in to it.
 */
export interface InstalledConnector {
  readonly mount: string;
  /** A git host connector's identity also says how its pipelines' tokens look, which the CI gate reads (`pipelineIdentitiesOf`). */
  readonly identity: ConnectorIdentity;
  /** Whether the mounted component supports requested-resource sign-in selection. */
  readonly requestedResources: boolean;
  /** Whether the mounted component checks the workflow grant and exact model in its capacity query. */
  readonly modelGroups: boolean;
  /**
   * The connectors this one replaces, which the organization still installs until their connections have moved here:
   * each one's mount, and the resource types (this connector's own names) its sign-in already covers. The deploy moves
   * each of their connections here without opening its credential (`connectionMovePlan`). Empty for one that replaces none.
   */
  readonly movesFrom: ReadonlyArray<ConnectionMoveSource>;
}

/** A resource type of one provider, as a connector's schema and a connection's resources name it. */
export interface ProvidedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** One connector a connector replaces, and what that connector's sign-in covers of the new one's resource types. */
export interface ConnectionMoveSource {
  readonly mount: string;
  readonly covers: ReadonlyArray<ProvidedResource>;
}

/**
 * One connection of one of the organization's own connectors, with what its connector provides: what a workflow's
 * resource may be bound to. `connection` is `<mount>:<the component's connection id>`, the form Jive's server used.
 * It names an account and holds no credential.
 */
export const connectionValidator = v.object({
  connection: v.string(),
  system: v.string(),
  types: v.array(v.object({ provider: v.string(), type: v.string() })),
});
export type Connection = Infer<typeof connectionValidator>;

/** One grant on a connector, as its `connection.allow` takes it. */
export interface ConnectorGrant {
  readonly resourceType: string;
  readonly instance: string;
  readonly permission: string;
  readonly maybeImmutableId: Option.Option<string>;
}

/** A query's or mutation's `runQuery`, the only thing the inventory reads through. */
export interface InventoryReader {
  runQuery(reference: ComponentFunction<"query">, args: Record<string, unknown>): Promise<unknown>;
}

/** A mutation's `runMutation`, which the inventory writes grants through. */
export interface InventoryWriter {
  runMutation(reference: ComponentFunction<"mutation">, args: Record<string, unknown>): Promise<unknown>;
}

/** A connection id read into its mount and the component's own id. */
export interface ConnectionAddress {
  readonly connector: InstalledConnector;
  readonly componentConnection: string;
}

/** The same, with what may be granted on each type: none for a connector that doesn't say. */
const TypesWithPermissions = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    type: Schema.String,
    permissions: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  }),
);
const AttachedAccounts = Schema.Array(
  Schema.Struct({
    connection: Schema.String,
    account: Schema.Struct({ id: Schema.String }),
    resources: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ provider: Schema.String, resourceType: Schema.String }))),
  }),
);
const CapacityWindow = Schema.StructWithRest(Schema.Struct({ window: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]);
const encodePublicWindow = Schema.encodeSync(
  Schema.Struct({
    window: Schema.String,
    remainingPercent: Schema.OptionFromNullOr(Schema.Number),
    resetsAt: Schema.OptionFromOptionalKey(Schema.Number),
  }),
);
const maybeNumber = Option.liftPredicate(Predicate.isNumber);
/** One window of a connector's allowance with only what may be public: its label, when it resets, and what remains where that is a percentage. */
const publicWindow = ({ window, ...given }: typeof CapacityWindow.Type) =>
  encodePublicWindow({
    window,
    remainingPercent: Option.filter(maybeNumber(given["remainingPercent"]), (percent) => percent >= 0 && percent <= 100),
    resetsAt: maybeNumber(given["resetsAt"]),
  });
/** A refusal must not authorize a reading, even if the connector also returned availability or a plan. */
const ModelCapacity = Schema.Struct({ available: Schema.Boolean, status: Schema.optionalKey(Schema.Never) });
/** What is sent for a connector that doesn't say its allowance. */
export const NO_WINDOWS = Schema.encodeSync(Schema.Struct({ windows: Schema.OptionFromNullOr(Schema.Never) }))({ windows: Option.none() });
const decodeWindows = Schema.decodeUnknownOption(Schema.Array(CapacityWindow));

/**
 * The organization's connections, read from its own connector components every time, so a connection made or ended
 * since the last deploy is what a binding sees at once. `organization` is the name every connector keeps this
 * organization's connections under: the one tenant of this server's components.
 */
export class ConnectorInventory {
  constructor(
    private readonly input: {
      readonly organization: string;
      readonly installed: ReadonlyArray<InstalledConnector>;
      readonly components: Readonly<Record<string, object>>;
    },
  ) {}

  private read(ctx: InventoryReader, mount: string, name: "types" | "forOrganization", args: Record<string, unknown>): Promise<unknown> {
    return ctx.runQuery(componentFunction<"query">(this.input.components, { mount, module: "connection", name }), args);
  }

  /** Where a connection id points: none for an id of no installed connector. */
  findAddress(connection: string): Option.Option<ConnectionAddress> {
    const separator = connection.indexOf(":");
    if (separator <= 0 || separator === connection.length - 1) return Option.none();
    return Option.map(
      Array.findFirst(this.input.installed, ({ mount }) => mount === connection.slice(0, separator)),
      (connector) => ({
        connector,
        componentConnection: connection.slice(separator + 1),
      }),
    );
  }

  private async ofConnector(ctx: InventoryReader, { mount, identity }: InstalledConnector): Promise<ReadonlyArray<Connection>> {
    const [types, attached] = await Promise.all([
      this.read(ctx, mount, "types", {}),
      this.read(ctx, mount, "forOrganization", { organization: this.input.organization }),
    ]);
    const declared = Schema.decodeUnknownSync(ProvidedTypes)(types);
    return Schema.decodeUnknownSync(AttachedConnections)(attached).map(({ connection }) => ({
      connection: `${mount}:${connection}`,
      system: identity.system,
      types: [...declared],
    }));
  }

  /** The installed connectors that implement `provider` (`compute`), whether or not they hold a connection yet. */
  async providing(ctx: InventoryReader, provider: string): Promise<ReadonlyArray<InstalledConnector>> {
    const described = await Promise.all(
      this.input.installed.map(async (connector) => ({
        connector,
        types: Schema.decodeUnknownSync(ProvidedTypes)(await this.read(ctx, connector.mount, "types", {})),
      })),
    );
    return described.filter(({ types }) => types.some((type) => type.provider === provider)).map(({ connector }) => connector);
  }

  /** Every connection of every installed connector. */
  async connections(ctx: InventoryReader): Promise<ReadonlyArray<Connection>> {
    return (await Promise.all(this.input.installed.map((connector) => this.ofConnector(ctx, connector)))).flat();
  }

  /**
   * Makes `grants` the only ones `holder` has on `connection`, one of the organization's connections (`<mount>:<id>`);
   * an empty list takes them all away. The connector refuses a type, permission or instance it doesn't have.
   */
  async allow(
    ctx: InventoryWriter,
    input: { readonly connection: string; readonly holder: string; readonly grants: ReadonlyArray<ConnectorGrant> },
  ): Promise<void> {
    const { connector, componentConnection } = Option.getOrThrowWith(
      this.findAddress(input.connection),
      () => new Error(`${input.connection} is no connection of an installed connector`),
    );
    await ctx.runMutation(componentFunction<"mutation">(this.input.components, { mount: connector.mount, module: "connection", name: "allow" }), {
      connection: componentConnection,
      organization: this.input.organization,
      holder: input.holder,
      grants: input.grants.map(({ resourceType, instance, permission, maybeImmutableId }) => ({
        resourceType,
        instance,
        permission,
        ...Record.getSomes({ immutableId: maybeImmutableId }),
      })),
    });
  }

  /** Capacity reported by the bound inference connector for this installed instance and workflow grant. */
  async inferenceAvailable(ctx: InventoryReader, bound: { readonly connection: string; readonly instance: string }, holder: string): Promise<boolean> {
    const maybeAddress = this.findAddress(bound.connection);
    if (Option.isNone(maybeAddress)) return false;
    const {
      connector: { mount },
      componentConnection,
    } = maybeAddress.value;
    const capacity = await ctx.runQuery(componentFunction<"query">(this.input.components, { mount, module: "inference", name: "capacity" }), {
      connection: componentConnection,
      caller: { organization: this.input.organization, holder },
      id: bound.instance,
    });
    return Option.exists(Schema.decodeUnknownOption(ModelCapacity)(capacity), ({ available }) => available);
  }

  /** Only an authorized reading can name a connector. Never forward the connector's raw response. */
  async findModelCapacity(ctx: InventoryReader, binding: BoundResource, holder: string, model: string): Promise<Option.Option<ActivityModelBinding>> {
    const maybeAddress = Option.filter(this.findAddress(binding.connection), ({ connector }) => connector.modelGroups && this.isMountedOnce(connector.mount));
    if (Option.isNone(maybeAddress) || binding.instance === "" || binding.instance === "*") return Option.none();
    const {
      connector: { mount, identity },
      componentConnection,
    } = maybeAddress.value;
    const module = binding.provider === "classifier" ? "classifiers" : "inference";
    const answer = await ctx.runQuery(componentFunction<"query">(this.input.components, { mount, module, name: "capacity" }), {
      connection: componentConnection,
      caller: { organization: this.input.organization, holder },
      id: binding.instance,
      model,
    });
    if (!Predicate.isObject(answer)) return Option.none();
    return Option.map(Schema.decodeUnknownOption(ModelCapacity)(answer), ({ available }) => ({
      ...MODEL_BINDING_DEFAULTS,
      icon: identity.system,
      connector: identity.name,
      available,
      maybeWindows: Option.map(decodeWindows(answer["windows"]), (windows) => windows.map(publicWindow)),
      maybePlan: Option.liftPredicate(Predicate.isString)(answer["plan"]),
    }));
  }

  private isMountedOnce(mount: string): boolean {
    return this.input.installed.filter((one) => one.mount === mount).length === 1;
  }

  /** Check the enabled account as well as the component's catalog before handing out compute capabilities. */
  async findComputeConnection(
    ctx: InventoryReader,
    connection: string,
    type: string,
  ): Promise<
    Option.Option<{
      readonly mount: string;
      readonly providerAccountId: string;
      readonly permissions: ReadonlyArray<string>;
    }>
  > {
    const maybeAddress = this.findAddress(connection);
    if (Option.isNone(maybeAddress) || !/^[^:\s\p{Cc}\p{Cf}]+:[^:\s\p{Cc}\p{Cf}]+$/u.test(connection)) return Option.none();
    const {
      connector: { mount },
      componentConnection,
    } = maybeAddress.value;
    if (!this.isMountedOnce(mount) || Option.isNone(findComponentFunction<"query">(this.input.components, { mount, module: "connection", name: "types" })))
      return Option.none();
    const provided = Schema.decodeUnknownSync(TypesWithPermissions)(await this.read(ctx, mount, "types", {})).filter((one) => one.type === type);
    const maybePermissions = Option.flatMap(Array.head(provided), ({ provider, permissions }) => (provider === "compute" ? permissions : Option.none()));
    if (provided.length !== 1 || Option.isNone(maybePermissions)) return Option.none();
    const permissions = maybePermissions.value;
    if (type === "worker" && !permissions.includes("run")) return Option.none();
    const attached = Schema.decodeUnknownSync(AttachedAccounts)(await this.read(ctx, mount, "forOrganization", { organization: this.input.organization })).map(
      ({ resources, ...account }) => ({ ...account, resources: Option.getOrElse(resources, () => []) }),
    );
    return Option.map(findEnabledAccount(attached, { connection: componentConnection, provider: "compute", type }), ({ account }) => ({
      mount,
      providerAccountId: account.id,
      permissions,
    }));
  }

  /** One connection, reading only its own connector: none when it is no connection of this organization's. */
  async findConnection(ctx: InventoryReader, connection: string): Promise<Option.Option<Connection>> {
    const maybeAddress = this.findAddress(connection);
    if (Option.isNone(maybeAddress)) return Option.none();
    return Array.findFirst(await this.ofConnector(ctx, maybeAddress.value.connector), (one) => one.connection === connection);
  }
}
