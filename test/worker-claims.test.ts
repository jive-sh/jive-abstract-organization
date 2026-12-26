import { WITH_GITHUB } from "./github-pipeline"
import { describe, expect, test } from "bun:test"
import { getFunctionName } from "convex/server"
import { Option, Struct } from "effect"
import { organizationAuthConfigWithKeys, publishedKeys } from "../app/auth-config"
import { organizationAudience, workerFunctions, workerOf, WORKER_ISSUER, type WorkerPurpose } from "../app/worker-access/index"

/** What a worker's token may claim, without a backend: the rest is `integration-worker`, which runs one. */
const REFUSED = "This worker's token doesn't allow this."
const valid = { issuer: WORKER_ISSUER, organization: "org", purpose: "work", device: "d1", deviceName: "laptop", workflows: ["flow"] }
const accept = (claims: Readonly<Record<string, unknown>>, purpose: WorkerPurpose = "work") =>
  workerOf(Option.some(claims), { organization: "org", purpose, maybeOwnIssuer: Option.none() })

test("a token of this organization and purpose, for a device and its workflows, is a worker", () => {
  expect(accept(valid)).toEqual({ issuedBy: "jive", device: "d1", deviceName: "laptop", workflows: ["flow"] })
  expect(accept({ ...valid, purpose: "intake" }, "intake").device).toBe("d1")
  const largest = { ...valid, device: "x".repeat(200), deviceName: "x".repeat(200), workflows: Array.from({ length: 20 }, (_, index) => `flow${index}`) }
  expect(accept(largest)).toMatchObject({ workflows: largest.workflows })
})

test.each([
  { name: "another issuer", claims: { ...valid, issuer: "https://evil.test" } },
  { name: "no issuer", claims: Struct.omit(valid, ["issuer"]) },
  { name: "another organization", claims: { ...valid, organization: "other" } },
  { name: "no organization", claims: Struct.omit(valid, ["organization"]) },
  { name: "another purpose", claims: { ...valid, purpose: "intake" } },
  { name: "a purpose added later", claims: { ...valid, purpose: "reader" } },
  { name: "no device", claims: Struct.omit(valid, ["device"]) },
  { name: "an empty device", claims: { ...valid, device: "" } },
  { name: "a device too long", claims: { ...valid, device: "x".repeat(201) } },
  { name: "no device name", claims: Struct.omit(valid, ["deviceName"]) },
  { name: "an empty device name", claims: { ...valid, deviceName: "" } },
  { name: "a device name too long", claims: { ...valid, deviceName: "x".repeat(201) } },
  { name: "no workflows", claims: { ...valid, workflows: [] } },
  { name: "workflows that aren't a list", claims: { ...valid, workflows: "flow" } },
  { name: "a workflow that isn't a name", claims: { ...valid, workflows: [1] } },
  { name: "a workflow with an empty name", claims: { ...valid, workflows: ["flow", ""] } },
  { name: "a workflow name too long", claims: { ...valid, workflows: ["x".repeat(201)] } },
  { name: "too many workflows", claims: { ...valid, workflows: Array.from({ length: 21 }, (_, index) => `flow${index}`) } },
])("$name is refused", ({ claims }) => {
  expect(() => accept(claims)).toThrow(REFUSED)
})

test("an identity of no one is refused", () => {
  expect(() => workerOf(Option.none(), { organization: "org", purpose: "work", maybeOwnIssuer: Option.none() })).toThrow(REFUSED)
})

test("a worker's token is trusted only from Jive's issuer, for this organization's audience, over ES256", () => {
  const providers = organizationAuthConfigWithKeys({ ...publishedKeys(), organization: "org", installed: WITH_GITHUB, jiveJwks: "https://keys.test/jwks.json" }).providers
  expect(providers.filter(({ issuer, applicationID }) => issuer === WORKER_ISSUER && applicationID === "jive-organization:org")).toEqual([
    { type: "customJwt", issuer: "https://api.jive.sh", algorithm: "ES256", applicationID: "jive-organization:org", jwks: "https://keys.test/jwks.json" },
  ])
  expect(organizationAudience("org")).toBe("jive-organization:org")
})

test("a GitHub Actions job's token is no worker, whatever else it claims", () => {
  expect(() => accept({ ...valid, issuer: "https://token.actions.githubusercontent.com" })).toThrow(REFUSED)
})

test("the worker functions' internal references name this module, so no client can be pointed elsewhere", () => {
  const functions = workerFunctions({
    organization: "org", module: "workers",
    workflows: {} as never, feedback: { workflow: "flow", textFile: "item.md", earlierTriesFile: "earlier-tries.md", fieldsOf: () => ({}) },
  })
  const names = Object.values(functions.references).map((r: any) => getFunctionName(r as never))
  expect(names.sort()).toEqual(["workers:fileAllowed", "workers:forgetFile", "workers:recordFeedback", "workers:recordFile", "workers:runAllowed"])
  for (const name of ["take", "complete", "fail", "heartbeat", "findTasks", "budgets"] as const) expect((functions[name] as any).isPublic).toBe(true)
  for (const name of ["runAllowed", "fileAllowed", "recordFile", "recordFeedback", "forgetFile"] as const) expect((functions[name] as any).isInternal).toBe(true)
})

describe("a token the organization's own server signs", () => {
  const own = "https://org-server.convex.site"
  const compute = { ...valid, issuer: own, device: "compute:checks/w1", deviceName: "compute worker checks/w1" }
  const managed = { ...valid, issuer: own, workerKind: "managed" }
  const accepting = (claims: Readonly<Record<string, unknown>>, purpose: WorkerPurpose = "work") =>
    workerOf(Option.some(claims), { organization: "org", purpose, maybeOwnIssuer: Option.some(own) })

  test("names one compute worker, or a machine of a managed worker", () => {
    expect(accepting(compute)).toEqual({ issuedBy: "organization", device: "compute:checks/w1", deviceName: "compute worker checks/w1", workflows: ["flow"] })
    expect(accepting(managed)).toEqual({ issuedBy: "organization", device: "d1", deviceName: "laptop", workflows: ["flow"] })
    expect(accepting({ ...managed, purpose: "intake" }, "intake").issuedBy).toBe("organization")
  })

  test.each([
    { name: "a device that is no compute worker", claims: { ...compute, device: "d1" }, purpose: "work" as const },
    { name: "a device of another kind of worker", claims: { ...managed, workerKind: "other" }, purpose: "work" as const },
    { name: "a compute worker that claims to be managed", claims: { ...compute, workerKind: "managed" }, purpose: "work" as const },
    { name: "the intake purpose for a compute worker", claims: { ...compute, purpose: "intake" }, purpose: "intake" as const },
    { name: "another organization", claims: { ...compute, organization: "other" }, purpose: "work" as const },
    { name: "another issuer", claims: { ...compute, issuer: "https://other-server.convex.site" }, purpose: "work" as const },
  ])("refuses $name", ({ claims, purpose }) => {
    expect(() => accepting(claims, purpose)).toThrow(REFUSED)
  })

  test("is refused by a server that names no issuer of its own", () => {
    expect(() => accept(compute)).toThrow(REFUSED)
    // A token with no issuer isn't taken for that server's own either.
    expect(() => accept(Struct.omit(compute, ["issuer"]))).toThrow(REFUSED)
  })

  test("is trusted only from the server's own issuer and keys, for the organization's worker audience, over ES256", () => {
    const providers = organizationAuthConfigWithKeys({ ...publishedKeys(), organization: "org", installed: WITH_GITHUB, maybeOwn: Option.some({ issuer: own, jwks: `${own}/keys.json` }) }).providers
    expect(providers.filter(({ issuer }) => issuer === own)).toEqual([
      { type: "customJwt", issuer: own, jwks: `${own}/keys.json`, algorithm: "ES256", applicationID: "jive-organization-worker:org" },
    ])
  })
})
