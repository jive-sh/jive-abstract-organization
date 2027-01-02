import { internalActionGeneric, type ActionBuilder, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { v } from "convex/values";
import { Array as Arr, Effect, Equal, Option, Predicate, Record as Rec, Schema } from "effect";
import {
  dashboardResource,
  monitorResource,
  observability,
  type DashboardResource,
  type DashboardSpec,
  type MonitorResource,
  type MonitorSpec,
} from "jive-resource-provider-observability";
import { providerValue, type OrganizationObservabilityConfig } from "../../src/shared/observability-declaration";
import { findEnabledAccount } from "../named-resources/account";
import { readCliState } from "./cli-state";
import { DEFAULT_CONNECTORS_MODULE } from "./cli-tables";
import { componentFunction } from "./component-function";
import { ProvidedTypes, ResourceType } from "./connection-answers";
import { ConnectorInventory, type InstalledConnector } from "./inventory";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;
const Accounts = Schema.Array(
  Schema.Struct({
    connection: Schema.NonEmptyString,
    account: Schema.Struct({ id: Schema.NonEmptyString }),
    status: Schema.Struct({ _tag: Schema.String }),
    resources: Schema.Array(ResourceType),
  }),
);
const provider = observability.kind;
const resources = { dashboard: providerValue(dashboardResource), monitor: providerValue(monitorResource) };
type Kind = keyof typeof resources;
type Spec = DashboardSpec | MonitorSpec;
type Resource = DashboardResource | MonitorResource;

interface Deployment {
  readonly organization: string;
  readonly installed: ReadonlyArray<InstalledConnector>;
  readonly components: Readonly<Record<string, object>>;
  readonly maybeObservability: Option.Option<OrganizationObservabilityConfig>;
}

interface Target {
  readonly mount: string;
  readonly connection: string;
  readonly account: string;
}

// Compare only declared fields. Providers can supply defaults inside widgets and return live monitor state.
const matches = (desired: unknown, actual: unknown): boolean => {
  if (Arr.isArray(desired)) return Arr.isArray(actual) && desired.length === actual.length && desired.every((item, i) => matches(item, actual[i]));
  if (!Predicate.isObject(desired) || !Predicate.isObject(actual)) return Equal.equals(desired, actual);
  const query = desired["kind"] === "metric" || desired["kind"] === "log";
  return Object.entries(desired).every(([key, value]) => {
    // Providers may omit empty query collections. A populated filter must still match in both directions.
    const present = Object.hasOwn(actual, key);
    if (query && key === "filter") return Equal.equals(value, present ? actual[key] : {});
    if (query && key === "groupBy") return Equal.equals(value, present ? actual[key] : []);
    return present && matches(value, actual[key]);
  });
};

const changesFor = (spec: Spec, resource: Resource) => {
  const { namespace: _namespace, name: _name, ...fields }: Readonly<Record<string, unknown>> = spec;
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    // Keep tags a connector or operator has attached.
    if (key === "tags" && "tags" in resource && "tags" in spec) {
      const tags = Option.getOrElse(Option.fromUndefinedOr(spec.tags), () => []);
      if (tags.some((tag) => !resource.tags.includes(tag))) changes[key] = Arr.dedupe([...resource.tags, ...tags]);
    } else if (!matches({ [key]: value }, resource)) {
      changes[key] = value;
    }
  }
  return changes;
};

const sameResource = (left: Resource, right: Resource) =>
  left.id === right.id && left.immutableId === right.immutableId && left.namespace === right.namespace && left.name === right.name;

const call = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => new Error(`Could not ${operation}. Check the observability connection and redeploy.`) });

class Reconciliation {
  private readonly inventory: ConnectorInventory;

  constructor(
    private readonly ctx: GenericActionCtx<GenericDataModel>,
    private readonly deployment: Deployment,
  ) {
    this.inventory = new ConnectorInventory(deployment);
  }

  private *target(kinds: ReadonlyArray<Kind>): Effect.fn.Return<Target, Error> {
    const { organization, components } = this.deployment;
    const { defaults } = yield* call("read provider defaults", () => readCliState(this.ctx, DEFAULT_CONNECTORS_MODULE));
    const selected = defaults.filter((item) => item.provider === provider);
    const maybeAddress = Option.flatMap(Arr.head(selected), ({ connectionId }) => this.inventory.findAddress(connectionId));
    if (selected.length !== 1 || Option.isNone(maybeAddress)) {
      return yield* Effect.fail(new Error("Set one connected account as the organization's observability default and redeploy."));
    }
    const { connector, componentConnection: connection } = maybeAddress.value;
    const { mount } = connector;
    const query = (name: string, args: Record<string, string>) =>
      call(`read observability ${name}`, () => this.ctx.runQuery(componentFunction<"query">(components, { mount, module: "connection", name }), args));
    const maybeTypes = Schema.decodeUnknownOption(ProvidedTypes)(yield* query("types", {}));
    const maybeAccounts = Schema.decodeUnknownOption(Accounts)(yield* query("forOrganization", { organization }));
    if (Option.isNone(maybeAccounts) || Option.isNone(maybeTypes)) {
      return yield* Effect.fail(new Error("The observability connector returned unreadable account or resource information."));
    }
    for (const type of kinds) {
      const maybeAccount = findEnabledAccount(maybeAccounts.value, { connection, provider, type });
      if (
        Option.isNone(maybeAccount) ||
        maybeAccount.value.status._tag !== "Connected" ||
        maybeTypes.value.filter((entry) => entry.provider === provider && entry.type === type).length !== 1
      ) {
        return yield* Effect.fail(new Error(`Connect the default observability account with ${type} access for this organization and redeploy.`));
      }
    }
    const maybeSelected = Arr.findFirst(maybeAccounts.value, (item) => item.connection === connection);
    if (Option.isNone(maybeSelected)) return yield* Effect.fail(new Error("The observability account is no longer connected."));
    return { mount, connection, account: maybeSelected.value.account.id };
  }

  private *reconcile(kind: Kind, specs: ReadonlyArray<Spec>, target: Target): Effect.fn.Return<void, Error> {
    const { organization, components } = this.deployment;
    const { mount, connection } = target;
    const { module, id } = observability.resourceTypes[kind];
    const resource = resources[kind];
    const listed = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Literal("listed"), resources: Schema.Array(resource) }));
    const found = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Literal("found"), resource }));
    const ready = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Literal("ready"), resource }));
    const invoke = (name: "list" | "create" | "get" | "update", args: Record<string, unknown>, label: string) =>
      call(`${name} ${label}`, () =>
        this.ctx.runAction(componentFunction<"action">(components, { mount, module, name }), { organization, connection, ...args }),
      );

    for (const [namespace, declarations] of Object.entries(Arr.groupBy(specs, (spec) => spec.namespace))) {
      const scope = `observability.${kind} in ${namespace}`;
      const valid = (item: Resource) => {
        const maybeId: Option.Option<{ readonly reach: string }> = id.parseId(item.id);
        return item.namespace === namespace && item.immutableId.trim() !== "" && Option.exists(maybeId, (parsed) => parsed.reach === namespace);
      };
      const readNamespace = Effect.gen(function* () {
        const maybeList = listed(yield* invoke("list", { parent: { namespace } }, scope));
        if (Option.isNone(maybeList) || !maybeList.value.resources.every(valid)) {
          return yield* Effect.fail(new Error(`Could not verify the list of ${scope}. Check namespace access and the connector's response.`));
        }
        const existing = maybeList.value.resources;
        const ids = new Set(existing.map((item) => item.id));
        const immutableIds = new Set(existing.map((item) => item.immutableId));
        const byName = Arr.groupBy(existing, (item) => item.name);
        const duplicate = declarations.some((spec) => Option.exists(Rec.get(byName, spec.name), (items) => items.length > 1));
        if (ids.size !== existing.length || immutableIds.size !== existing.length || duplicate) {
          return yield* Effect.fail(new Error(`Ambiguous ${scope}. Resolve duplicate names or IDs before redeploying.`));
        }
        return { ids, immutableIds, find: (name: string) => Option.map(Rec.get(byName, name), (items) => Arr.headNonEmpty(items)) };
      });
      const { ids, immutableIds, find } = yield* readNamespace;
      const created: Array<Resource> = [];
      for (const spec of declarations) {
        const label = `${scope} named ${JSON.stringify(spec.name)}`;
        const maybeExisting = find(spec.name);
        let write: { readonly name: "create" | "update"; readonly args: Record<string, unknown> };
        if (Option.isNone(maybeExisting)) {
          write = { name: "create", args: { spec } };
        } else {
          const prior = maybeExisting.value;
          const maybeCurrent = found(yield* invoke("get", { id: prior.id }, label));
          if (Option.isNone(maybeCurrent) || !sameResource(prior, maybeCurrent.value.resource)) {
            return yield* Effect.fail(new Error(`Could not confirm the identity of ${label}. Check the resource before redeploying.`));
          }
          const current = maybeCurrent.value.resource;
          const changes = changesFor(spec, current);
          if (Object.keys(changes).length === 0) continue;
          if ("version" in current) changes["expectedVersion"] = current.version;
          write = { name: "update", args: { id: current.id, changes } };
        }

        if (!Equal.equals(target, yield* this.target([kind]))) {
          return yield* Effect.fail(new Error(`The default observability account changed before writing ${label}. Redeploy to use the new account.`));
        }
        const maybeWritten = ready(yield* invoke(write.name, write.args, label));
        if (Option.isNone(maybeWritten)) {
          return yield* Effect.fail(new Error(`The connector did not confirm ${write.name} for ${label}. Check access and concurrent edits.`));
        }
        const result = maybeWritten.value.resource;
        const identityMatches = Option.match(maybeExisting, {
          onNone: () => !ids.has(result.id) && !immutableIds.has(result.immutableId),
          onSome: (previous) => sameResource(previous, result),
        });
        if (!identityMatches || !valid(result) || result.name !== spec.name || Object.keys(changesFor(spec, result)).length > 0) {
          return yield* Effect.fail(
            new Error(`The connector returned a different identity or configuration for ${label}. Check provider support before redeploying.`),
          );
        }
        ids.add(result.id);
        immutableIds.add(result.immutableId);
        if (write.name === "create") created.push(result);
      }
      // The provider has no atomic create-by-name. Detect competing creates visible after this batch.
      if (created.length > 0) {
        const confirmed = yield* readNamespace;
        if (!created.every((item) => Option.exists(confirmed.find(item.name), (current) => sameResource(item, current)))) {
          return yield* Effect.fail(new Error(`Could not confirm the new resources for ${scope}. Check for concurrent edits before redeploying.`));
        }
      }
    }
  }

  *run(): Effect.fn.Return<true, Error> {
    const { maybeObservability } = this.deployment;
    if (Option.isNone(maybeObservability)) return yield* Effect.fail(new Error("Missing observability declaration. Rebuild the organization."));
    const { dashboards, monitors } = maybeObservability.value;
    const kinds: Array<Kind> = [];
    if (dashboards.length > 0) kinds.push("dashboard");
    if (monitors.length > 0) kinds.push("monitor");
    const target = yield* this.target(kinds);
    yield* this.reconcile("dashboard", dashboards, target);
    yield* this.reconcile("monitor", monitors, target);
    if (!Equal.equals(target, yield* this.target(kinds))) {
      return yield* Effect.fail(new Error("The default observability account changed during reconciliation. Redeploy to use the new account."));
    }
    return true;
  }
}

/** Only the deployed organization definition supplies desired state. The deploy caller cannot select a tenant or pass credentials. */
export const observabilityReconciler = (deployment: Deployment) =>
  internalAction({
    args: {},
    returns: v.literal(true),
    handler: (ctx) => Effect.runPromise(Effect.gen(() => new Reconciliation(ctx, deployment).run())),
  });
