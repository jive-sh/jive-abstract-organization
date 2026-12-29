import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Schema } from "effect";
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims";
import { findComponentFunction } from "../app/connectors/component-function";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../app/connectors/functions";
import type { InstalledConnector } from "../app/connectors/inventory";
import { sessionSyncFunctions } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions } from "../app/teams/index";
import { NULL } from "./callers";
import { GITHUB_ACTIONS_ISSUER, older, PLAIN, WITH_GITHUB } from "./github-pipeline";
import schema from "./keys/convex/schema";
import { assertionFor, BOX, passkeyConnector } from "./passkey-connectors";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

/**
 * What each installed connector may have the organization's passkey sign, and who may complete a setup step: this
 * server's rules, over connectors that try to go past them.
 */
const ORGANIZATION = "acme";
const SITE = "sign.example";
const OTHER_SITE = "other.example";
/** A site the organization has a passkey for that no installed connector declares. */
const UNDECLARED_SITE = "bank.example";

const identityOf = (system: string, passkeySites: ReadonlyArray<string>) => ({
  system,
  name: system,
  signIn: { _tag: "NotOffered" as const },
  reach: "account" as const,
  passkeySites,
});
const SIGNS: InstalledConnector = { ...PLAIN, mount: "signs", identity: identityOf("signs", [SITE]) };
const SIGNS_ELSEWHERE: InstalledConnector = { ...PLAIN, mount: "signsElsewhere", identity: identityOf("signs-elsewhere", [OTHER_SITE]) };
const NEVER_SIGNS: InstalledConnector = { ...PLAIN, mount: "neverSigns", identity: identityOf("never-signs", []) };
const INSTALLED = [SIGNS, SIGNS_ELSEWHERE, NEVER_SIGNS];

const job = {
  issuer: GITHUB_ACTIONS_ISSUER,
  subject: "repo:acme/app",
  repository_id: "42",
  repository_owner_id: "1001",
  repository: "acme/app",
  workflow_ref: "acme/app/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: Math.floor(Date.now() / 1000),
};
const action = (name: string) => makeFunctionReference<"action", Record<string, unknown>, unknown>(name);
const query = (name: string) => makeFunctionReference<"query", Record<string, unknown>, unknown>(name);
const componentAction = (mount: string, module: string, name: string) =>
  Option.getOrThrow(findComponentFunction<"action">(componentsGeneric(), { mount, module, name }));

const Signed = Schema.Struct({ credentialId: Schema.String, signature: Schema.instanceOf(ArrayBuffer) });
const Signer = Schema.Struct({ signer: Schema.String, key: Schema.String });
const Account = Schema.Struct({
  status: Schema.Unknown,
  setup: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ completedAt: Schema.OptionFromOptionalKey(Schema.Number) }))),
});
const Groups = Schema.Struct({
  categories: Schema.Array(Schema.Struct({ connectors: Schema.Array(Schema.Struct({ mount: Schema.String, connections: Schema.Array(Schema.Unknown) })) })),
});

/** An organization's server with these connectors, whose own system confirms a setup step while `proves` says so. */
const start = async (server: { readonly installed: ReadonlyArray<InstalledConnector>; readonly proves: () => boolean }) => {
  const app = convexTest(schema, {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/schema.ts": () => import("./keys/convex/schema"),
    "./convex/keys.ts": () => import("./keys/convex/keys"),
    "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization: ORGANIZATION })),
    "./convex/teams.ts": () =>
      Promise.resolve(
        teamFunctions({
          organization: ORGANIZATION,
          policy: createTeamPolicy(ORGANIZATION, []),
          connectors: [],
          components: {},
        }),
      ),
    "./convex/connectors.ts": () =>
      Promise.resolve(connectorFunctions({ ...CONNECTOR_DEFAULTS, organization: ORGANIZATION, installed: server.installed, components: componentsGeneric() })),
  });
  for (const { mount, identity } of INSTALLED) {
    const made = passkeyConnector({ identity, proves: server.proves });
    app.registerComponent(mount, made.schema, made.modules);
  }
  const ownerToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "account-owner",
    isAdmin: true,
  });
  const memberToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "account-member",
    isAdmin: false,
  });
  const otherOrgToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: "other",
    accountId: "account-other",
    isAdmin: true,
  });
  for (const rpId of [SITE, OTHER_SITE, UNDECLARED_SITE])
    await app.action(action("keys:createPasskey"), {
      rpId,
      sessionToken: ownerToken,
    });

  const configure = () => app.action(action("connectors:configurePasskeySigners"), {});
  /** Has a connector ask for a signature for one site, over the bytes of an assertion for `signedFor`. */
  const askFor = async (mount: string, { rpId, signedFor }: { readonly rpId: string; readonly signedFor: string }) =>
    Schema.decodeUnknownSync(Signed)(
      await app.action(componentAction(mount, "ask", "sign"), { organization: ORGANIZATION, rpId, signedBytes: await assertionFor(signedFor) }),
    );
  const ask = (mount: string, rpId: string) => askFor(mount, { rpId, signedFor: rpId });
  const signWith = async (input: { readonly signer: string; readonly key: string; readonly rpId: string }) =>
    app.action(componentAction("signs", "ask", "signWith"), { ...input, signedBytes: await assertionFor(input.rpId) });
  /** What this server gave a connector to ask with, read out of that connector's own table. */
  const storedSigner = (mount: string): Promise<unknown> =>
    app.query(Option.getOrThrow(findComponentFunction<"query">(componentsGeneric(), { mount, module: "connection", name: "passkeySignerOf" })), {
      organization: ORGANIZATION,
    });
  const signerOf = async (mount: string) => Schema.decodeUnknownSync(Signer)(await storedSigner(mount));
  const verifies = async (rpId: string, signature: ArrayBuffer): Promise<boolean> => {
    const { publicKeySpki } = Schema.decodeUnknownSync(Schema.Struct({ publicKeySpki: Schema.String }))(
      await app.query(query("keys:lookupPasskeyInternal"), { rpId }),
    );
    const key = await crypto.subtle.importKey("spki", new Uint8Array(Buffer.from(publicKeySpki, "base64")), { name: "ECDSA", namedCurve: "P-256" }, false, [
      "verify",
    ]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, await assertionFor(rpId));
  };
  const accountsOf = async (mount: string): Promise<ReadonlyArray<unknown>> => {
    const { categories } = Schema.decodeUnknownSync(Groups)(
      await app.query(query("connectors:groups"), {
        sessionToken: memberToken,
      }),
    );
    return categories
      .flatMap(({ connectors }) => connectors)
      .filter((one) => one.mount === mount)
      .flatMap(({ connections }) => connections);
  };
  const connect = async (mount: string, organization: string): Promise<string> => {
    const answer = await app.action(componentAction(mount, "connection", "connect"), {
      organization,
      reach: ["*"],
      requested: [BOX],
      blob: `${organization}-account`,
    });
    const { connection } = Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer);
    return `${mount}:${connection}`;
  };
  const completeAs = (
    who: "owner" | "member" | "otherOrg" | "job" | "none",
    asked: { readonly connectionId: string; readonly step: string },
  ): Promise<unknown> => {
    if (who === "owner")
      return app.action(action("connectors:completeSetupStep"), {
        ...asked,
        sessionToken: ownerToken,
      });
    if (who === "member")
      return app.action(action("connectors:completeSetupStep"), {
        ...asked,
        sessionToken: memberToken,
      });
    if (who === "otherOrg")
      return app.action(action("connectors:completeSetupStep"), {
        ...asked,
        sessionToken: otherOrgToken,
      });
    if (who === "job")
      return app.withIdentity(job).action(action("connectors:completeSetupStep"), {
        ...asked,
        sessionToken: "invalid",
      });
    return app.action(action("connectors:completeSetupStep"), {
      ...asked,
      sessionToken: "invalid",
    });
  };
  return {
    app,
    ownerToken,
    configure,
    ask,
    askFor,
    signWith,
    storedSigner,
    signerOf,
    verifies,
    accountsOf,
    connect,
    completeAs,
  };
};
const SERVER = { installed: INSTALLED, proves: () => true };
const refusal = (reason: string) => ({ status: "refused", reason });

beforeEach(() => {
  process.env["CONNECTION_KEY"] = `1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001";
});
afterEach(() => {
  delete process.env["CONNECTION_KEY"];
  delete process.env[GITHUB_OWNER_ID_VARIABLE];
});

describe("a signature from the organization's passkey", () => {
  test("is given to each connector for the site it declares", async () => {
    const { configure, verifies, ask } = await start(SERVER);
    expect(await configure()).toEqual({ configured: ["signs", "signsElsewhere"], skipped: [] });
    expect(await verifies(SITE, (await ask("signs", SITE)).signature)).toBe(true);
    expect(await verifies(OTHER_SITE, (await ask("signsElsewhere", OTHER_SITE)).signature)).toBe(true);
  });

  test.each([
    { name: "another connector's site", rpId: OTHER_SITE },
    { name: "a site no connector declares, which the organization has a passkey for", rpId: UNDECLARED_SITE },
  ])("is refused for $name", async ({ rpId }) => {
    const { configure, ask } = await start(SERVER);
    await configure();
    await expect(ask("signs", rpId)).rejects.toThrow();
  });

  // Every passkey of the organization shares one key, so bytes for another site would be a working sign-in there.
  test("is refused for another site's assertion sent under the declared site's name", async () => {
    const { configure, askFor } = await start(SERVER);
    await configure();
    for (const signedFor of [UNDECLARED_SITE, OTHER_SITE]) await expect(askFor("signs", { rpId: SITE, signedFor })).rejects.toThrow();
  });

  test("is refused to a connector that declares no site, which gets no signer", async () => {
    const { configure, storedSigner, ask } = await start(SERVER);
    await configure();
    expect(await storedSigner("neverSigns")).toBeNull();
    await expect(ask("neverSigns", SITE)).rejects.toThrow();
  });

  test("is given to no connector built before sites were declared as a list", async () => {
    const { configure } = await start({ ...SERVER, installed: [SIGNS, older("neverSigns", { ...identityOf("older", []), passkeySites: "none" })] });
    expect(await configure()).toEqual({ configured: ["signs"], skipped: [] });
  });

  test("reaches the other connectors when one takes no signer", async () => {
    const { configure, verifies, ask } = await start({
      ...SERVER,
      installed: [
        {
          ...PLAIN,
          mount: "takesNone",
          identity: identityOf("takes-none", [SITE]),
        },
        ...INSTALLED,
      ],
    });
    expect(await configure()).toEqual({
      configured: ["signs", "signsElsewhere"],
      skipped: ["takesNone"],
    });
    expect(await verifies(SITE, (await ask("signs", SITE)).signature)).toBe(true);
  });

  test("goes by the connector's own key: another's handle with one's own key reaches only one's own site", async () => {
    const { configure, signerOf, signWith } = await start(SERVER);
    await configure();
    const [mine, others] = [await signerOf("signs"), await signerOf("signsElsewhere")];
    expect(mine.key).not.toBe(others.key);
    await expect(signWith({ signer: others.signer, key: mine.key, rpId: OTHER_SITE })).rejects.toThrow();
    for (const key of ["", "a guess", others.key.slice(0, -1)]) {
      await expect(signWith({ signer: mine.signer, key, rpId: OTHER_SITE })).rejects.toThrow("No installed connector has that passkey signer");
    }
  });

  test("is by the passkey the connector names, where it names one, and refused for one the organization hasn't", async () => {
    const { app, configure, signerOf } = await start(SERVER);
    await configure();
    const { key } = await signerOf("signs");
    const signed = async (named: object) =>
      Schema.decodeUnknownSync(Signed)(await app.action(action("connectors:signPasskey"), { key, rpId: SITE, signedBytes: await assertionFor(SITE), ...named }))
        .credentialId;
    const credentialId = await signed({});
    expect(await signed({ credentialId })).toBe(credentialId);
    await expect(signed({ credentialId: "A".repeat(22) })).rejects.toThrow();
  });

  test("needs the key of the latest deploy", async () => {
    const { configure, signerOf, signWith } = await start(SERVER);
    await configure();
    const earlier = await signerOf("signs");
    await configure();
    const latest = await signerOf("signs");
    expect(latest.key).not.toBe(earlier.key);
    await expect(signWith({ ...earlier, rpId: SITE })).rejects.toThrow();
    expect(await signWith({ ...latest, rpId: SITE })).toMatchObject({ credentialId: expect.any(String) });
  });

  test("is refused by the site declared now, and by nothing once a deploy finds no site declared", async () => {
    const { configure, ask } = await start({ ...SERVER, installed: [{ ...SIGNS, identity: identityOf("signs", []) }, SIGNS_ELSEWHERE, NEVER_SIGNS] });
    expect(await configure()).toEqual({ configured: ["signsElsewhere"], skipped: [] });
    await expect(ask("signs", SITE)).rejects.toThrow();
  });

  test("this server keeps only each key's hash, and no function of it signs for a connector without one", async () => {
    const { app, configure, signerOf } = await start(SERVER);
    await configure();
    const rows = JSON.stringify(await app.run(({ db }) => db.query("connectorPasskeySigners").withIndex("by_creation_time").take(256)));
    for (const mount of ["signs", "signsElsewhere"]) expect(rows).not.toContain((await signerOf(mount)).key);
    const functions = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization: ORGANIZATION, installed: INSTALLED, components: componentsGeneric() });
    for (const one of [functions.signPasskey, functions.configurePasskeySigners, functions._storePasskeySigners, functions._passkeySignerMount]) {
      expect(one).toHaveProperty("isInternal", true);
    }
    expect(Object.keys(await import("./keys/convex/keys"))).not.toContain("signPasskeyInternal");
  });
});

describe("completing an account's setup step", () => {
  const INCOMPLETE = {
    status: { _tag: "SetupIncomplete", missing: ["passkey"] },
  };
  const NOT_CONNECTED = refusal("That account is not connected.");
  /** A server with its signers configured and one account whose step is still to do. */
  const connected = async (server: Parameters<typeof start>[0]) => {
    const started = await start(server);
    await started.configure();
    return { ...started, asked: { connectionId: await started.connect("signs", ORGANIZATION), step: "passkey" } };
  };

  test("an owner completes it once the connector's own system confirms it, and every member sees it", async () => {
    const { accountsOf, completeAs, asked } = await connected(SERVER);
    expect(await accountsOf("signs")).toMatchObject([
      {
        ...INCOMPLETE,
        setup: [{ step: "passkey", rpId: SITE, instructions: `Add ${ORGANIZATION}'s key`, url: `https://${SITE}/keys`, signerConfigured: true }],
        // What an app before 0.76.0 reads.
        passkeySetup: { rpId: SITE, tfaSetupUrl: `https://${SITE}/keys`, signerConfigured: true, verified: false, verifiedAt: NULL },
      },
    ]);
    expect(await completeAs("owner", asked)).toEqual({ status: "completed" });
    const accounts = await accountsOf("signs");
    const completed = Schema.decodeUnknownSync(Schema.Array(Account))(accounts).flatMap(({ setup }) =>
      Option.getOrElse(setup, () => []).map((step) => Option.getOrThrow(step.completedAt)),
    );
    expect(accounts).toMatchObject([{ status: { _tag: "Connected" }, passkeySetup: { verified: true, verifiedAt: Option.getOrThrow(Array.head(completed)) } }]);
  });

  test("the owner's word alone completes nothing", async () => {
    const { accountsOf, completeAs, asked } = await connected({
      ...SERVER,
      proves: () => false,
    });
    expect(await completeAs("owner", asked)).toMatchObject({
      status: "refused",
      reason: expect.stringContaining("doesn't know that key"),
    });
    expect(await accountsOf("signs")).toMatchObject([INCOMPLETE]);
  });

  test.each([
    { name: "a member", who: "member" as const },
    { name: "an owner of another organization", who: "otherOrg" as const },
    {
      name: "a job of a git host the organization doesn't install",
      who: "job" as const,
    },
    { name: "nobody signed in", who: "none" as const },
  ])("is refused to $name", async ({ who }) => {
    const { accountsOf, completeAs, asked } = await connected(SERVER);
    expect(await completeAs(who, asked)).toMatchObject({ status: "refused" });
    expect(await accountsOf("signs")).toMatchObject([INCOMPLETE]);
  });

  test("is refused to a job the gate lets in", async () => {
    const { completeAs, asked } = await connected({
      ...SERVER,
      installed: [...INSTALLED, ...WITH_GITHUB],
    });
    expect(await completeAs("job", asked)).toEqual(refusal("Only an owner of this organization may complete an account's setup."));
  });

  test("reaches only this organization's accounts, and only the steps they have", async () => {
    const { connect, accountsOf, completeAs, asked } = await connected(SERVER);
    const others = await connect("signs", "other");
    for (const connectionId of [others, "signs:unknown", "notInstalled:1", ""])
      expect(await completeAs("owner", { ...asked, connectionId })).toEqual(NOT_CONNECTED);
    expect(await completeAs("owner", { ...asked, step: "another" })).toEqual(refusal("That account has no such setup step."));
    expect(await accountsOf("signs")).toMatchObject([INCOMPLETE]);
  });

  test("says when the organization has no passkey for the site yet", async () => {
    const { app, completeAs, asked } = await connected(SERVER);
    await app.run(async ({ db }) => {
      for (const row of await db.query("organizationPasskeys").withIndex("by_creation_time").take(256)) if (row.rpId === SITE) await db.delete(row._id);
    });
    expect(await completeAs("owner", asked)).toEqual(refusal(`This organization has no passkey for ${SITE} yet.`));
  });

  test("says that an account is gone when it ended before its connector was asked", async () => {
    const { app, completeAs } = await start({ ...SERVER, installed: [...INSTALLED, { ...PLAIN, mount: "ending", identity: identityOf("ending", [SITE]) }] });
    app.registerComponent("ending", defineSchema({}), {
      "./ending/_generated/api.ts": () => Promise.resolve({}),
      "./ending/connection.ts": () =>
        Promise.resolve({
          forOrganization: queryGeneric(() => [
            { connection: "1", setup: [{ _tag: "OrganizationPasskey", step: "passkey", rpId: SITE, instructions: "Add it", signerConfigured: true }] },
          ]),
          completeSetupStep: actionGeneric(() => ({ status: "missing" })),
        }),
    });
    expect(await completeAs("owner", { connectionId: "ending:1", step: "passkey" })).toEqual(NOT_CONNECTED);
  });

  test("the call an older app makes completes nothing, and says what to do", async () => {
    const {
      app,
      ownerToken,
      accountsOf,
      asked: { connectionId },
    } = await connected(SERVER);
    expect(await app.mutation(makeFunctionReference<"mutation">("connectors:markPasskeyVerified"), { connectionId, sessionToken: ownerToken })).toEqual(
      refusal("Update Jive to finish this account's setup."),
    );
    expect(await accountsOf("signs")).toMatchObject([INCOMPLETE]);
  });

  test("a connector with no setup step lists its accounts connected, with nothing to set up", async () => {
    const { connect, accountsOf } = await connected(SERVER);
    await connect("neverSigns", ORGANIZATION);
    const accounts = await accountsOf("neverSigns");
    expect(accounts).toMatchObject([{ status: { _tag: "Connected" } }]);
    for (const account of accounts) {
      expect(account).not.toHaveProperty("setup");
      expect(account).not.toHaveProperty("passkeySetup");
    }
  });
});
