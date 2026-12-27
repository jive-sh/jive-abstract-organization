import { afterEach, describe, expect, test } from "bun:test";
import { defineSchema, httpRouter } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Schema } from "effect";
import {
  findSigningKey,
  newWorkerSigningKey,
  ORGANIZATION_WORKER_JWKS_PATH,
  organizationWorkerJwks,
  signWorkerToken,
  WORKER_SIGNING_KEY_VARIABLE,
  workerJwksOf,
} from "../app/worker-access/organization-tokens";
import { headersOf } from "./callers";

/** The tokens an organization's own server signs, and the key it publishes for them. */
const Claims = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
/** A token's header and claims, once the published key has verified its signature. */
const verified = async (token: string, signingKey: string) => {
  const [header = "", payload = "", signature = ""] = token.split(".");
  const published = Option.getOrThrow(Array.head(workerJwksOf(Option.some(signingKey)).keys));
  const key = await crypto.subtle.importKey("jwk", published, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const isSigned = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    Buffer.from(signature, "base64url"),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  if (!isSigned) throw new Error("the published key doesn't verify the token");
  const read = (part: string) => Schema.decodeUnknownSync(Claims)(Buffer.from(part, "base64url").toString());
  return { header: read(header), claims: read(payload), published };
};

const now = 1_800_000_000_000;
const claims = { issuer: "https://org.convex.site", organization: "org", worker: "pool/w1", workflow: "flow", expiresAt: now + 3_600_000, now };

test("a compute worker's token is an ES256 JWT for its one workflow, until its deadline, that the published key verifies", async () => {
  const signingKey = await newWorkerSigningKey();
  const { header, claims: signed, published } = await verified(await signWorkerToken({ ...claims, maybeSigningKey: Option.some(signingKey) }), signingKey);
  expect(header).toEqual({ alg: "ES256", typ: "JWT", kid: Option.getOrThrow(Option.fromUndefinedOr(published["kid"])) });
  expect(signed).toEqual({
    iss: "https://org.convex.site",
    aud: "jive-organization-worker:org",
    sub: "compute:pool/w1",
    iat: 1_800_000_000,
    exp: 1_800_003_600,
    organization: "org",
    purpose: "work",
    device: "compute:pool/w1",
    deviceName: "compute worker pool/w1",
    workflows: ["flow"],
  });
});

describe("the server's key", () => {
  test("is published without its private half, under an id of its own", async () => {
    const first = workerJwksOf(Option.some(await newWorkerSigningKey())).keys;
    expect(first).toEqual([
      { kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String), kid: expect.stringMatching(/^worker-.{16}$/), alg: "ES256", use: "sig" },
    ]);
    expect(workerJwksOf(Option.some(await newWorkerSigningKey())).keys).not.toEqual(first);
  });

  const key = { kty: "EC", crv: "P-256", x: "a", y: "b", d: "c" };
  test.each([
    { name: "there is none", maybeSigningKey: Option.none() },
    { name: "it is empty", maybeSigningKey: Option.some("") },
    { name: "it is no JSON", maybeSigningKey: Option.some("not json") },
    { name: "it is null", maybeSigningKey: Option.some("null") },
    ...[
      { ...key, kty: "RSA" },
      { ...key, crv: "P-384" },
      { ...key, x: 1 },
      { ...key, y: 1 },
      { ...key, d: 1 },
    ].map((wrong) => ({ name: `it is ${JSON.stringify(wrong)}`, maybeSigningKey: Option.some(JSON.stringify(wrong)) })),
  ])("signs and publishes nothing when $name", async ({ maybeSigningKey }) => {
    expect(workerJwksOf(maybeSigningKey)).toEqual({ keys: [] });
    await expect(signWorkerToken({ ...claims, maybeSigningKey })).rejects.toThrow("the server has no WORKER_SIGNING_KEY; its deploy makes one");
  });

  afterEach(() => {
    Reflect.deleteProperty(process.env, WORKER_SIGNING_KEY_VARIABLE);
  });
  test("is served from the server's own setting, for five minutes at a time", async () => {
    const router = httpRouter();
    router.route({ path: ORGANIZATION_WORKER_JWKS_PATH, method: "GET", handler: organizationWorkerJwks });
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/http.ts": () => Promise.resolve({ default: router }),
    });
    expect(findSigningKey()).toEqual(Option.none());
    expect(await (await app.fetch(ORGANIZATION_WORKER_JWKS_PATH, {})).json()).toEqual({ keys: [] });
    const signingKey = await newWorkerSigningKey();
    process.env[WORKER_SIGNING_KEY_VARIABLE] = signingKey;
    const served = await app.fetch(ORGANIZATION_WORKER_JWKS_PATH, {});
    expect([served.status, ...headersOf(served, "content-type", "cache-control")]).toEqual([200, "application/json", "public, max-age=300"]);
    expect(await served.json()).toEqual(workerJwksOf(Option.some(signingKey)));
  });
});
