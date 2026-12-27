import { describe, expect, test } from "bun:test";
import { Array, Option } from "effect";
import { WORKER_PURPOSES, workerOf } from "../app/worker-access/claims";
import { managedWorkerIssuer, type ManagedWorkerAuthorization } from "../app/worker-access/managed-issuer";
import { newWorkerSigningKey, workerJwksOf } from "../app/worker-access/organization-tokens";

/** The tokens an organization's server gives its owner's own machines, on the word of an authority made here. */
const now = 1_800_000_000_000;
const organization = "jive-sh";
const issuer = "https://org.convex.site";
const workflows = { work: ["skillRefinement", "skillRefinementRetries"], intake: ["skillRefinement"] };
const authorization: ManagedWorkerAuthorization = {
  organization,
  account: "account",
  role: "owner",
  device: "device",
  deviceName: "Long-lived worker",
  deviceKeyFingerprint: "registered-key",
  expiresAt: now + 120_999,
};
const proof = { signature: "fixture-proof" };
const UNAVAILABLE = "Worker grant is unavailable.";
type Answer = Option.Option<ManagedWorkerAuthorization>;
const key = await newWorkerSigningKey();

/** An issuer whose authority gives these answers in turn, and the last one from then on. */
const issuerOf = (...answers: ReadonlyArray<() => Answer>) => {
  const asked: Array<unknown> = [];
  const input = {
    organization,
    issuer,
    workflows,
    now: () => now,
    findSigningKey: () => Option.some(key),
    authority: {
      findAuthorization: (request: unknown): Promise<Answer> => {
        const maybeAnswer = Option.orElse(Array.get(answers, asked.length), () => Array.last(answers));
        asked.push(request);
        return Promise.try(Option.getOrThrow(maybeAnswer));
      },
    },
  };
  return { asked, input, issue: managedWorkerIssuer(input) };
};
const says =
  (change: object = {}) =>
  (): Answer =>
    Option.some({ ...authorization, ...change });
const none = (): Answer => Option.none();

test.each([...WORKER_PURPOSES])(
  "a machine is given a token to %s that expires with its access, and that the organization's server takes for nothing else",
  async (purpose) => {
    const { asked, issue } = issuerOf(says());
    const { token, expiresAt } = await issue(purpose, proof);
    expect(asked).toEqual([
      { organization, purpose, proof },
      { organization, purpose, proof },
    ]);
    expect(expiresAt).toBe(now + 120_000);
    const [header = "", payload = "", signature = ""] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    expect(claims).toEqual({
      iss: issuer,
      aud: "jive-organization-worker:jive-sh",
      sub: "account",
      iat: now / 1000,
      exp: expiresAt / 1000,
      organization,
      purpose,
      device: "device",
      deviceName: "Long-lived worker",
      workerKind: "managed",
      workflows: workflows[purpose],
    });
    const published = Option.getOrThrow(Array.head(workerJwksOf(Option.some(key)).keys));
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "ES256",
      typ: "JWT",
      kid: Option.getOrThrow(Option.fromUndefinedOr(published["kid"])),
    });
    const publicKey = await crypto.subtle.importKey("jwk", published, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        publicKey,
        Buffer.from(signature, "base64url"),
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    ).toBe(true);
    const taken = (expected: typeof purpose) =>
      workerOf(Option.some({ ...claims, issuer }), { organization, purpose: expected, maybeOwnIssuer: Option.some(issuer) });
    expect(taken(purpose)).toEqual({ issuedBy: "organization", device: "device", deviceName: "Long-lived worker", workflows: workflows[purpose] });
    for (const other of WORKER_PURPOSES.filter((one) => one !== purpose)) expect(() => taken(other)).toThrow();
  },
);

test("a token lasts ten minutes at most", async () => {
  expect((await issuerOf(says({ expiresAt: now + 900_000 })).issue("work", proof)).expiresAt).toBe(now + 600_000);
});

describe("a machine is given no token", () => {
  test.each([
    { name: "without membership or a proof of its own", answer: none },
    {
      name: "when the authority fails",
      answer: () => {
        throw new Error("down");
      },
    },
    { name: "for another organization", answer: says({ organization: "other" }) },
    { name: "of a member who is no owner", answer: says({ role: "member" }) },
    { name: "for no account", answer: says({ account: "" }) },
    { name: "without a registered key", answer: says({ deviceKeyFingerprint: "" }) },
    { name: "as a compute worker", answer: says({ device: "compute:pool/worker" }) },
    { name: "without a device", answer: says({ device: "" }) },
    { name: "with a device too long", answer: says({ device: "x".repeat(201) }) },
    { name: "without a device's name", answer: says({ deviceName: "" }) },
    { name: "with a device's name too long", answer: says({ deviceName: "x".repeat(201) }) },
    { name: "once its access has expired", answer: says({ expiresAt: now }) },
    { name: "with less than a second left", answer: says({ expiresAt: now + 999 }) },
    { name: "without a deadline", answer: says({ expiresAt: Number.NaN }) },
    { name: "with a deadline that is no moment", answer: says({ expiresAt: Number.MAX_VALUE }) },
  ])("$name", async ({ answer }) => {
    const { asked, issue } = issuerOf(answer);
    await expect(issue("work", proof)).rejects.toThrow(UNAVAILABLE);
    expect(asked).toHaveLength(1);
  });

  test.each([
    { name: "its membership ended", after: none },
    { name: "its owner became a member", after: says({ role: "member" }) },
    { name: "its account changed", after: says({ account: "another" }) },
    { name: "it is of another organization", after: says({ organization: "other" }) },
    { name: "it was replaced", after: says({ device: "another" }) },
    { name: "it was renamed", after: says({ deviceName: "Another" }) },
    { name: "its key was replaced", after: says({ deviceKeyFingerprint: "replacement" }) },
    { name: "its access ends sooner than the token", after: says({ expiresAt: now + 119_999 }) },
    { name: "its access has no deadline", after: says({ expiresAt: Number.NaN }) },
    {
      name: "the authority fails",
      after: () => {
        throw new Error("down");
      },
    },
  ])("when $name while the token was signed", async ({ after }) => {
    const { asked, issue } = issuerOf(says(), after);
    await expect(issue("work", proof)).rejects.toThrow(UNAVAILABLE);
    expect(asked).toHaveLength(2);
  });

  test("when the authority's own record of it changed while the token was signed", async () => {
    const record = { ...authorization };
    let times = 0;
    const { issue } = issuerOf(() => {
      times += 1;
      if (times === 2) record.device = "another";
      return Option.some(record);
    });
    await expect(issue("work", proof)).rejects.toThrow(UNAVAILABLE);
  });

  test("when the token expired while it was signed", async () => {
    const { input } = issuerOf(says());
    const lasting = (ms: number) => {
      const times = [now, now + ms];
      return managedWorkerIssuer({ ...input, now: () => Option.getOrThrow(Option.fromUndefinedOr(times.shift())) })("work", proof);
    };
    await expect(lasting(120_000)).rejects.toThrow(UNAVAILABLE);
    expect((await lasting(119_999)).expiresAt).toBe(now + 120_000);
  });

  test("for a purpose or workflows that no worker has, and nobody is asked", async () => {
    const { asked, input } = issuerOf(says());
    for (const work of [[], [""], ["x".repeat(201)], Array.makeBy(21, (index) => `flow${index}`)]) {
      await expect(managedWorkerIssuer({ ...input, workflows: { ...workflows, work } })("work", proof)).rejects.toThrow(UNAVAILABLE);
    }
    await expect(Reflect.apply(managedWorkerIssuer(input), input, ["admin", proof])).rejects.toThrow(UNAVAILABLE);
    expect(asked).toEqual([]);
    const largest = Array.makeBy(20, (index) => `${index}`.padEnd(200, "x"));
    expect((await managedWorkerIssuer({ ...input, workflows: { ...workflows, work: largest } })("work", proof)).expiresAt).toBe(now + 120_000);
  });

  test("when the server has no key, or its key was replaced while the token was signed", async () => {
    const replacement = await newWorkerSigningKey();
    const { asked, input } = issuerOf(says());
    const withKeys = (...maybeKeys: ReadonlyArray<Option.Option<string>>) => {
      const left = [...maybeKeys];
      return managedWorkerIssuer({ ...input, findSigningKey: () => Option.flatten(Option.fromUndefinedOr(left.shift())) })("work", proof);
    };
    await expect(withKeys(Option.some(key), Option.some(replacement))).rejects.toThrow(UNAVAILABLE);
    await expect(withKeys(Option.some(key), Option.none())).rejects.toThrow(UNAVAILABLE);
    expect(asked).toHaveLength(4);
    await expect(withKeys(Option.none(), Option.none())).rejects.toThrow(UNAVAILABLE);
    await expect(withKeys(Option.some(""), Option.some(""))).rejects.toThrow(UNAVAILABLE);
    expect(asked).toHaveLength(6);
    expect((await withKeys(Option.some(key), Option.some(key))).expiresAt).toBe(now + 120_000);
  });
});
