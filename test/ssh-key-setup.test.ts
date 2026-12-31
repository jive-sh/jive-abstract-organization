import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Effect, Option, Schema, Struct } from "effect";
import {
  connectionTables,
  defineConnector,
  defineProvider,
  defineResourceType,
  organizationSshKeyStep,
  segmentedId,
  type ConnectorIdentity,
  type ConnectorSystem,
  type OrganizationSshKeyAutomation,
} from "jive-abstract-connector";
import { v } from "convex/values";
import { sessionSyncFunctions, createTeamPolicy, teamFunctions } from "../app/index";
import { seedSyncedSession, SEED_SYNCED_SESSION_DEFAULTS } from "./synced-session-fixture";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import { findComponentFunction } from "../app/connectors/component-function";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { PLAIN } from "./github-pipeline";
import schema from "./keys/convex/schema";

/**
 * The organization supplies its own SSH public key for both manual verification and automated setup.
 */

const ORGANIZATION = "acme";
const SSH_STEP = "sshKey";
const HOST = "github.com";
const SSH_URL = "https://github.com/settings/ssh/new";
const WAITING = {
  status: "waiting",
  requestId: "setup-request",
  step: {
    kind: "device-code",
    verificationUrl: "https://example.com/device",
    verificationUrlComplete: "https://example.com/device?code=ABCD",
    userCode: "ABCD",
    expiresAt: 2_000_000_000_000,
    pollAfterMs: 5000,
  },
} as const;

const boxId = segmentedId({ parts: [{ name: "name", allowed: /^[a-z0-9-]+$/ }], ignoresCase: true, reach: "name" });
const boxProvider = defineProvider({
  kind: "git-host",
  resourceTypes: {
    box: defineResourceType({
      module: "boxes",
      label: "Boxes",
      description: "Boxes",
      spec: v.object({ name: v.string() }),
      resource: v.object({ id: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: boxId,
      createdIn: { id: boxId, readId: ({ name }) => boxId.parseId(name), write: (spec, { parts }) => ({ ...spec, ...parts }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});
const BOX = { provider: "git-host", resourceType: "box" } as const;

const identity: ConnectorIdentity = {
  system: "github",
  name: "GitHub",
  signIn: { _tag: "NotOffered" },
  reach: "account",
  passkeySites: [],
};
const GITHUB: InstalledConnector = { ...PLAIN, mount: "github", identity };

const action = (name: string) => makeFunctionReference<"action", Record<string, unknown>, unknown>(name);
const query = (name: string) => makeFunctionReference<"query", Record<string, unknown>, unknown>(name);
const componentAction = (mount: string, module: string, name: string) =>
  Option.getOrThrow(findComponentFunction<"action">(componentsGeneric(), { mount, module, name }));

const Groups = Schema.Struct({
  categories: Schema.Array(Schema.Struct({ connectors: Schema.Array(Schema.Struct({ mount: Schema.String, connections: Schema.Array(Schema.Unknown) })) })),
});

const start = async (input: {
  readonly initializeKeys: boolean;
  readonly proves: (sshPublicKey: string) => boolean;
  readonly automation: "none" | "available" | "missing-exports";
}) => {
  const receivedKeys: Array<string> = [];
  const receivedRequests: Array<string> = [];
  const automate: OrganizationSshKeyAutomation<string> = {
    start: ({ sshPublicKey }) =>
      Effect.sync(() => {
        receivedKeys.push(sshPublicKey);
        return WAITING;
      }),
    poll: ({ sshPublicKey, requestId }) =>
      Effect.sync(() => {
        receivedKeys.push(sshPublicKey);
        receivedRequests.push(requestId);
        return { status: "completed" } as const;
      }),
  };
  const system: ConnectorSystem<readonly [typeof boxProvider], string> = {
    system: identity.system,
    refusals: {},
    legacyResources: [BOX],
    tokenOf: (blob) => blob,
    secretsOf: (token) => [token],
    credentialFor: () => ({ request: { scopes: [], parameters: {} }, warning: "" }),
    exchange: ({ blob, requested }) =>
      Effect.succeed({
        credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
        account: { id: "gh-user-1", name: "octocat" },
        covers: requested,
      }),
    end: () => Effect.void,
    refresh: () => Effect.fail({ _tag: "SystemFailure", message: "no refresh", maybeCode: Option.none() }),
    issue: () => Effect.succeed({ status: "unavailable", reason: "none" }),
    setupSteps: [
      organizationSshKeyStep({
        step: SSH_STEP,
        host: HOST,
        keyTitle: ({ organization }) => `Jive - ${organization}`,
        instructions: ({ organization }) => `Add ${organization}'s SSH key twice`,
        pagePathSegmentsOf: () => Option.some(["settings", "ssh", "new"]),
        ...(input.automation === "none" ? {} : { automate }),
        prove: ({ sshPublicKey }) =>
          Effect.suspend(() => {
            receivedKeys.push(sshPublicKey);
            return input.proves(sshPublicKey)
              ? Effect.void
              : Effect.fail({ _tag: "SystemFailure", message: "Missing Signing Key on GitHub", maybeCode: Option.none() });
          }),
      }),
    ],
    resources: {
      box: {
        create: ({ spec }) => Effect.succeed({ status: "ready", resource: { id: spec.name } }),
        get: ({ id }) => Effect.succeed({ status: "found", resource: { id } }),
        list: () => Effect.succeed([]),
        update: ({ id }) => Effect.succeed({ status: "ready", resource: { id } }),
        remove: () => Effect.succeed({ status: "removed" }),
      },
    },
  };
  const connector = defineConnector({ providers: [boxProvider], system, requireAccountActivation: () => false });
  const app = convexTest(schema, {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () =>
      teamFunctions({
        organization: ORGANIZATION,
        policy: createTeamPolicy(ORGANIZATION, []),
        connectors: [],
        components: {},
      }),
    "./convex/schema.ts": () => import("./keys/convex/schema"),
    "./convex/keys.ts": () => import("./keys/convex/keys"),
    "./convex/connectors.ts": () =>
      Promise.resolve(connectorFunctions({ ...CONNECTOR_DEFAULTS, organization: ORGANIZATION, installed: [GITHUB], components: componentsGeneric() })),
  });
  app.registerComponent("github", defineSchema({ ...connectionTables }), {
    "./github/_generated/api.ts": () => Promise.resolve({}),
    "./github/connection.ts": async () =>
      input.automation === "missing-exports" ? Struct.omit(connector.connection, ["startSetupStep", "pollSetupStep"]) : connector.connection,
    "./github/boxes.ts": async () => connector.resourceType("box"),
  });

  let maybeExpectedSshPublicKey = Option.none<string>();
  if (input.initializeKeys) {
    const initialized = Schema.decodeUnknownSync(Schema.Struct({ sshPublicKey: Schema.String }))(await app.action(action("keys:initialize"), {}));
    maybeExpectedSshPublicKey = Option.some(initialized.sshPublicKey);
  }

  const connect = async (): Promise<string> => {
    const answer = await app.action(componentAction("github", "connection", "connect"), {
      organization: ORGANIZATION,
      reach: ["*"],
      requested: [BOX],
      blob: "github-account",
    });
    expect(answer).toMatchObject({ status: "connected" });
    const { connection } = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer);
    return `github:${connection}`;
  };

  const owner = await seedSyncedSession(app.run, {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "owner",
    isAdmin: true,
  });
  const member = await seedSyncedSession(app.run, {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "member",
  });
  const accounts = async (): Promise<ReadonlyArray<unknown>> => {
    const { categories } = Schema.decodeUnknownSync(Groups)(await app.query(query("connectors:groups"), { sessionToken: member }));
    return categories.flatMap(({ connectors }) => connectors).flatMap(({ connections }) => connections);
  };

  const setupArgs = (role: "member" | "owner", connectionId: string) => ({ sessionToken: role === "owner" ? owner : member, connectionId, step: SSH_STEP });
  const completeAs = (role: "member" | "owner", connectionId: string) => app.action(action("connectors:completeSetupStep"), setupArgs(role, connectionId));
  const startAs = (role: "member" | "owner", connectionId: string) => app.action(action("connectors:startSetupStep"), setupArgs(role, connectionId));
  const pollAs = (role: "member" | "owner", connectionId: string) =>
    app.action(action("connectors:pollSetupStep"), { ...setupArgs(role, connectionId), requestId: WAITING.requestId });

  return { app, connect, accounts, completeAs, startAs, pollAs, receivedKeys, receivedRequests, maybeExpectedSshPublicKey };
};

beforeEach(() => {
  process.env["CONNECTION_KEY"] = `1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001";
});
afterEach(() => {
  delete process.env["CONNECTION_KEY"];
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
});

describe("OrganizationSshKey setup step wiring", () => {
  test("groups advertises automation and both actions supply the organization's public key", async () => {
    const { connect, accounts, startAs, pollAs, receivedKeys, receivedRequests, maybeExpectedSshPublicKey } = await start({
      initializeKeys: true,
      proves: () => false,
      automation: "available",
    });
    const connectionId = await connect();
    const sshPublicKey = Option.getOrThrow(maybeExpectedSshPublicKey);
    const step = { _tag: "OrganizationSshKey", step: SSH_STEP, canAutomate: true, sshPublicKey };
    expect(await accounts()).toMatchObject([{ connectionId, setup: [step] }]);
    expect(await startAs("owner", connectionId)).toEqual(WAITING);
    expect(receivedKeys).toEqual([sshPublicKey]);
    expect(await accounts()).toMatchObject([{ status: { _tag: "SetupIncomplete", missing: [SSH_STEP] } }]);
    expect(await pollAs("owner", connectionId)).toEqual({ status: "completed" });
    expect(receivedKeys).toEqual([sshPublicKey, sshPublicKey]);
    expect(receivedRequests).toEqual([WAITING.requestId]);
    expect(await accounts()).toMatchObject([{ connectionId, status: { _tag: "Connected" }, setup: [{ ...step, completedAt: expect.any(Number) }] }]);
  });

  test("checks management permission and the organization's connection again on poll", async () => {
    const { connect, startAs, pollAs, receivedKeys, receivedRequests } = await start({
      initializeKeys: true,
      proves: () => false,
      automation: "available",
    });
    const connectionId = await connect();
    const denied = { status: "refused", reason: "Only an owner of this organization may complete an account's setup." };
    expect(await startAs("member", connectionId)).toEqual(denied);
    for (const id of ["unknown", "unknown:1", "github:unknown"]) {
      const missing = { status: "refused", reason: "That account is not connected." };
      expect(await startAs("owner", id)).toEqual(missing);
      expect(await pollAs("owner", id)).toEqual(missing);
    }
    expect(receivedKeys).toEqual([]);
    expect(await startAs("owner", connectionId)).toEqual(WAITING);
    expect(await pollAs("member", connectionId)).toEqual(denied);
    expect(receivedRequests).toEqual([]);
  });

  test.each([
    { name: "a manual step", automation: "none" as const },
    { name: "a component without automation actions", automation: "missing-exports" as const },
  ])("refuses start and poll for $name", async ({ automation }) => {
    const { connect, startAs, pollAs, receivedKeys } = await start({ initializeKeys: true, proves: () => false, automation });
    const connectionId = await connect();
    const unsupported = { status: "refused", reason: "This connector doesn't support automated setup for this step." };
    expect(await startAs("owner", connectionId)).toEqual(unsupported);
    expect(await pollAs("owner", connectionId)).toEqual(unsupported);
    expect(receivedKeys).toEqual([]);
  });

  test("groups populates sshPublicKey and omits legacy passkeySetup, and owner completes once connector proves it", async () => {
    let allow = false;
    const { connect, accounts, completeAs, receivedKeys, maybeExpectedSshPublicKey } = await start({
      initializeKeys: true,
      proves: () => allow,
      automation: "none",
    });
    const sshPublicKey = Option.getOrThrow(maybeExpectedSshPublicKey);
    const connectionId = await connect();

    const before = await accounts();
    expect(before).toMatchObject([
      {
        connectionId,
        status: { _tag: "SetupIncomplete", missing: [SSH_STEP] },
        setup: [
          {
            _tag: "OrganizationSshKey",
            step: SSH_STEP,
            keyTitle: `Jive - ${ORGANIZATION}`,
            instructions: `Add ${ORGANIZATION}'s SSH key twice`,
            url: SSH_URL,
            sshPublicKey,
          },
        ],
      },
    ]);
    for (const row of before) expect(row).not.toHaveProperty("passkeySetup");
    expect(JSON.stringify(before)).not.toContain("canAutomate");

    // Non-owner is refused before connector runs.
    expect(await completeAs("member", connectionId)).toEqual({
      status: "refused",
      reason: "Only an owner of this organization may complete an account's setup.",
    });
    expect(receivedKeys).toEqual([]);

    // Owner gets connector's refusal when GitHub is missing a key.
    expect(await completeAs("owner", connectionId)).toEqual({
      status: "refused",
      reason: "Missing Signing Key on GitHub",
    });
    expect(receivedKeys).toEqual([sshPublicKey]);

    // Once GitHub has both keys, owner completes the step.
    allow = true;
    expect(await completeAs("owner", connectionId)).toEqual({
      status: "completed",
    });
    expect(await accounts()).toMatchObject([
      {
        connectionId,
        status: { _tag: "Connected" },
        setup: [{ _tag: "OrganizationSshKey", step: SSH_STEP, sshPublicKey, completedAt: expect.any(Number) }],
      },
    ]);
  });

  test("refuses setup and omits sshPublicKey in groups before organization keys are initialized", async () => {
    const { connect, accounts, completeAs, startAs, pollAs, receivedKeys } = await start({
      initializeKeys: false,
      proves: () => true,
      automation: "available",
    });
    const connectionId = await connect();
    const listed = await accounts();
    expect(listed).toMatchObject([{ status: { _tag: "SetupIncomplete", missing: [SSH_STEP] }, setup: [{ _tag: "OrganizationSshKey", step: SSH_STEP }] }]);
    expect(JSON.stringify(listed)).not.toContain("sshPublicKey");
    const noKey = { status: "refused", reason: "This organization has no SSH key yet." };
    expect(await completeAs("owner", connectionId)).toEqual(noKey);
    expect(await startAs("owner", connectionId)).toEqual(noKey);
    expect(await pollAs("owner", connectionId)).toEqual(noKey);
    expect(receivedKeys).toEqual([]);
  });
});
