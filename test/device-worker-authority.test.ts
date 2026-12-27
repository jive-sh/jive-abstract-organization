import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { defineSchema, httpRouter } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Schema, Struct } from "effect";
import { WORKER_ISSUER, type WorkerPurpose } from "../app/worker-access/claims";
import { deviceWorkerAuthority, managedWorkerTokenHttp } from "../app/worker-access/device-authority";
import { newWorkerSigningKey } from "../app/worker-access/organization-tokens";

/** A machine that asks for a worker's token of its own, with an owner's access token from Jive's server and its own signature. */
const now = 1_800_000_000_000;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const pair = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
const publicKeyOf = async (key: CryptoKey) => Buffer.from(await crypto.subtle.exportKey("raw", key)).toString("base64url");
const otherPublicKey = await publicKeyOf(other.publicKey);
const signingKey = await newWorkerSigningKey();
const access = {
  issuer: WORKER_ISSUER,
  organization: "jive-sh",
  subject: "account",
  role: "owner",
  device: "device",
  deviceName: "machine",
  devicePublicKey: await publicKeyOf(pair.publicKey),
  deviceExpiresAt: now + 180_000,
};
interface Signed {
  readonly organization: string;
  readonly purpose: WorkerPurpose;
  readonly signedAt: number;
  readonly tokenHash: string;
}
const signedBy = async (key: CryptoKey, { organization, purpose, signedAt, tokenHash }: Signed) =>
  Buffer.from(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      new TextEncoder().encode(["jive-organization-worker", organization, purpose, signedAt, tokenHash].join("\n")),
    ),
  ).toString("base64url");

describe("a machine's own signature", () => {
  const asked: Signed = { organization: "jive-sh", purpose: "work", signedAt: now, tokenHash: "fixture-bearer-hash" };
  const requestOf = async (signed: Signed, key = pair.privateKey) => ({
    organization: signed.organization,
    purpose: signed.purpose,
    proof: { signedAt: signed.signedAt, tokenHash: signed.tokenHash, signature: await signedBy(key, signed) },
  });
  const authorize = (identity: Readonly<Record<string, unknown>>) =>
    deviceWorkerAuthority(
      () => Promise.resolve(Option.some(identity)),
      () => now,
    );

  test("authorizes it for the organization, purpose and access token it signed", async () => {
    expect(await authorize(access).findAuthorization(await requestOf(asked))).toEqual(
      Option.some({
        organization: "jive-sh",
        account: "account",
        role: "owner",
        device: "device",
        deviceName: "machine",
        deviceKeyFingerprint: access.devicePublicKey,
        expiresAt: access.deviceExpiresAt,
      }),
    );
    for (const signedAt of [now - 60_000, now + 60_000])
      expect(Option.isSome(await authorize(access).findAuthorization(await requestOf({ ...asked, signedAt })))).toBe(true);
  });

  test.each([
    { name: "of another issuer", identity: { ...access, issuer: "https://other.example" } },
    { name: "of another organization", identity: { ...access, organization: "elsewhere" } },
    { name: "of a member", identity: { ...access, role: "member" } },
    { name: "without an account", identity: Struct.omit(access, ["subject"]) },
    { name: "without a device", identity: Struct.omit(access, ["device"]) },
    { name: "without a device's name", identity: Struct.omit(access, ["deviceName"]) },
    { name: "without a machine's key", identity: Struct.omit(access, ["devicePublicKey"]) },
    { name: "with a key of another form", identity: { ...access, devicePublicKey: `C${access.devicePublicKey.slice(1)}` } },
    { name: "with its key written another way", identity: { ...access, devicePublicKey: `${access.devicePublicKey}=` } },
    { name: "with a key that is no point", identity: { ...access, devicePublicKey: `B${"A".repeat(86)}` } },
    { name: "of another machine", identity: { ...access, devicePublicKey: otherPublicKey } },
    { name: "without a deadline", identity: Struct.omit(access, ["deviceExpiresAt"]) },
    { name: "that has expired", identity: { ...access, deviceExpiresAt: now } },
    { name: "that lasts longer than Jive's do", identity: { ...access, deviceExpiresAt: now + 180_001 } },
  ])("authorizes nothing with an access token $name", async ({ identity }) => {
    expect(await authorize(identity).findAuthorization(await requestOf(asked))).toEqual(Option.none());
  });

  test("authorizes nothing without an access token", async () => {
    expect(
      await deviceWorkerAuthority(
        () => Promise.resolve(Option.none()),
        () => now,
      ).findAuthorization(await requestOf(asked)),
    ).toEqual(Option.none());
  });

  test("authorizes nothing it didn't sign, or signed more than a minute ago", async () => {
    const request = await requestOf(asked);
    const authority = authorize(access);
    for (const signedAt of [now - 60_001, now + 60_001, now + 0.5])
      expect(await authority.findAuthorization(await requestOf({ ...asked, signedAt }))).toEqual(Option.none());
    for (const wrong of [
      { ...request, purpose: "intake" as const },
      { ...request, proof: { ...request.proof, tokenHash: "another" } },
      { ...request, proof: { ...request.proof, signedAt: now + 1 } },
      { ...request, proof: { ...request.proof, signature: "" } },
      { ...request, proof: { ...request.proof, signature: `${request.proof.signature}==` } },
      { ...request, proof: { ...request.proof, signature: "A".repeat(86) } },
      await requestOf(asked, other.privateKey),
      await requestOf({ ...asked, organization: "elsewhere" }),
    ])
      expect(await authority.findAuthorization(wrong)).toEqual(Option.none());
  });
});

describe("asking the server for a token", () => {
  const BEARER = "header.payload.signature";
  const SERVER = { CONVEX_SITE_URL: "https://org.convex.site", WORKER_SIGNING_KEY: signingKey };
  beforeEach(() => {
    setSystemTime(new Date(now));
    Object.assign(process.env, SERVER);
  });
  afterEach(() => {
    setSystemTime();
    for (const name of Object.keys(SERVER)) Reflect.deleteProperty(process.env, name);
  });
  const router = httpRouter();
  router.route({
    path: "/worker/token",
    method: "POST",
    handler: managedWorkerTokenHttp({ organization: "jive-sh", workflows: { work: ["skillRefinement", "tally"], intake: ["skillRefinement"] } }),
  });
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": () => Promise.resolve({}),
    "./convex/http.ts": () => Promise.resolve({ default: router }),
  });

  const hashOf = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  interface Asking {
    readonly identity: object;
    readonly authorization: string;
    readonly bearer: string;
    readonly purpose: WorkerPurpose;
    /** What the request says instead of what the machine signed. */
    readonly body: object;
  }
  const ASKING: Asking = { identity: access, authorization: `Bearer ${BEARER}`, bearer: BEARER, purpose: "work", body: {} };
  const ask = async ({ identity, authorization, bearer, purpose, body }: Asking) => {
    const signature = await signedBy(pair.privateKey, { organization: "jive-sh", purpose, signedAt: now, tokenHash: hashOf(bearer) });
    const response = await app
      .withIdentity({ ...identity })
      .fetch("/worker/token", { method: "POST", headers: { authorization }, body: JSON.stringify({ purpose, signedAt: now, signature, ...body }) });
    return {
      status: response.status,
      cache: Option.getOrElse(Option.fromNullOr(response.headers.get("cache-control")), () => ""),
      body: await response.json(),
    };
  };
  const REFUSED = { status: 403, cache: "no-store", body: { error: "Worker grant is unavailable." } };

  test("gives an owner's machine one for its purpose and that purpose's workflows, for as long as its access lasts", async () => {
    for (const [purpose, workflows] of [
      ["work", ["skillRefinement", "tally"]],
      ["intake", ["skillRefinement"]],
    ] as const) {
      const { status, cache, body } = await ask({ ...ASKING, purpose, authorization: `bearer ${BEARER}` });
      expect({ status, cache, body }).toEqual({ status: 200, cache: "no-store", body: { token: expect.any(String), expiresAt: now + 180_000 } });
      const { token } = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }))(body);
      const claims = JSON.parse(Buffer.from(Option.getOrThrow(Array.get(token.split("."), 1)), "base64url").toString());
      expect(claims).toMatchObject({ iss: SERVER.CONVEX_SITE_URL, purpose, workflows, device: "device", workerKind: "managed", exp: (now + 180_000) / 1000 });
    }
  });

  const long = `a.b.${"c".repeat(8189)}`;
  test.each([
    { name: "a member's machine", asking: { ...ASKING, identity: { ...access, role: "member" } } },
    { name: "no access token", asking: { ...ASKING, authorization: "" } },
    { name: "a token that is no JWT", asking: { ...ASKING, authorization: "Bearer opaque" } },
    { name: "a token of another scheme", asking: { ...ASKING, authorization: `Basic ${BEARER}` } },
    { name: "another access token than it signed", asking: { ...ASKING, bearer: "another.access.token" } },
    { name: "an access token over 8 KB", asking: { ...ASKING, authorization: `Bearer ${long}`, bearer: long } },
    { name: "a purpose no worker has", asking: { ...ASKING, body: { purpose: "admin" } } },
    { name: "a purpose it didn't sign", asking: { ...ASKING, body: { purpose: "intake" } } },
    { name: "a time that is no number", asking: { ...ASKING, body: { signedAt: "now" } } },
    { name: "a signature that is no text", asking: { ...ASKING, body: { signature: 1 } } },
  ])("gives none for $name", async ({ asking }) => {
    expect(await ask(asking)).toEqual(REFUSED);
  });

  test("takes an access token of 8 KB", async () => {
    const largest = long.slice(0, 8192);
    expect((await ask({ ...ASKING, authorization: `Bearer ${largest}`, bearer: largest })).status).toBe(200);
  });

  test("gives none for a request that is no JSON", async () => {
    for (const body of ["", "null", "{"])
      expect(
        (await app.withIdentity({ ...access }).fetch("/worker/token", { method: "POST", headers: { authorization: ASKING.authorization }, body })).status,
      ).toBe(403);
  });

  test.each([
    { name: "CONVEX_SITE_URL", value: Option.none() },
    { name: "CONVEX_SITE_URL", value: Option.some("") },
    { name: "WORKER_SIGNING_KEY", value: Option.none() },
  ])("gives none on a server whose $name is $value", async ({ name, value }) => {
    if (Option.isSome(value)) process.env[name] = value.value;
    else Reflect.deleteProperty(process.env, name);
    expect(await ask(ASKING)).toEqual(REFUSED);
  });
});
