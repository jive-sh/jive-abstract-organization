import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Effect, Option, Schema } from "effect";
import {
  connectionTables,
  defineConnector,
  defineProvider,
  defineResourceType,
  organizationSshKeyStep,
  segmentedId,
  type ConnectorIdentity,
  type ConnectorSystem,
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
 * Organization SSH key setup steps (`OrganizationSshKey`): `connectors:groups` enriches each step with the
 * organization's initialized SSH public key and `connectors:completeSetupStep` passes it to the connector for proof.
 */

const ORGANIZATION = "acme";
const SSH_STEP = "sshKey";
const HOST = "github.com";
const SSH_URL = "https://github.com/settings/ssh/new";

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

const start = async (input: { readonly initializeKeys: boolean; readonly proves: (sshPublicKey: string) => boolean }) => {
  const receivedKeys: Array<string> = [];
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
    "./github/connection.ts": async () => connector.connection,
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

  const completeAs = (role: "member" | "owner", connectionId: string) =>
    app.action(action("connectors:completeSetupStep"), {
      sessionToken: role === "owner" ? owner : member,
      connectionId,
      step: SSH_STEP,
    });

  return { app, connect, accounts, completeAs, receivedKeys, maybeExpectedSshPublicKey };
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
  test("groups populates sshPublicKey and omits legacy passkeySetup, and owner completes once connector proves it", async () => {
    let allow = false;
    const { connect, accounts, completeAs, receivedKeys, maybeExpectedSshPublicKey } = await start({
      initializeKeys: true,
      proves: () => allow,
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

  test("refuses completeSetupStep and omits sshPublicKey in groups before organization keys are initialized", async () => {
    const { connect, accounts, completeAs, receivedKeys } = await start({ initializeKeys: false, proves: () => true });
    const connectionId = await connect();
    const listed = await accounts();
    expect(listed).toMatchObject([{ status: { _tag: "SetupIncomplete", missing: [SSH_STEP] }, setup: [{ _tag: "OrganizationSshKey", step: SSH_STEP }] }]);
    expect(JSON.stringify(listed)).not.toContain("sshPublicKey");
    expect(await completeAs("owner", connectionId)).toEqual({
      status: "refused",
      reason: "This organization has no SSH key yet.",
    });
    expect(receivedKeys).toEqual([]);
  });
});
