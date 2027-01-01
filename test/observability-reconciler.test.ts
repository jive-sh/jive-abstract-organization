import { describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, internalQueryGeneric, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Array as Arr, Option } from "effect";
import {
  dashboardChanges,
  dashboardSpec,
  monitorChanges,
  monitorSpec,
  type DashboardResource,
  type DashboardSpec,
  type MonitorResource,
  type MonitorSpec,
} from "jive-resource-provider-observability";
import { observabilityReconciler } from "../app/connectors/observability-reconciler";
import type { OrganizationObservabilityConfig } from "../src/shared/observability-declaration";
import {
  CONNECTOR_SPEC_DEFAULTS,
  ORGANIZATION_DEFAULTS,
  connector,
  createOrganization,
  hydrateOrganizationDefinition,
} from "../src/shared/organization-declaration";

const installed = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "reports",
  identity: { system: "example", name: "Reports", signIn: { _tag: "NotOffered" }, reach: "account", passkeySites: [] },
});
const dashboard: DashboardSpec = {
  namespace: "prod",
  name: "API",
  tags: ["service"],
  widgets: [
    {
      id: "latency",
      title: "p95",
      panelType: "stat",
      layout: { x: 0, y: 0, w: 4, h: 2 },
      query: { kind: "promql", query: "latency" },
    },
  ],
};
const monitor: MonitorSpec = {
  namespace: "prod",
  name: "API",
  query: { kind: "metric", metric: "errors", aggregation: "sum", filter: { code: "500", region: "east" } },
  message: "Check API",
  threshold: 3,
  operator: "gte",
  windowSeconds: 300,
};
const desired = { dashboards: [dashboard], monitors: [monitor] };
const declare = (config: OrganizationObservabilityConfig) =>
  createOrganization({ ...ORGANIZATION_DEFAULTS, name: "acme", connectors: [installed], maybeObservability: Option.some(config) });

describe("organization observability declarations", () => {
  test("omitted, legacy and empty configurations need no deployment action", () => {
    const { maybeObservability: _omitted, ...legacy } = ORGANIZATION_DEFAULTS;
    expect(createOrganization({ ...legacy, name: "acme" }).maybeObservability).toEqual(Option.none());
    expect(declare({ dashboards: [], monitors: [] }).maybeObservability).toEqual(Option.none());
  });

  test("preserves both provider specs across snapshot hydration without granting access", () => {
    const definition = hydrateOrganizationDefinition({
      snapshot: {
        name: "acme",
        workflowNames: [],
        resources: [],
        teams: [],
        repositoryGrants: [],
        workflowGrants: [],
        twoFactorRules: [],
        observability: desired,
      },
      connectors: [installed],
      workflows: [],
    });
    expect(definition.maybeObservability).toEqual(Option.some(desired));
    expect(definition.authzPolicy.declaredResources).toEqual([]);
  });

  test("rejects duplicate names per kind and namespace, unsafe scopes, non-JSON numbers and undeclared credential fields", () => {
    expect(() => declare({ ...desired, dashboards: [dashboard, dashboard] })).toThrow("Duplicate");
    expect(() => declare({ ...desired, monitors: [monitor, monitor] })).toThrow("Duplicate");
    expect(() => declare({ ...desired, monitors: [{ ...monitor, namespace: "prod/other" }] })).toThrow("namespace");
    expect(() => declare({ ...desired, dashboards: [{ ...dashboard, name: " API " }] })).toThrow("name");
    expect(() => declare({ ...desired, monitors: [{ ...monitor, threshold: Infinity }] })).toThrow("Invalid observability");
    expect(() => declare({ ...desired, monitors: [{ ...monitor, windowSeconds: 0 }] })).toThrow("windowSeconds");
    const repeated = { ...dashboard, widgets: [...dashboard.widgets, ...dashboard.widgets] };
    expect(() => declare({ ...desired, dashboards: [repeated] })).toThrow("widget");
    const withToken = { ...dashboard, token: "private" };
    const withCredentials = { ...desired, credentials: "private" };
    expect(() => declare({ ...desired, dashboards: [withToken] })).toThrow("Invalid observability");
    expect(() => declare(withCredentials)).toThrow("Invalid observability");
    expect(declare({ ...desired, dashboards: [dashboard, { ...dashboard, namespace: "test" }] }).maybeObservability._tag).toBe("Some");
  });
});

const dashboardOf = (spec: DashboardSpec): DashboardResource => ({
  ...spec,
  id: `${spec.namespace}/db1`,
  immutableId: "db1",
  description: "Service health",
  tags: ["managed", "service"],
  timeRange: { type: "relative", value: "1h" },
  refreshIntervalSeconds: 60,
  sections: [],
  variables: [],
  widgets: spec.widgets.map((widget) => (widget.query.kind === "promql" ? { ...widget, query: { ...widget.query, displayType: "stat" } } : widget)),
  version: 7,
  url: "https://example.org/dashboards/db1",
});
const monitorOf = (spec: MonitorSpec): MonitorResource => ({
  ...spec,
  id: `${spec.namespace}/m1`,
  immutableId: "m1",
  enabled: true,
  severity: "warning",
  mutedUntil: 123,
  state: "alert",
  url: "https://example.org/monitors/m1",
});

const harness = (config: OrganizationObservabilityConfig = desired) => {
  const state = {
    dashboards: Array.of<DashboardResource>(),
    monitors: Array.of<MonitorResource>(),
    writes: Array.of<unknown>(),
    lists: Array.of<string>(),
    defaults: [{ provider: "observability", connectionId: "reports:c1" }],
    enabled: ["dashboard", "monitor"],
    status: "Connected",
    account: "account-1",
    refuseList: false,
    refuseUpdate: false,
    throwCreate: false,
    changeAccount: false,
    concurrentCreate: false,
    replaceOnGet: false,
    wrongReply: false,
  };
  const { maybeObservability } = declare(config);
  const app = convexTest(defineSchema({}), {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connectors.ts": async () => ({
      _cliState: internalQueryGeneric({
        args: {},
        handler: () => ({ aliases: [], defaults: state.defaults, bindings: [], workflowResourceBindings: [] }),
      }),
      reconcileObservability: observabilityReconciler({ organization: "acme", installed: [installed], components: componentsGeneric(), maybeObservability }),
    }),
  });
  const scope = { connection: v.literal("c1"), organization: v.literal("acme") };
  const listArgs = { ...scope, parent: v.object({ namespace: v.literal("prod") }) };
  const refused = { status: "refused", reason: "private-provider-reason" };
  app.registerComponent("reports", defineSchema({}), {
    "/convex/_generated/api.js": async () => ({}),
    "/convex/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => ["dashboard", "monitor"].map((type) => ({ provider: "observability", type })) }),
      forOrganization: queryGeneric({
        args: { organization: v.literal("acme") },
        handler: () => [
          {
            connection: "c1",
            account: { id: state.account },
            resources: state.enabled.map((resourceType) => ({ provider: "observability", resourceType })),
            status: { _tag: state.status },
          },
        ],
      }),
    }),
    "/convex/dashboards.ts": async () => ({
      list: actionGeneric({
        args: listArgs,
        handler: () => {
          state.lists.push("dashboard");
          if (state.changeAccount) state.account = "account-2";
          return state.refuseList ? refused : { status: "listed", resources: state.dashboards };
        },
      }),
      get: actionGeneric({
        args: { ...scope, id: v.literal("prod/db1") },
        handler: () => {
          const resource = Option.getOrThrow(Arr.head(state.dashboards));
          return { status: "found", resource: state.replaceOnGet ? { ...resource, immutableId: "other" } : resource };
        },
      }),
      create: actionGeneric({
        args: { ...scope, spec: dashboardSpec },
        handler: (_ctx, { spec }) => {
          const resource = dashboardOf(spec);
          state.writes.push({ create: spec });
          state.dashboards.push(resource);
          if (state.concurrentCreate) state.dashboards.push({ ...resource, id: "prod/db2", immutableId: "db2" });
          return { status: "ready", resource: state.wrongReply ? { ...resource, widgets: [] } : resource };
        },
      }),
      update: actionGeneric({
        args: { ...scope, id: v.literal("prod/db1"), changes: dashboardChanges },
        handler: (_ctx, { id, changes }) => {
          const current = Option.getOrThrow(Arr.head(state.dashboards));
          state.writes.push({ id, changes });
          if (state.refuseUpdate || !Option.contains(Option.fromUndefinedOr(changes.expectedVersion), current.version)) return refused;
          const { expectedVersion: _expectedVersion, ...patch } = changes;
          const resource = { ...current, ...patch, version: current.version + 1 };
          state.dashboards = [resource];
          return { status: "ready", resource };
        },
      }),
    }),
    "/convex/monitors.ts": async () => ({
      list: actionGeneric({
        args: listArgs,
        handler: () => {
          state.lists.push("monitor");
          return { status: "listed", resources: state.monitors };
        },
      }),
      get: actionGeneric({
        args: { ...scope, id: v.literal("prod/m1") },
        handler: () => ({ status: "found", resource: Option.getOrThrow(Arr.head(state.monitors)) }),
      }),
      create: actionGeneric({
        args: { ...scope, spec: monitorSpec },
        handler: (_ctx, { spec }) => {
          if (state.throwCreate) throw new Error("private-provider-reason");
          const resource = monitorOf(spec);
          state.writes.push({ create: spec });
          state.monitors.push(resource);
          return { status: "ready", resource };
        },
      }),
      update: actionGeneric({
        args: { ...scope, id: v.literal("prod/m1"), changes: monitorChanges },
        handler: (_ctx, { id, changes }) => {
          state.writes.push({ id, changes });
          const resource = { ...Option.getOrThrow(Arr.head(state.monitors)), ...changes };
          state.monitors = [resource];
          return { status: "ready", resource };
        },
      }),
    }),
  });
  const action = makeFunctionReference<"action">("connectors:reconcileObservability");
  return { state, deploy: () => app.action(action, {}) };
};

describe("internal deploy reconciliation", () => {
  test("creates once, ignores provider defaults, then patches only drift with the latest dashboard version", async () => {
    const { state, deploy } = harness();
    expect(await deploy()).toBe(true);
    expect(state.writes).toEqual([{ create: dashboard }, { create: monitor }]);
    state.writes.length = 0;
    expect(await deploy()).toBe(true);
    expect(state.writes).toEqual([]);
    state.dashboards = [{ ...dashboardOf(dashboard), widgets: [], version: 12 }];
    state.monitors = [{ ...monitorOf(monitor), threshold: 8 }];
    expect(await deploy()).toBe(true);
    expect(state.writes).toEqual([
      { id: "prod/db1", changes: { widgets: dashboard.widgets, expectedVersion: 12 } },
      { id: "prod/m1", changes: { threshold: 3 } },
    ]);
    state.writes.length = 0;
    expect(await deploy()).toBe(true);
    expect(state.writes).toEqual([]);
  });

  test("adds missing dashboard tags without removing the connector's tags or repeatedly updating", async () => {
    const { state, deploy } = harness({ dashboards: [dashboard], monitors: [] });
    state.dashboards.push({ ...dashboardOf(dashboard), tags: ["managed"] });
    await deploy();
    await deploy();
    expect(state.writes).toEqual([{ id: "prod/db1", changes: { tags: ["managed", "service"], expectedVersion: 7 } }]);
  });

  test("leaves undeclared resources alone and never contacts an undeclared type", async () => {
    const { state, deploy } = harness({ dashboards: [], monitors: [monitor] });
    state.enabled = ["monitor"];
    const other = { ...monitorOf(monitor), name: "unmanaged", id: "prod/other", immutableId: "other" };
    state.monitors.push(other);
    await deploy();
    expect(state.monitors).toEqual([other, monitorOf(monitor)]);
    expect(state.lists).toEqual(["monitor", "monitor"]);
  });

  test("detects a competing create and leaves both resources intact on retry", async () => {
    const { state, deploy } = harness();
    state.concurrentCreate = true;
    await expect(deploy()).rejects.toThrow("Ambiguous");
    await expect(deploy()).rejects.toThrow("Ambiguous");
    expect(state.dashboards).toHaveLength(2);
    expect(state.writes).toEqual([{ create: dashboard }]);
  });

  test("rejects duplicate names, foreign IDs and identity changes without writing", async () => {
    const { state, deploy } = harness();
    const current = dashboardOf(dashboard);
    state.dashboards = [current, { ...current, id: "prod/db2", immutableId: "db2" }];
    await expect(deploy()).rejects.toThrow("Ambiguous");
    state.dashboards = [{ ...current, id: "other/db1" }];
    await expect(deploy()).rejects.toThrow("verify the list");
    state.dashboards = [{ ...current, namespace: "other" }];
    await expect(deploy()).rejects.toThrow("verify the list");
    state.dashboards = [current];
    state.replaceOnGet = true;
    await expect(deploy()).rejects.toThrow("confirm the identity");
    expect(state.writes).toEqual([]);
  });

  test("refuses disabled or expired access, stale defaults and account changes before a write", async () => {
    const { state, deploy } = harness();
    state.enabled = ["dashboard"];
    await expect(deploy()).rejects.toThrow("monitor access");
    state.enabled.push("monitor");
    state.status = "SignInExpired";
    await expect(deploy()).rejects.toThrow("dashboard access");
    state.status = "Connected";
    state.defaults = [{ provider: "observability", connectionId: "reports:unknown" }];
    await expect(deploy()).rejects.toThrow("dashboard access");
    state.defaults = [];
    await expect(deploy()).rejects.toThrow("Set one connected account");
    expect(state.lists).toEqual([]);
    state.defaults = [{ provider: "observability", connectionId: "reports:c1" }];
    state.changeAccount = true;
    await expect(deploy()).rejects.toThrow("account changed");
    expect(state.writes).toEqual([]);
  });

  test("checks the account again even when no write was necessary", async () => {
    const { state, deploy } = harness({ dashboards: [dashboard], monitors: [] });
    state.dashboards.push(dashboardOf(dashboard));
    state.changeAccount = true;
    await expect(deploy()).rejects.toThrow("account changed during reconciliation");
    expect(state.writes).toEqual([]);
  });

  test("never treats refusals as absence or retries a version conflict with a blind write", async () => {
    const { state, deploy } = harness();
    state.refuseList = true;
    await expect(deploy()).rejects.toThrow("verify the list");
    expect(state.writes).toEqual([]);
    state.refuseList = false;
    state.dashboards.push({ ...dashboardOf(dashboard), widgets: [] });
    state.refuseUpdate = true;
    await expect(deploy()).rejects.toThrow("did not confirm update");
    expect(state.writes).toHaveLength(1);
  });

  test("fails on a lossy provider reply and resumes after a partial deploy without duplicating successful writes", async () => {
    const { state, deploy } = harness();
    state.wrongReply = true;
    await expect(deploy()).rejects.toThrow("different identity or configuration");
    state.wrongReply = false;
    state.throwCreate = true;
    const failed = deploy();
    await expect(failed).rejects.toThrow("Could not create observability.monitor");
    await expect(failed).rejects.not.toThrow("private-provider-reason");
    state.throwCreate = false;
    await deploy();
    expect(state.writes).toEqual([{ create: dashboard }, { create: monitor }]);
  });
});
