import { WITH_GITHUB } from "./github-pipeline";
import { describe, expect, test } from "bun:test";
import { Option, Struct } from "effect";
import { organizationAuthConfigWithKeys, publishedKeys } from "../app/auth-config";
import { organizationAudience, workerOf, type WorkerPurpose } from "../app/worker-access/index";

/** What an organization-signed compute worker's JWT may claim. Local workers authenticate via `syncedSessions`. */
const REFUSED = "This worker's credential doesn't allow this.";
const own = "https://org-server.convex.site";
const compute = {
  issuer: own,
  organization: "org",
  purpose: "work",
  device: "compute:checks/w1",
  deviceName: "compute worker checks/w1",
  workflows: ["flow"],
};
const accepting = (claims: Readonly<Record<string, unknown>>, purpose: WorkerPurpose = "work") =>
  workerOf(Option.some(claims), { organization: "org", purpose, maybeOwnIssuer: Option.some(own) });

test("an identity of no one is refused", () => {
  expect(() => workerOf(Option.none(), { organization: "org", purpose: "work", maybeOwnIssuer: Option.some(own) })).toThrow(REFUSED);
});

test("legacy Jive central worker JWTs and GitHub Actions job JWTs are refused by workerOf", () => {
  expect(() =>
    accepting({ ...compute, issuer: "https://api.jive.sh", device: "d1", deviceName: "laptop" }),
  ).toThrow(REFUSED);
  expect(() =>
    accepting({ ...compute, issuer: "https://token.actions.githubusercontent.com" }),
  ).toThrow(REFUSED);
  expect(organizationAudience("org")).toBe("jive-organization:org");
});

describe("a token the organization's own server signs", () => {
  test("names one compute worker for work", () => {
    expect(accepting(compute)).toEqual({
      issuedBy: "organization",
      device: "compute:checks/w1",
      deviceName: "compute worker checks/w1",
      workflows: ["flow"],
      maybeAccount: Option.none(),
    });
    const largest = { ...compute, device: "compute:" + "x".repeat(192), deviceName: "x".repeat(200), workflows: Array.from({ length: 20 }, (_, i) => `flow${i}`) };
    expect(accepting(largest)).toMatchObject({ workflows: largest.workflows });
  });

  test.each([
    { name: "a device that is no compute worker", claims: { ...compute, device: "d1" }, purpose: "work" as const },
    { name: "a managed worker JWT (retired)", claims: { ...compute, device: "d1", workerKind: "managed" }, purpose: "work" as const },
    { name: "a compute worker that claims to be managed", claims: { ...compute, workerKind: "managed" }, purpose: "work" as const },
    { name: "the intake purpose for a compute worker", claims: { ...compute, purpose: "intake" }, purpose: "intake" as const },
    { name: "another organization", claims: { ...compute, organization: "other" }, purpose: "work" as const },
    { name: "another issuer", claims: { ...compute, issuer: "https://other-server.convex.site" }, purpose: "work" as const },
    { name: "no workflows", claims: { ...compute, workflows: [] }, purpose: "work" as const },
    { name: "too many workflows", claims: { ...compute, workflows: Array.from({ length: 21 }, (_, i) => `flow${i}`) }, purpose: "work" as const },
  ])("refuses $name", ({ claims, purpose }) => {
    expect(() => accepting(claims, purpose)).toThrow(REFUSED);
  });

  test("is refused by a server that names no issuer of its own", () => {
    expect(() => workerOf(Option.some(compute), { organization: "org", purpose: "work", maybeOwnIssuer: Option.none() })).toThrow(REFUSED);
    expect(() => workerOf(Option.some(Struct.omit(compute, ["issuer"])), { organization: "org", purpose: "work", maybeOwnIssuer: Option.none() })).toThrow(REFUSED);
  });

  test("is trusted only from the server's own issuer and keys, for the organization's worker audience, over ES256", () => {
    const providers = organizationAuthConfigWithKeys({
      ...publishedKeys(),
      organization: "org",
      installed: WITH_GITHUB,
      maybeOwn: Option.some({ issuer: own, jwks: `${own}/keys.json` }),
    }).providers;
    expect(providers.filter(({ issuer }) => issuer === own)).toEqual([
      { type: "customJwt", issuer: own, jwks: `${own}/keys.json`, algorithm: "ES256", applicationID: "jive-organization-worker:org" },
    ]);
  });
});
