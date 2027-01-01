import { describe, expect, test } from "bun:test";
import { resourceTables } from "@jive-sh/workflow-platform";
import type { ConvexHttpClient } from "convex/browser";
import { actionGeneric, componentsGeneric, defineSchema, getFunctionName, makeFunctionReference, queryGeneric } from "convex/server";
import { v } from "convex/values";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import * as onServer from "../app/connectors/on";
import * as onClient from "../app/connectors/on-client";
import * as appIndex from "../app/index";
import {
  ADMIN_TEAM,
  CONNECTORS_ON_ACTION,
  CONNECTORS_ON_CLIENT_DEFAULTS,
  CONNECTOR_ACTION_CALL_DEFAULTS,
  CONNECTOR_DEFAULTS,
  CONNECTOR_SPEC_DEFAULTS,
  DEFAULT_CONNECTORS_MODULE,
  ORGANIZATION_DEFAULTS,
  OnActionArgsSchema,
  OnResultSchema,
  REQUIRE_2FA_DEFAULTS,
  TEAM_DEFAULTS,
  TWO_FACTOR_FUNCTIONS_DEFAULTS,
  connector,
  connectorCliTables,
  connectorFunctions,
  connectorResourceGrant,
  connectorsOn,
  connectorsOnReference,
  createConnectorsOnClient,
  createOrganization,
  defineTeam,
  encodeOnActionArgs,
  hashTwoFactorActionArgs,
  invokeConnectorAction,
  onActionArgsFields,
  onActionArgsValidator,
  onResultValidator,
  orgPermissions,
  organizationAuthz,
  require2FA,
  resolvedConnectionValidator,
  resourceProvider,
  sessionSyncFunctions,
  sessionSyncTables,
  teamAuth,
  teamFunctions,
  teamTables,
  twoFactorAuth,
  twoFactorFunctions,
  twoFactorTables,
  type ConnectorsOnClient,
  type ConnectorsOnReference,
  type ConnectorsOnRunner,
  type OnActionArgs,
} from "../app/index";
import * as rootIndex from "../src/index";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const ORGANIZATION = "acme";
const encodeNullExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));

const github = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity });
const primaryClassifier = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "classifierPrimary",
  identity: {
    system: "acme-classifier",
    name: "Acme Classifier",
    reach: "account",
    passkeySites: [],
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "done" }] } },
  },
});
const backupClassifier = connector({
  ...CONNECTOR_SPEC_DEFAULTS,
  mount: "classifierBackup",
  identity: {
    system: "backup-classifier",
    name: "Backup Classifier",
    reach: "account",
    passkeySites: [],
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "done" }] } },
  },
});

const git = resourceProvider(gitHost);
const apiRepo = git.resource("repository", { connector: github, id: "Acme/API" });

const classifierSchema = [
  {
    provider: "classifier",
    resourceTypes: [
      {
        name: "classifier",
        module: "classifiers",
        label: "Classifiers",
        description: "Text classifiers",
        permissions: ["read", "run"],
        requires: { create: "run", get: "read", list: "read", update: "run", remove: "run" },
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: [{ name: "classify", requires: "run", idArguments: [], args: {}, returns: {} }],
      },
    ],
  },
];

const gitSchema = [
  {
    provider: "git-host",
    resourceTypes: [
      {
        name: "repository",
        module: "repositories",
        label: "Repositories",
        description: "Git repositories",
        permissions: ["read", "write-source"],
        requires: { create: "write-source", get: "read", list: "read", update: "write-source", remove: "write-source" },
        spec: {},
        resource: {},
        changes: {},
        parent: {},
        operations: [{ name: "commitSource", requires: "write-source", idArguments: [], args: {}, returns: {} }],
      },
    ],
  },
];

interface RecordedCall {
  readonly mount: string;
  readonly fn: string;
  readonly args: Readonly<Record<string, unknown>>;
}

const makeTestOrganization = async () => {
  const calls: Array<RecordedCall> = [];
  const twoFactorRules = require2FA({
    ...REQUIRE_2FA_DEFAULTS,
    human: [git.permissions.repository["write-source"](apiRepo)],
    maybeDescription: Option.some("Confirm source commits"),
  });
  const adminTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: ADMIN_TEAM,
    permissions: [
      orgPermissions.all,
      git.permissions.repository["write-source"](apiRepo),
      connectorResourceGrant({
        connector: primaryClassifier,
        provider: "classifier",
        resourceType: "classifier",
        module: "classifiers",
        instance: "*",
        maybeImmutableId: Option.none(),
        permissions: ["read", "run"],
      }),
      connectorResourceGrant({
        connector: backupClassifier,
        provider: "classifier",
        resourceType: "classifier",
        module: "classifiers",
        instance: "*",
        maybeImmutableId: Option.none(),
        permissions: ["read", "run"],
      }),
    ],
  });
  const orgDef = createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: ORGANIZATION,
    connectors: [github, primaryClassifier, backupClassifier],
    resources: [apiRepo],
    teams: [adminTeam],
    twoFactor: twoFactorRules,
  });

  const installed = [github, primaryClassifier, backupClassifier];
  const baseConnectorInput = {
    ...CONNECTOR_DEFAULTS,
    ...organizationAuthz(orgDef.authzPolicy),
    ...twoFactorAuth(orgDef.twoFactorPolicy),
    organization: ORGANIZATION,
    installed,
    declaredResources: orgDef.resources,
    components: componentsGeneric(),
  };
  const connectorsApi = connectorFunctions(baseConnectorInput);
  const customConnectorsApi = connectorFunctions({ ...baseConnectorInput, module: "customConnectors" });
  const twoFactorApi = twoFactorFunctions({
    ...TWO_FACTOR_FUNCTIONS_DEFAULTS,
    organization: ORGANIZATION,
    policy: orgDef.twoFactorPolicy,
    teams: teamAuth(orgDef.policy),
    maybeVerifyProof: Option.some(() => true),
  });

  const schema = defineSchema({
    ...sessionSyncTables,
    ...teamTables,
    ...twoFactorTables,
    ...connectorCliTables,
    ...resourceTables,
  });

  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () => teamFunctions({ organization: orgDef }),
    "./convex/twoFactor.ts": async () => twoFactorApi,
    "./convex/connectors.ts": async () => connectorsApi,
    "./convex/customConnectors.ts": async () => customConnectorsApi,
  });

  app.registerComponent("github", defineSchema({}), {
    "./github/_generated/api.ts": async () => ({}),
    "./github/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read", "write-source"] }] }),
      schema: queryGeneric({ args: {}, handler: () => gitSchema }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, { organization }) =>
          organization === ORGANIZATION
            ? [{ connection: "gh-1", account: { id: "id-gh-1", name: "acme-bot" }, ...encodeNullExpiry({ expiresAt: Option.none() }) }]
            : [],
      }),
    }),
    "./github/repositories.ts": async () => ({
      commitSource: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        calls.push({ mount: "github", fn: "repositories.commitSource", args });
        return { status: "committed", id: args["id"], title: args["title"] };
      }),
    }),
  });

  app.registerComponent("classifierPrimary", defineSchema({}), {
    "./classifierPrimary/_generated/api.ts": async () => ({}),
    "./classifierPrimary/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "classifier", type: "classifier", permissions: ["read", "run"] }] }),
      schema: queryGeneric({ args: {}, handler: () => classifierSchema }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, { organization }) =>
          organization === ORGANIZATION
            ? [{ connection: "c-1", account: { id: "id-c-1", name: "Primary Classifier" }, ...encodeNullExpiry({ expiresAt: Option.none() }) }]
            : [],
      }),
    }),
    "./classifierPrimary/classifiers.ts": async () => ({
      classify: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        calls.push({ mount: "classifierPrimary", fn: "classifiers.classify", args });
        if (args["id"] === "refuse-me") return { status: "refused", reason: "classifier model unavailable" };
        return { status: "classified", label: "skill-sync", confidence: 0.99, id: args["id"] };
      }),
    }),
  });

  app.registerComponent("classifierBackup", defineSchema({}), {
    "./classifierBackup/_generated/api.ts": async () => ({}),
    "./classifierBackup/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "classifier", type: "classifier", permissions: ["read", "run"] }] }),
      schema: queryGeneric({ args: {}, handler: () => classifierSchema }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, { organization }) =>
          organization === ORGANIZATION
            ? [{ connection: "c-2", account: { id: "id-c-2", name: "Backup Classifier" }, ...encodeNullExpiry({ expiresAt: Option.none() }) }]
            : [],
      }),
    }),
    "./classifierBackup/classifiers.ts": async () => ({
      classify: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
        calls.push({ mount: "classifierBackup", fn: "classifiers.classify", args });
        return { status: "classified", label: "backup-route", confidence: 0.85, id: args["id"] };
      }),
    }),
  });

  await app.run(async ({ db }) => {
    await db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION,
      connector: "github",
      mount: "github",
      alias: "default",
      connectionId: "github:gh-1",
      createdAt: 0,
    });
    await db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION,
      connector: "acme-classifier",
      mount: "classifierPrimary",
      alias: "default",
      connectionId: "classifierPrimary:c-1",
      createdAt: 0,
    });
    await db.insert("connectorConnectionAliases", {
      organization: ORGANIZATION,
      connector: "backup-classifier",
      mount: "classifierBackup",
      alias: "canary",
      connectionId: "classifierBackup:c-2",
      createdAt: 0,
    });
    await db.insert("connectorRepositoryBindings", {
      organization: ORGANIZATION,
      scopeKind: "workflow",
      scopeId: "skill-sync",
      provider: "classifier",
      connectionId: "classifierBackup:c-2",
      updatedAt: 0,
    });
  });

  const ownerToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-owner",
    isAdmin: true,
    maybeDeviceId: Option.some("dev-laptop"),
    maybeDeviceName: Option.some("Owner's MacBook"),
  });

  return { app, calls, ownerToken };
};

describe("typed connectors:on client contract and codecs", () => {
  test("exports identical validators, schemas, references, and helpers from root, app/connectors/on-client, app/connectors/on, and app/index", () => {
    expect(DEFAULT_CONNECTORS_MODULE).toBe("connectors");
    expect(CONNECTORS_ON_ACTION).toBe("connectors:on");
    expect(getFunctionName(connectorsOn)).toBe(CONNECTORS_ON_ACTION);
    expect(getFunctionName(connectorsOnReference())).toBe("connectors:on");
    expect(getFunctionName(connectorsOnReference("customConnectors"))).toBe("customConnectors:on");
    expect(CONNECTORS_ON_CLIENT_DEFAULTS).toEqual({ module: "connectors" });

    expect(rootIndex.connectorsOn).toBe(onClient.connectorsOn);
    expect(appIndex.connectorsOn).toBe(onClient.connectorsOn);
    expect(onActionArgsValidator).toBe(onServer.onActionArgsValidator);
    expect(onResultValidator).toBe(onServer.onResultValidator);
    expect(resolvedConnectionValidator).toBe(onServer.resolvedConnectionValidator);
    expect(rootIndex.onActionArgsValidator).toBe(onServer.onActionArgsValidator);
    expect(rootIndex.onResultValidator).toBe(onServer.onResultValidator);
    expect(rootIndex.resolvedConnectionValidator).toBe(onServer.resolvedConnectionValidator);
    expect(rootIndex.OnActionArgsSchema).toBe(onClient.OnActionArgsSchema);
    expect(rootIndex.OnResultSchema).toBe(onClient.OnResultSchema);
    expect(rootIndex.hashTwoFactorActionArgs).toBe(onClient.hashTwoFactorActionArgs);
    expect(appIndex.hashTwoFactorActionArgs).toBe(onClient.hashTwoFactorActionArgs);
    expect(rootIndex.createConnectorsOnClient).toBe(onClient.createConnectorsOnClient);
    expect(rootIndex.invokeConnectorAction).toBe(onClient.invokeConnectorAction);

    expect(Object.keys(onActionArgsValidator.fields).sort()).toEqual(Object.keys(OnActionArgsSchema.fields).sort());
    expect(Object.keys(onActionArgsFields).sort()).toEqual(Object.keys(onActionArgsValidator.fields).sort());
  });

  test("OnActionArgsSchema and encodeOnActionArgs omit absent optional keys and round-trip present keys", () => {
    const minimalWire = encodeOnActionArgs({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      sessionToken: "jive_org_token",
    });
    expect(minimalWire).toEqual({
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      sessionToken: "jive_org_token",
    });
    expect(Object.keys(minimalWire).sort()).toEqual(["action", "provider", "resource", "sessionToken"]);
    expect(Schema.decodeUnknownSync(OnActionArgsSchema)(minimalWire)).toEqual({
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      connector: Option.none(),
      workflow: Option.none(),
      args: Option.none(),
      twoFactorApprovalId: Option.none(),
      sessionToken: "jive_org_token",
    });

    const fullWire = encodeOnActionArgs({
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeConnector: Option.some("acme-classifier.default"),
      maybeWorkflow: Option.some("skill-sync"),
      maybeArgs: Option.some({ id: "skill-routing", text: "classify this" }),
      maybeTwoFactorApprovalId: Option.some("tfa_123"),
      sessionToken: "jive_org_token",
    });
    expect(fullWire).toEqual({
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      connector: "acme-classifier.default",
      workflow: "skill-sync",
      args: { id: "skill-routing", text: "classify this" },
      twoFactorApprovalId: "tfa_123",
      sessionToken: "jive_org_token",
    });
    expect(Schema.decodeUnknownSync(OnActionArgsSchema)(fullWire)).toEqual({
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      connector: Option.some("acme-classifier.default"),
      workflow: Option.some("skill-sync"),
      args: Option.some({ id: "skill-routing", text: "classify this" }),
      twoFactorApprovalId: Option.some("tfa_123"),
      sessionToken: "jive_org_token",
    });
  });

  test("OnResultSchema decodes answered, refused, and two_factor_required variants and rejects malformed payloads", () => {
    const connection = {
      ref: "acme-classifier.default",
      connector: "acme-classifier",
      id: "default",
      mount: "classifierPrimary",
      connectionId: "classifierPrimary:c-1",
      source: "default" as const,
    };

    expect(Schema.decodeUnknownSync(OnResultSchema)({ status: "answered", connection, result: { label: "ok" } })).toEqual({
      status: "answered",
      connection,
      result: { label: "ok" },
    });
    expect(Schema.decodeUnknownSync(OnResultSchema)({ status: "refused", reason: "nope" })).toEqual({
      status: "refused",
      reason: "nope",
      connection: Option.none(),
    });
    expect(Schema.decodeUnknownSync(OnResultSchema)({ status: "refused", reason: "denied", connection })).toEqual({
      status: "refused",
      reason: "denied",
      connection: Option.some(connection),
    });
    expect(
      Schema.decodeUnknownSync(OnResultSchema)({
        status: "two_factor_required",
        challengeId: "tfa_1",
        challengeNonce: "nonce-1",
        argsHash: "hash-1",
        reason: "2FA required",
        actor: "human",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        changeSummary: "Commit source",
        actionLabel: "Commit source",
        resourceTypeLabel: "Repository",
        targetLabel: "acme/api",
        expiresAt: 1_900_000_000_000,
        connection,
      }),
    ).toEqual({
      status: "two_factor_required",
      challengeId: "tfa_1",
      challengeNonce: "nonce-1",
      webAuthnChallenge: Option.none(),
      argsHash: "hash-1",
      submittedArgsHash: Option.none(),
      reason: "2FA required",
      actor: "human",
      provider: "git-host",
      resourceType: "repository",
      connectorMount: "github",
      connectionId: Option.none(),
      instance: "acme/api",
      permission: "write-source",
      functionName: "commitSource",
      changeSummary: "Commit source",
      actionLabel: "Commit source",
      resourceTypeLabel: "Repository",
      targetLabel: "acme/api",
      deviceId: Option.none(),
      deviceName: Option.none(),
      expiresAt: 1_900_000_000_000,
      description: Option.none(),
      connection,
    });
    expect(
      Schema.decodeUnknownSync(OnResultSchema)({
        status: "two_factor_required",
        challengeId: "tfa_2",
        challengeNonce: "nonce-2",
        argsHash: "hash-2",
        submittedArgsHash: "submitted-hash-2",
        reason: "2FA required",
        actor: "human",
        provider: "git-host",
        resourceType: "repository",
        connectorMount: "github",
        connectionId: "github:gh-1",
        instance: "acme/api",
        permission: "write-source",
        functionName: "commitSource",
        changeSummary: "Commit source",
        actionLabel: "Commit source",
        resourceTypeLabel: "Repository",
        targetLabel: "acme/api",
        expiresAt: 1_900_000_000_000,
        connection,
      }),
    ).toMatchObject({
      status: "two_factor_required",
      challengeId: "tfa_2",
      submittedArgsHash: Option.some("submitted-hash-2"),
      connectionId: Option.some("github:gh-1"),
    });

    expect(() => Schema.decodeUnknownSync(OnResultSchema)({ status: "unknown" })).toThrow();
    expect(() => Schema.decodeUnknownSync(OnResultSchema)({ status: "answered", connection })).toThrow();
  });

  test("accepts ConvexHttpClient and minimal proxy runners and rejects malformed server answers", async () => {
    const acceptConvexHttpClient = (httpClient: ConvexHttpClient): ConnectorsOnClient => createConnectorsOnClient(httpClient);
    expect(typeof acceptConvexHttpClient).toBe("function");

    const received: Array<{ readonly name: string; readonly args: OnActionArgs }> = [];
    const proxy: ConnectorsOnRunner = {
      action: async (reference: ConnectorsOnReference, args: OnActionArgs) => {
        received.push({ name: getFunctionName(reference), args });
        return {
          status: "answered",
          connection: {
            ref: "acme-classifier.default",
            connector: "acme-classifier",
            id: "default",
            mount: "classifierPrimary",
            connectionId: "classifierPrimary:c-1",
            source: "default",
          },
          result: { label: "skill-sync" },
        };
      },
    };

    const result = await invokeConnectorAction(proxy, {
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeArgs: Option.some({ id: "skill-routing", text: "hello" }),
      sessionToken: "jive_org_proxy",
    });
    expect(result.status).toBe("answered");
    expect(received).toEqual([
      {
        name: "connectors:on",
        args: {
          provider: "classifier",
          resource: "classifier",
          action: "classify",
          args: { id: "skill-routing", text: "hello" },
          sessionToken: "jive_org_proxy",
        },
      },
    ]);

    const brokenProxy: ConnectorsOnRunner = {
      action: async () => ({ status: "broken" }),
    };
    await expect(
      createConnectorsOnClient(brokenProxy).on({
        ...CONNECTOR_ACTION_CALL_DEFAULTS,
        provider: "classifier",
        resource: "classifier",
        action: "classify",
        sessionToken: "jive_org_proxy",
      }),
    ).rejects.toThrow();
  });
});

describe("typed connectors:on client against a convex-test organization", () => {
  test("dispatches answered calls across default, explicit connector, workflow binding, direct reference, and custom module", async () => {
    const { app, calls, ownerToken } = await makeTestOrganization();
    const client = createConnectorsOnClient(app);

    const defaultOutcome = await client.on({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeArgs: Option.some({ id: "skill-routing", text: "route skill" }),
      sessionToken: ownerToken,
    });
    expect(defaultOutcome).toEqual({
      status: "answered",
      connection: {
        ref: "acme-classifier.default",
        connector: "acme-classifier",
        id: "default",
        mount: "classifierPrimary",
        connectionId: "classifierPrimary:c-1",
        source: "default",
      },
      result: { status: "classified", label: "skill-sync", confidence: 0.99, id: "skill-routing" },
    });

    const explicitOutcome = await invokeConnectorAction(app, {
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeConnector: Option.some("backup-classifier.canary"),
      maybeArgs: Option.some({ id: "skill-routing" }),
      sessionToken: ownerToken,
    });
    expect(explicitOutcome).toEqual({
      status: "answered",
      connection: {
        ref: "backup-classifier.canary",
        connector: "backup-classifier",
        id: "canary",
        mount: "classifierBackup",
        connectionId: "classifierBackup:c-2",
        source: "explicit",
      },
      result: { status: "classified", label: "backup-route", confidence: 0.85, id: "skill-routing" },
    });

    const workflowOutcome = await client.on({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeWorkflow: Option.some("skill-sync"),
      maybeArgs: Option.some({ id: "skill-routing" }),
      sessionToken: ownerToken,
    });
    expect(workflowOutcome).toEqual({
      status: "answered",
      connection: {
        ref: "backup-classifier.canary",
        connector: "backup-classifier",
        id: "canary",
        mount: "classifierBackup",
        connectionId: "classifierBackup:c-2",
        source: "binding",
      },
      result: { status: "classified", label: "backup-route", confidence: 0.85, id: "skill-routing" },
    });

    const rawDirect = await app.action(
      connectorsOn,
      encodeOnActionArgs({
        ...CONNECTOR_ACTION_CALL_DEFAULTS,
        provider: "classifier",
        resource: "classifier",
        action: "classify",
        maybeArgs: Option.some({ id: "direct-ref" }),
        sessionToken: ownerToken,
      }),
    );
    expect(Schema.decodeUnknownSync(OnResultSchema)(rawDirect)).toMatchObject({
      status: "answered",
      result: { status: "classified", id: "direct-ref" },
    });

    const customClient = createConnectorsOnClient(app, { module: "customConnectors" });
    expect(getFunctionName(customClient.reference)).toBe("customConnectors:on");
    const customOutcome = await customClient.on({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeArgs: Option.some({ id: "custom-mod" }),
      sessionToken: ownerToken,
    });
    expect(customOutcome).toMatchObject({
      status: "answered",
      result: { status: "classified", id: "custom-mod" },
    });

    expect(calls).toHaveLength(5);
    for (const recorded of calls) {
      expect(recorded.args["organization"]).toBe(ORGANIZATION);
      expect("caller" in recorded.args).toBe(false);
    }
  });

  test("decodes refused outcomes both before connection resolution and when the connector refuses", async () => {
    const { app, calls, ownerToken } = await makeTestOrganization();
    const client = createConnectorsOnClient(app);

    const unauthenticated = await client.on({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      sessionToken: "jive_org_invalid",
    });
    expect(unauthenticated.status).toBe("refused");
    if (unauthenticated.status === "refused") {
      expect(Option.isNone(unauthenticated.connection)).toBe(true);
    }

    const unknownAction = await client.on({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "unknownAction",
      sessionToken: ownerToken,
    });
    expect(unknownAction).toEqual({
      status: "refused",
      reason: "classifier.classifier has no action unknownAction on acme-classifier.",
      connection: Option.some({
        ref: "acme-classifier.default",
        connector: "acme-classifier",
        id: "default",
        mount: "classifierPrimary",
        connectionId: "classifierPrimary:c-1",
        source: "default",
      }),
    });

    const connectorRefused = await client.on({
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "classifier",
      resource: "classifier",
      action: "classify",
      maybeArgs: Option.some({ id: "refuse-me" }),
      sessionToken: ownerToken,
    });
    expect(connectorRefused).toEqual({
      status: "refused",
      reason: "classifier model unavailable",
      connection: Option.some({
        ref: "acme-classifier.default",
        connector: "acme-classifier",
        id: "default",
        mount: "classifierPrimary",
        connectionId: "classifierPrimary:c-1",
        source: "default",
      }),
    });
    expect(calls).toHaveLength(1);
  });

  test("decodes two_factor_required outcomes and completes the action on retry with maybeTwoFactorApprovalId", async () => {
    const { app, calls, ownerToken } = await makeTestOrganization();
    const client = createConnectorsOnClient(app);

    const commitCall = {
      ...CONNECTOR_ACTION_CALL_DEFAULTS,
      provider: "git-host",
      resource: "repository",
      action: "commitSource",
      maybeArgs: Option.some({ id: "acme/api", title: "Publish release" }),
      sessionToken: ownerToken,
    };

    const gated = await client.on(commitCall);
    expect(gated.status).toBe("two_factor_required");
    if (gated.status !== "two_factor_required") throw new Error("Expected two_factor_required outcome");
    expect(gated.actor).toBe("human");
    expect(gated.provider).toBe("git-host");
    expect(gated.resourceType).toBe("repository");
    expect(gated.connectorMount).toBe("github");
    expect(gated.connectionId).toEqual(Option.some("github:gh-1"));
    expect(gated.submittedArgsHash).toEqual(Option.some(await hashTwoFactorActionArgs({ id: "acme/api", title: "Publish release" })));
    expect(gated.instance).toBe("acme/api");
    expect(gated.permission).toBe("write-source");
    expect(gated.functionName).toBe("commitSource");
    expect(Option.isSome(gated.webAuthnChallenge)).toBe(true);
    expect(gated.deviceId).toEqual(Option.some("dev-laptop"));
    expect(gated.deviceName).toEqual(Option.some("Owner's MacBook"));
    expect(gated.description).toEqual(Option.some("Confirm source commits"));
    expect(gated.connection).toEqual({
      ref: "github.default",
      connector: "github",
      id: "default",
      mount: "github",
      connectionId: "github:gh-1",
      source: "default",
    });
    expect(calls).toEqual([]);

    await app.action(makeFunctionReference<"action">("twoFactor:approve"), {
      challengeId: gated.challengeId,
      verification: { method: "passkey", proof: "verified-test-proof" },
      sessionToken: ownerToken,
    });

    const approved = await client.on({
      ...commitCall,
      maybeTwoFactorApprovalId: Option.some(gated.challengeId),
    });
    expect(approved).toEqual({
      status: "answered",
      connection: {
        ref: "github.default",
        connector: "github",
        id: "default",
        mount: "github",
        connectionId: "github:gh-1",
        source: "default",
      },
      result: { status: "committed", id: "acme/api", title: "Publish release" },
    });
    expect(calls).toHaveLength(1);
  });
});
