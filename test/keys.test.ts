import { getWorkerSessionToken, SESSION_SYNC_SECRET_VARIABLE } from "../app/session-sync/crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  defineSchema,
  getFunctionName,
  makeFunctionReference,
  type DefaultFunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
  type FunctionVisibility,
  type RegisteredAction,
  type RegisteredMutation,
  type RegisteredQuery,
} from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema, Struct } from "effect";
import {
  commentedPublicKey,
  DEFAULT_KEYS_MODULE,
  keyFunctions,
  keyFunctionsWith,
  keyTables,
  openOrganizationKey,
  passkeyKeyBinding,
  sealOrganizationKey,
  signOrganizationPasskey,
  signOrganizationSsh,
  SSH_KEY_COMMENT,
  sshKeyBinding,
} from "../app/keys/index";
import { workflowHolder } from "@jive-sh/workflow-platform";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { GITHUB_ACTIONS_ISSUER } from "./github-pipeline";
import * as keys from "./keys/convex/keys";
import * as keysNoWorkers from "./keys/convex/keysNoWorkers";
import schema from "./keys/convex/schema";
import { SYNCED_CALLER_DEFAULTS, isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";

const ORGANIZATION = "acme";
const OWN_ISSUER = "https://acme.convex.site";

const makeConnectionKey = (version = 1): string => `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`;

const appModules: Readonly<Record<string, () => Promise<unknown>>> = {
  "./convex/_generated/api.ts": async () => ({}),
  "./convex/schema.ts": async () => ({ default: schema }),
  "./convex/keys.ts": async () => keys,
  "./convex/keysNoWorkers.ts": async () => keysNoWorkers,
  "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
  "./convex/teams.ts": async () =>
    teamFunctions({
      organization: ORGANIZATION,
      policy: createTeamPolicy(ORGANIZATION, []),
      connectors: [],
      components: {},
    }),
};

const actionOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredAction<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"action", Args, Answer>(name);
const mutationOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredMutation<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"mutation", Args, Answer>(name);
const queryOf = <Args extends DefaultFunctionArgs, Answer>(name: string, _fn: RegisteredQuery<FunctionVisibility, Args, Promise<Answer>>) =>
  makeFunctionReference<"query", Args, Answer>(name);

const fn = {
  initialize: actionOf("keys:initialize", keys.initialize),
  createPasskey: actionOf("keys:createPasskey", keys.createPasskey),
  lookupPasskey: queryOf("keys:lookupPasskey", keys.lookupPasskey),
  listPasskeys: queryOf("keys:listPasskeys", keys.listPasskeys),
  signPasskeyAssertion: actionOf("keys:signPasskeyAssertion", keys.signPasskeyAssertion),
  sshPublicKey: queryOf("keys:sshPublicKey", keys.sshPublicKey),
  signWithSshKey: actionOf("keys:signWithSshKey", keys.signWithSshKey),
  lookupPasskeyInternal: queryOf("keys:lookupPasskeyInternal", keys.lookupPasskeyInternal),
  signSshInternal: actionOf("keys:signSshInternal", keys.signSshInternal),
  storePasskeyKey: mutationOf("keys:_storePasskeyKey", keys._storePasskeyKey),
  storePasskeyCredential: mutationOf("keys:_storePasskeyCredential", keys._storePasskeyCredential),
  storeSshKey: mutationOf("keys:_storeSshKey", keys._storeSshKey),
};
const fnNoWorkers = {
  lookupPasskey: queryOf("keysNoWorkers:lookupPasskey", keysNoWorkers.lookupPasskey),
  signPasskeyAssertion: actionOf("keysNoWorkers:signPasskeyAssertion", keysNoWorkers.signPasskeyAssertion),
};

const person = (account: string, role: string, organization = ORGANIZATION) =>
  syncedCaller({
    ...SYNCED_CALLER_DEFAULTS,
    accountId: account,
    organization,
    isAdmin: role === "owner",
  });

const legacyJiveWorker = (workflows: Array<string>, purpose = "work", organization = ORGANIZATION, device = "device-1") => ({
  issuer: "https://api.jive.sh",
  subject: device,
  organization,
  purpose,
  device,
  deviceName: `machine ${device}`,
  workflows,
});

const legacyManagedWorker = (workflows: Array<string>, organization = ORGANIZATION, device = "device-1") => ({
  issuer: OWN_ISSUER,
  subject: device,
  organization,
  purpose: "work",
  workerKind: "managed",
  device,
  deviceName: `managed ${device}`,
  workflows,
});

const computeWorker = (workflow: string, worker = "pool/w1", organization = ORGANIZATION) => ({ worker, workflow, organization });
const ComputeScope = Schema.Struct({
  worker: Schema.String,
  workflow: Schema.String,
  organization: Schema.String,
});

const githubJob = {
  issuer: GITHUB_ACTIONS_ISSUER,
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

const Refusal = Schema.Struct({ data: Schema.Struct({ tag: Schema.String }) });
/** The tag of the refusal a call ends in, the whole error when it is none of these functions' refusals, or `allowed`. */
const tagOf = (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => "allowed",
    (error: unknown) => Option.match(Schema.decodeUnknownOption(Refusal)(error), { onNone: () => String(error), onSome: ({ data }) => data.tag }),
  );

/** The bytes of a WebAuthn assertion for `rpId`: its hash, the flags and counter, and the client data's hash. */
const assertionFor = (rpId: string, text = "challenge"): ArrayBuffer => {
  const sha256 = (value: string) => [...new Bun.CryptoHasher("sha256").update(value).digest()];
  return new Uint8Array([...sha256(rpId), 0x05, 0, 0, 0, 0, ...sha256(text)]).buffer;
};
const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).slice().buffer;

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

/** Verifies raw 64-byte ECDSA P-256 SHA-256 `r||s` signature against SPKI base64 public key. */
const verifyP256Signature = async (publicKeySpki: string, data: ArrayBuffer, signature: ArrayBuffer): Promise<boolean> => {
  const key = await crypto.subtle.importKey("spki", fromBase64(publicKeySpki), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, data);
};

/** Reads the two length-prefixed RFC 4251 wire strings a key blob or a signature holds: the algorithm, and its bytes. */
const readSshPair = (buffer: Uint8Array): { readonly algorithm: string; readonly value: Uint8Array<ArrayBuffer> } => {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const algorithmEnd = 4 + view.getUint32(0);
  const valueEnd = algorithmEnd + 4 + view.getUint32(algorithmEnd);
  expect(valueEnd).toBe(buffer.byteLength);
  return { algorithm: new TextDecoder().decode(buffer.slice(4, algorithmEnd)), value: buffer.slice(algorithmEnd + 4, valueEnd) };
};

/** Verifies RFC 8709 `ssh-ed25519` wire signature against an OpenSSH `authorized_keys` line. */
const verifySshSignature = async (publicKeyLine: string, data: ArrayBuffer, wireSignature: ArrayBuffer): Promise<boolean> => {
  expect(publicKeyLine).toStartWith("ssh-ed25519 ");
  expect(publicKeyLine).toEndWith(` ${SSH_KEY_COMMENT}`);
  const publicKey = readSshPair(fromBase64(publicKeyLine.slice("ssh-ed25519 ".length, -(SSH_KEY_COMMENT.length + 1))));
  expect(publicKey).toMatchObject({ algorithm: "ssh-ed25519", value: { byteLength: 32 } });
  const signature = readSshPair(new Uint8Array(wireSignature));
  expect(signature).toMatchObject({ algorithm: "ssh-ed25519", value: { byteLength: 64 } });

  const key = await crypto.subtle.importKey("raw", publicKey.value, { name: "Ed25519" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "Ed25519" }, key, signature.value, data);
};

const start = () => convexTest(schema, { ...appModules });
let t = start();

const asCaller = (app: ReturnType<typeof start>, identity: object) => {
  const token = async () => {
    if (isTestSyncedCaller(identity)) return seedSyncedCallerToken(app.run, identity, ORGANIZATION);
    const maybeScope = Schema.decodeUnknownOption(ComputeScope)(identity);
    if (Option.isNone(maybeScope)) return "invalid";
    const maybeLaunch = Option.fromNullOr(
      await app.run(({ db }) =>
        db
          .query("computeLaunches")
          .withIndex("by_worker", (q) => q.eq("worker", maybeScope.value.worker))
          .unique(),
      ),
    );
    return getWorkerSessionToken({
      ...maybeScope.value,
      expiresAt: Option.match(maybeLaunch, { onNone: () => Date.now() + 60000, onSome: (launch) => launch.deadline }),
    });
  };
  return {
    query: async <F extends FunctionReference<"query", FunctionVisibility>>(ref: F, args: Omit<F["_args"], "sessionToken">): Promise<FunctionReturnType<F>> =>
      app.query(makeFunctionReference<"query", DefaultFunctionArgs, FunctionReturnType<F>>(getFunctionName(ref)), { ...args, sessionToken: await token() }),
    action: async <F extends FunctionReference<"action", FunctionVisibility>>(ref: F, args: Omit<F["_args"], "sessionToken">): Promise<FunctionReturnType<F>> =>
      app.action(makeFunctionReference<"action", DefaultFunctionArgs, FunctionReturnType<F>>(getFunctionName(ref)), { ...args, sessionToken: await token() }),
  };
};

const owner = () => asCaller(t, person("account-owner", "owner"));
const member = () => asCaller(t, person("account-member", "member"));

/** A launch as the platform records one for a machine of the publishing workflow that runs now. */
const runningLaunch = (worker: string) => ({
  worker,
  connection: "c1",
  holder: workflowHolder("publishing"),
  workflow: "publishing",
  resource: "machines",
  state: "running" as const,
  deadline: Date.now() + 60_000,
  startedAt: Date.now(),
  receipt: { organization: ORGANIZATION, pool: "pool", getBound: "handle:get", removeBound: "handle:remove" },
});

beforeEach(() => {
  process.env["CONNECTION_KEY"] = makeConnectionKey(1);
  process.env[SESSION_SYNC_SECRET_VARIABLE] = crypto.randomUUID();
  t = start();
});

afterEach(() => {
  delete process.env["CONNECTION_KEY"];
  delete process.env[SESSION_SYNC_SECRET_VARIABLE];
});

describe("visibility and configuration", () => {
  test("public APIs are public and internal initialization, signing and storage helpers are strictly internal", () => {
    const fns = keyFunctions({ organization: ORGANIZATION });
    for (const name of ["createPasskey", "lookupPasskey", "listPasskeys", "signPasskeyAssertion", "sshPublicKey", "signWithSshKey"] as const) {
      expect(fns[name]).toHaveProperty("isPublic", true);
    }
    for (const name of [
      "initialize",
      "lookupPasskeyInternal",
      "signSshInternal",
      "_keyState",
      "_storePasskeyKey",
      "_storePasskeyCredential",
      "_passkeyForSigning",
      "_storeSshKey",
      "_sshForSigning",
    ] as const) {
      expect(fns[name]).toHaveProperty("isInternal", true);
    }
    expect(
      [fns.references.initialize, fns.references.lookupPasskeyInternal, fns.references.signSshInternal].map((reference) => getFunctionName(reference)),
    ).toEqual([`${DEFAULT_KEYS_MODULE}:initialize`, `${DEFAULT_KEYS_MODULE}:lookupPasskeyInternal`, `${DEFAULT_KEYS_MODULE}:signSshInternal`]);
  });

  test("refuses invalid rpId in workerPasskeyRpIds at configuration time", () => {
    expect(() => keyFunctionsWith({ organization: ORGANIZATION, module: "keys", workerPasskeyRpIds: { publishing: ["https://www.npmjs.com"] } })).toThrow();
  });
});

describe("key initialization and sealing", () => {
  test("initialize creates the P-256 passkey root key and Ed25519 SSH key once and is idempotent without rotating", async () => {
    expect(await owner().query(fn.sshPublicKey, {})).toBeNull();

    const first = await t.action(fn.initialize, {});
    expect(first.created).toEqual({ passkeyKey: true, sshKey: true });
    expect(fromBase64(first.passkeyPublicKeySpki).byteLength).toBe(91);
    expect(first.sshPublicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ jive\.sh$/);
    expect(commentedPublicKey("ssh-ed25519 AAAA old@host")).toEqual(Option.some("ssh-ed25519 AAAA jive.sh"));
    expect(commentedPublicKey("ssh-ed25519")).toEqual(Option.none());

    const second = await t.action(fn.initialize, {});
    expect(second).toEqual({
      passkeyPublicKeySpki: first.passkeyPublicKeySpki,
      sshPublicKey: first.sshPublicKey,
      created: { passkeyKey: false, sshKey: false },
    });

    // Verify private keys are stored sealed (never plaintext PKCS#8) and no public response leaks key material.
    const passkeyRows = await t.run((ctx) => ctx.db.query("organizationPasskeyKeys").withIndex("by_creation_time").take(256));
    const sshRows = await t.run((ctx) => ctx.db.query("organizationSshKeys").withIndex("by_creation_time").take(256));
    const sealed = { sealedPrivateKey: expect.stringMatching(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/), keyVersion: 1 };
    expect(passkeyRows).toEqual([expect.objectContaining(sealed)]);
    expect(sshRows).toEqual([expect.objectContaining(sealed)]);
    expect(Object.keys(first).sort()).toEqual(["created", "passkeyPublicKeySpki", "sshPublicKey"]);
  });

  test("two deploys at once keep the first one's keys, and two registrations of a site its first passkey", async () => {
    const key = { sealedPrivateKey: "sealed", keyVersion: 1 };
    expect(await t.mutation(fn.storePasskeyKey, { ...key, publicKeySpki: "first" })).toEqual({ publicKeySpki: "first", created: true });
    expect(await t.mutation(fn.storePasskeyKey, { ...key, publicKeySpki: "second" })).toEqual({ publicKeySpki: "first", created: false });
    expect(await t.mutation(fn.storeSshKey, { ...key, publicKey: "first" })).toEqual({ publicKey: "first", created: true });
    expect(await t.mutation(fn.storeSshKey, { ...key, publicKey: "second" })).toEqual({ publicKey: "first", created: false });
    const passkey = { credentialId: "one", publicKeySpki: "first", rpId: "github.com" };
    expect(await t.mutation(fn.storePasskeyCredential, { rpId: "github.com", credentialId: "one" })).toEqual(passkey);
    expect(await t.mutation(fn.storePasskeyCredential, { rpId: "github.com", credentialId: "two" })).toEqual(passkey);
  });

  test("sealing uses explicit context bindings so ciphertext cannot cross organizations or key purposes", async () => {
    const maybeKey = Option.some(makeConnectionKey(1));
    const sealed = await sealOrganizationKey(maybeKey, "secret-pkcs8", passkeyKeyBinding("acme"));
    expect(await openOrganizationKey(maybeKey, sealed, passkeyKeyBinding("acme"))).toBe("secret-pkcs8");
    expect(await tagOf(openOrganizationKey(maybeKey, sealed, passkeyKeyBinding("other")))).toBe("KeyUnusable");
    expect(await tagOf(openOrganizationKey(maybeKey, sealed, sshKeyBinding("acme")))).toBe("KeyUnusable");
    expect(await tagOf(openOrganizationKey(maybeKey, sealed, JSON.stringify(["acme", "npm"])))).toBe("KeyUnusable");
    expect(await tagOf(openOrganizationKey(Option.some(makeConnectionKey(2)), sealed, passkeyKeyBinding("acme")))).toBe("KeyUnusable");
    expect(await tagOf(openOrganizationKey(Option.none(), sealed, passkeyKeyBinding("acme")))).toBe("KeyUnusable");
  });

  test("missing CONNECTION_KEY refuses initialization and signing without storing unsealed material", async () => {
    delete process.env["CONNECTION_KEY"];
    expect(await tagOf(t.action(fn.initialize, {}))).toBe("KeyUnusable");
    expect(await t.run((ctx) => ctx.db.query("organizationPasskeyKeys").withIndex("by_creation_time").take(256))).toEqual([]);
    expect(await t.run((ctx) => ctx.db.query("organizationSshKeys").withIndex("by_creation_time").take(256))).toEqual([]);
  });
});

describe("passkey creation, lookup, listing and assertion signing", () => {
  test("createPasskey reuses the single org P-256 key across sites, is idempotent per rpId, and returns public metadata only", async () => {
    const initialized = await t.action(fn.initialize, {});
    const npm = await owner().action(fn.createPasskey, {
      rpId: "www.npmjs.com",
      origin: "https://www.npmjs.com",
      challenge: "Y2hhbGxlbmdl",
    });
    expect(Object.keys(npm).sort()).toEqual(["credentialId", "publicKeySpki", "rpId"]);
    expect(npm.rpId).toBe("www.npmjs.com");
    expect(npm.publicKeySpki).toBe(initialized.passkeyPublicKeySpki);
    expect(npm.credentialId).toMatch(/^[A-Za-z0-9_-]{22}$/);

    // Idempotent for the same rpId.
    const npmAgain = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    expect(npmAgain).toEqual(npm);

    // Second site gets a distinct credentialId backed by the exact same org P-256 public key.
    const gh = await owner().action(fn.createPasskey, {
      rpId: "github.com",
      origin: "https://sub.github.com",
      challenge: bytes("raw-challenge"),
    });
    expect(gh.rpId).toBe("github.com");
    expect(gh.publicKeySpki).toBe(initialized.passkeyPublicKeySpki);
    expect(gh.credentialId).not.toBe(npm.credentialId);

    // Localhost HTTP origin allowed only for rpId === "localhost".
    const local = await owner().action(fn.createPasskey, { rpId: "localhost", origin: "http://localhost:3000" });
    expect(local.rpId).toBe("localhost");
    expect(local.publicKeySpki).toBe(initialized.passkeyPublicKeySpki);

    // The origin is kept where one was given.
    const rows = await t.run((ctx) => ctx.db.query("organizationPasskeys").withIndex("by_creation_time").take(256));
    const publicPart = { organization: ORGANIZATION, publicKeySpki: npm.publicKeySpki };
    expect(rows.map(({ _id, _creationTime, createdAt, ...row }) => row)).toEqual([
      { ...publicPart, rpId: "www.npmjs.com", credentialId: npm.credentialId, origin: "https://www.npmjs.com" },
      { ...publicPart, rpId: "github.com", credentialId: gh.credentialId, origin: "https://sub.github.com" },
      { ...publicPart, rpId: "localhost", credentialId: local.credentialId, origin: "http://localhost:3000" },
    ]);

    // Lookup and list return public metadata only.
    expect(await member().query(fn.lookupPasskey, { rpId: "www.npmjs.com" })).toEqual(npm);
    expect(await member().query(fn.lookupPasskey, { rpId: "unregistered.example" })).toBeNull();
    expect(await member().query(fn.listPasskeys, {})).toEqual([gh, local, npm]);
  });

  test("createPasskey lazily creates the single org P-256 root key when initialize has not run yet, and later initialize preserves it", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    const initialized = await t.action(fn.initialize, {});
    expect(initialized.created).toEqual({ passkeyKey: false, sshKey: true });
    expect(initialized.passkeyPublicKeySpki).toBe(npm.publicKeySpki);
  });

  test("owner signs passkey assertions with raw ECDSA r||s signature that verifies against publicKeySpki", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    const payload = assertionFor("www.npmjs.com");
    const signed = await owner().action(fn.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: npm.credentialId,
      signedBytes: payload,
    });
    expect(Object.keys(signed)).toEqual(["signature"]);
    expect(signed.signature.byteLength).toBe(64);
    expect(await verifyP256Signature(npm.publicKeySpki, payload, signed.signature)).toBe(true);
    expect(await verifyP256Signature(npm.publicKeySpki, bytes("tampered"), signed.signature)).toBe(false);
  });

  test("cross-rpId credential and unknown credential are refused on signPasskeyAssertion", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    await owner().action(fn.createPasskey, { rpId: "github.com" });
    expect(
      await tagOf(
        owner().action(fn.signPasskeyAssertion, {
          rpId: "github.com",
          credentialId: npm.credentialId,
          signedBytes: bytes("assertion"),
        }),
      ),
    ).toBe("PasskeyNotFound");
    expect(
      await tagOf(
        owner().action(fn.signPasskeyAssertion, {
          rpId: "www.npmjs.com",
          credentialId: "AAAAAAAAAAAAAAAAAAAAAA",
          signedBytes: bytes("assertion"),
        }),
      ),
    ).toBe("PasskeyNotFound");
  });

  test.each([
    { name: "empty rpId", rpId: "" },
    { name: "scheme in rpId", rpId: "https://www.npmjs.com" },
    { name: "port in rpId", rpId: "www.npmjs.com:443" },
    { name: "path in rpId", rpId: "www.npmjs.com/login" },
    { name: "uppercase rpId", rpId: "WWW.NPMJS.COM" },
    { name: "whitespace in rpId", rpId: "www.npmjs.com " },
    { name: "leading dot", rpId: ".npmjs.com" },
    { name: "double dot", rpId: "www..npmjs.com" },
    { name: "IPv4 literal", rpId: "127.0.0.1" },
    { name: "overlong rpId", rpId: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(15)}.example` },
  ])("refuses invalid rpId: $name", async ({ rpId }) => {
    expect(await tagOf(owner().action(fn.createPasskey, { rpId }))).toBe("KeyInputRefused");
    expect(await tagOf(owner().query(fn.lookupPasskey, { rpId }))).toBe("KeyInputRefused");
    expect(
      await tagOf(
        owner().action(fn.signPasskeyAssertion, {
          rpId,
          credentialId: "AAAAAAAAAAAAAAAAAAAAAA",
          signedBytes: bytes("x"),
        }),
      ),
    ).toBe("KeyInputRefused");
  });

  test.each([
    { name: "mismatched domain origin", rpId: "www.npmjs.com", origin: "https://evil.com" },
    { name: "suffix-spoofed domain origin", rpId: "www.npmjs.com", origin: "https://evil-www.npmjs.com" },
    { name: "http origin on non-localhost", rpId: "www.npmjs.com", origin: "http://www.npmjs.com" },
    { name: "origin with path", rpId: "www.npmjs.com", origin: "https://www.npmjs.com/settings" },
    { name: "not a URL", rpId: "www.npmjs.com", origin: "not-a-url" },
  ])("refuses invalid origin on createPasskey: $name", async ({ rpId, origin }) => {
    expect(await tagOf(owner().action(fn.createPasskey, { rpId, origin }))).toBe("KeyInputRefused");
  });

  test("refuses to sign anything but an assertion for the credential's own site", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    await owner().action(fn.createPasskey, { rpId: "github.com" });
    const sign = (signedBytes: ArrayBuffer) =>
      tagOf(owner().action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes }));
    // One key backs every passkey, so this signature would sign in at GitHub.
    expect(await sign(assertionFor("github.com"))).toBe("KeyInputRefused");
    expect(await sign(bytes("anything else"))).toBe("KeyInputRefused");
    expect(await sign(assertionFor("www.npmjs.com").slice(0, 68))).toBe("KeyInputRefused");
  });

  test("refuses invalid challenge, credentialId and signedBytes inputs", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    expect(await tagOf(owner().action(fn.createPasskey, { rpId: "github.com", challenge: "" }))).toBe("KeyInputRefused");
    expect(await tagOf(owner().action(fn.createPasskey, { rpId: "github.com", challenge: "has space" }))).toBe("KeyInputRefused");
    expect(await tagOf(owner().action(fn.createPasskey, { rpId: "github.com", challenge: new ArrayBuffer(0) }))).toBe("KeyInputRefused");
    expect(
      await tagOf(
        owner().action(fn.signPasskeyAssertion, {
          rpId: "www.npmjs.com",
          credentialId: "bad/id+=",
          signedBytes: bytes("x"),
        }),
      ),
    ).toBe("KeyInputRefused");
    expect(
      await tagOf(
        owner().action(fn.signPasskeyAssertion, {
          rpId: "www.npmjs.com",
          credentialId: npm.credentialId,
          signedBytes: new ArrayBuffer(0),
        }),
      ),
    ).toBe("KeyInputRefused");
    expect(
      await tagOf(
        owner().action(fn.signPasskeyAssertion, {
          rpId: "www.npmjs.com",
          credentialId: npm.credentialId,
          signedBytes: new ArrayBuffer(16_385),
        }),
      ),
    ).toBe("KeyInputRefused");
  });
});

describe("SSH public key and signing", () => {
  test("owner signs SSH payload and signature verifies against OpenSSH public key with jive.sh comment", async () => {
    expect(await tagOf(owner().action(fn.signWithSshKey, { data: bytes("ssh-auth-blob") }))).toBe("KeyNotInitialized");
    await t.action(fn.initialize, {});
    const pub = Schema.decodeUnknownSync(Schema.Struct({ publicKey: Schema.String }))(await member().query(fn.sshPublicKey, {}));
    expect(pub).toEqual({ publicKey: expect.stringMatching(/^ssh-ed25519 [A-Za-z0-9+/=]+ jive\.sh$/) });

    const payload = bytes("ssh-userauth-request-payload");
    const signed = await owner().action(fn.signWithSshKey, { data: payload });
    expect(Object.keys(signed)).toEqual(["signature"]);
    expect(await verifySshSignature(pub.publicKey, payload, signed.signature)).toBe(true);
    expect(await verifySshSignature(pub.publicKey, bytes("other"), signed.signature)).toBe(false);
  });

  test("refuses empty or oversized SSH signing payloads", async () => {
    await t.action(fn.initialize, {});
    expect(await tagOf(owner().action(fn.signWithSshKey, { data: new ArrayBuffer(0) }))).toBe("KeyInputRefused");
    expect(await tagOf(owner().action(fn.signWithSshKey, { data: new ArrayBuffer(65_537) }))).toBe("KeyInputRefused");
  });
});

describe("authentication and role/scope enforcement", () => {
  test("unauthenticated caller is refused on every public API", async () => {
    await t.action(fn.initialize, {});
    const npm = await owner().action(fn.createPasskey, {
      rpId: "www.npmjs.com",
    });
    expect(await tagOf(t.action(fn.createPasskey, { sessionToken: "", rpId: "github.com" }))).toBe("KeyAccessRefused");
    expect(await tagOf(t.query(fn.lookupPasskey, { sessionToken: "", rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused");
    expect(await tagOf(t.query(fn.listPasskeys, { sessionToken: "" }))).toBe("KeyAccessRefused");
    expect(
      await tagOf(
        t.action(fn.signPasskeyAssertion, {
          sessionToken: "",
          rpId: "www.npmjs.com",
          credentialId: npm.credentialId,
          signedBytes: bytes("a"),
        }),
      ),
    ).toBe("KeyAccessRefused");
    expect(await tagOf(t.query(fn.sshPublicKey, { sessionToken: "" }))).toBe("KeyAccessRefused");
    expect(await tagOf(t.action(fn.signWithSshKey, { sessionToken: "", data: bytes("a") }))).toBe("KeyAccessRefused");
  });

  test("wrong organization is refused on every public API (person and worker tokens)", async () => {
    await t.action(fn.initialize, {});
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    for (const identity of [
      person("account-other", "owner", "other-org"),
      legacyJiveWorker(["publishing"], "work", "other-org"),
      legacyManagedWorker(["publishing"], "other-org"),
      computeWorker("publishing", "pool/w1", "other-org"),
    ]) {
      const caller = asCaller(t, identity);
      expect(await tagOf(caller.action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe(
        "KeyAccessRefused",
      );
      expect(await tagOf(caller.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused");
    }
  });

  test("wrong role: member may read public metadata but is refused createPasskey, signPasskeyAssertion and signWithSshKey", async () => {
    await t.action(fn.initialize, {});
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });

    // Allowed read-only public metadata.
    expect(await member().query(fn.lookupPasskey, { rpId: "www.npmjs.com" })).toEqual(npm);
    expect(await member().query(fn.listPasskeys, {})).toEqual([npm]);
    expect(await member().query(fn.sshPublicKey, {})).not.toBeNull();

    // Refused mutating/signing operations.
    expect(await tagOf(member().action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused");
    expect(await tagOf(member().action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe(
      "KeyAccessRefused",
    );
    expect(await tagOf(member().action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused");

    // Legacy Jive JWT, GitHub Actions CI job, legacy Jive/managed worker tokens are refused everywhere.
    for (const identity of [
      {
        issuer: "https://api.jive.sh",
        subject: "account-owner",
        organization: ORGANIZATION,
        role: "owner",
      },
      githubJob,
      legacyJiveWorker(["publishing"], "work"),
      legacyJiveWorker(["publishing"], "intake"),
      legacyManagedWorker(["publishing"]),
    ]) {
      const caller = asCaller(t, identity);
      expect(await tagOf(caller.action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe(
        "KeyAccessRefused",
      );
      expect(await tagOf(caller.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused");
      expect(await tagOf(caller.action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused");
    }
  });

  test("scoped automated compute workers may look up and sign assertions only for authorized rpIds and live compute launches", async () => {
    await t.action(fn.initialize, {});
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    const gh = await owner().action(fn.createPasskey, { rpId: "github.com" });
    await t.run(async (ctx) => {
      const otherOrganization = runningLaunch("pool/other-org");
      await ctx.db.insert("computeLaunches", runningLaunch("pool/w1"));
      await ctx.db.insert("computeLaunches", Struct.omit(runningLaunch("pool/no-receipt"), ["receipt"]));
      await ctx.db.insert("computeLaunches", { ...runningLaunch("pool/ended"), state: "ended", result: "succeeded" });
      await ctx.db.insert("computeLaunches", { ...runningLaunch("pool/removed"), state: "ended" });
      await ctx.db.insert("computeLaunches", { ...runningLaunch("pool/failing"), result: "failed" });
      await ctx.db.insert("computeLaunches", { ...runningLaunch("pool/expired"), deadline: Date.now() - 1000 });
      await ctx.db.insert("computeLaunches", { ...runningLaunch("pool/other-holder"), holder: workflowHolder("reviewing") });
      await ctx.db.insert("computeLaunches", { ...otherOrganization, receipt: { ...otherOrganization.receipt, organization: "other-org" } });
    });

    // Authorized live compute workers succeed on www.npmjs.com.
    for (const identity of [computeWorker("publishing")]) {
      const worker = asCaller(t, identity);
      expect(await worker.query(fn.lookupPasskey, { rpId: "www.npmjs.com" })).toEqual(npm);
      const payload = assertionFor("www.npmjs.com", "worker");
      const signed = await worker.action(fn.signPasskeyAssertion, {
        rpId: "www.npmjs.com",
        credentialId: npm.credentialId,
        signedBytes: payload,
      });
      expect(await verifyP256Signature(npm.publicKeySpki, payload, signed.signature)).toBe(true);

      // Refused on unauthorized rpId, passkey creation, listing, and SSH.
      expect(await tagOf(worker.query(fn.lookupPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(worker.action(fn.signPasskeyAssertion, { rpId: "github.com", credentialId: gh.credentialId, signedBytes: payload }))).toBe(
        "KeyAccessRefused",
      );
      expect(await tagOf(worker.action(fn.createPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(worker.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused");
      expect(await tagOf(worker.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused");
      expect(await tagOf(worker.action(fn.signWithSshKey, { data: payload }))).toBe("KeyAccessRefused");
    }

    // Worker for another workflow is refused on www.npmjs.com.
    const otherWorkflow = asCaller(t, computeWorker("reviewing", "pool/other-holder"));
    expect(await tagOf(otherWorkflow.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused");
    expect(await tagOf(otherWorkflow.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe(
      "KeyAccessRefused",
    );

    // Ended, expired, wrong-org-receipt, or missing compute worker launches are refused even with a valid token.
    for (const workerId of [
      "pool/no-receipt",
      "pool/ended",
      "pool/removed",
      "pool/failing",
      "pool/expired",
      "pool/other-holder",
      "pool/other-org",
      "pool/missing",
    ]) {
      const deadCompute = asCaller(t, computeWorker("publishing", workerId));
      expect(await tagOf(deadCompute.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused");
      expect(await tagOf(deadCompute.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe(
        "KeyAccessRefused",
      );
    }

    // Default module without workerPasskeyRpIds refuses every worker.
    const workerOnDefault = asCaller(t, computeWorker("publishing", "pool/w1"));
    expect(
      await tagOf(
        workerOnDefault.query(fnNoWorkers.lookupPasskey, {
          rpId: "www.npmjs.com",
        }),
      ),
    ).toBe("KeyAccessRefused");
    expect(
      await tagOf(workerOnDefault.action(fnNoWorkers.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") })),
    ).toBe("KeyAccessRefused");
  });

  test("compute worker fails closed when computeLauncherTables is absent from the organization schema", async () => {
    const minimalSchema = defineSchema({
      ...keyTables,
      ...sessionSyncTables,
      ...teamTables,
    });
    const minimal = convexTest(minimalSchema, {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/schema.ts": async () => ({ default: minimalSchema }),
      "./convex/keys.ts": async () => keys,
      "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
      "./convex/teams.ts": async () =>
        teamFunctions({
          organization: ORGANIZATION,
          policy: createTeamPolicy(ORGANIZATION, []),
          connectors: [],
          components: {},
        }),
    });
    const sessionToken = await seedSyncedCallerToken(minimal.run, person("account-owner", "owner"), ORGANIZATION);
    const npm = await minimal.action(fn.createPasskey, {
      rpId: "www.npmjs.com",
      sessionToken,
    });
    const compute = await getWorkerSessionToken({
      ...computeWorker("publishing"),
      expiresAt: Date.now() + 60000,
    });
    expect(
      await tagOf(
        minimal.query(fn.lookupPasskey, {
          rpId: npm.rpId,
          sessionToken: compute,
        }),
      ),
    ).toBe("KeyAccessRefused");
    expect(
      await tagOf(
        minimal.action(fn.signPasskeyAssertion, {
          rpId: npm.rpId,
          credentialId: npm.credentialId,
          signedBytes: bytes("a"),
          sessionToken: compute,
        }),
      ),
    ).toBe("KeyAccessRefused");
  });
});

describe("internal org-server signing helpers (no HTTP loopback)", () => {
  test("signOrganizationPasskey, lookupPasskeyInternal and signSshInternal work directly inside the org deployment", async () => {
    const initialized = await t.action(fn.initialize, {});
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" });
    await owner().action(fn.createPasskey, { rpId: "github.com" });

    expect(await t.query(fn.lookupPasskeyInternal, { rpId: "www.npmjs.com" })).toEqual(npm);
    expect(await t.query(fn.lookupPasskeyInternal, { rpId: "missing.example" })).toBeNull();

    const payload = assertionFor("www.npmjs.com", "internal");
    const sign = (input: { readonly rpId: string; readonly maybeCredentialId: Option.Option<string> }) =>
      signOrganizationPasskey({ runQuery: t.query }, { organization: ORGANIZATION, module: DEFAULT_KEYS_MODULE, signedBytes: payload, ...input });
    // With no credentialId (resolves by rpId).
    const signedByRp = await sign({ rpId: "www.npmjs.com", maybeCredentialId: Option.none() });
    expect(signedByRp.credentialId).toBe(npm.credentialId);
    expect(signedByRp.publicKeySpki).toBe(npm.publicKeySpki);
    expect(await verifyP256Signature(npm.publicKeySpki, payload, signedByRp.signature)).toBe(true);

    // With explicit credentialId.
    const signedByCred = await sign({ rpId: "www.npmjs.com", maybeCredentialId: Option.some(npm.credentialId) });
    expect(await verifyP256Signature(npm.publicKeySpki, payload, signedByCred.signature)).toBe(true);

    // Cross-rpId credentialId is still refused internally.
    expect(await tagOf(sign({ rpId: "github.com", maybeCredentialId: Option.some(npm.credentialId) }))).toBe("PasskeyNotFound");

    // Internal SSH signing.
    const sshPayload = bytes("internal-ssh-payload");
    const signedSsh = await t.action(fn.signSshInternal, { data: sshPayload });
    expect(signedSsh.publicKey).toBe(initialized.sshPublicKey);
    expect(await verifySshSignature(signedSsh.publicKey, sshPayload, signedSsh.signature)).toBe(true);

    // The TypeScript helper dispatches to keys:signSshInternal.
    const viaSshHelper = await signOrganizationSsh({ runAction: t.action }, { module: DEFAULT_KEYS_MODULE, data: sshPayload });
    expect(await verifySshSignature(viaSshHelper.publicKey, sshPayload, viaSshHelper.signature)).toBe(true);
  });
});
