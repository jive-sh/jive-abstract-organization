import { WITH_GITHUB } from "./github-pipeline"
import { describe, expect, test } from "bun:test"
import { getFunctionName } from "convex/server"
import { organizationAuthConfig } from "../app/auth-config"
import { organizationAudience, workerFunctions, workerOf, WORKER_ISSUER } from "../app/worker-access/index"

/** What a worker's token may claim, without a backend: the rest is `integration-worker`, which runs one. */
const valid = { issuer: WORKER_ISSUER, organization: "org", purpose: "work", device: "d1", deviceName: "laptop", workflows: ["flow"] }
const accept = (change: Record<string, unknown> = {}, purpose: "work" | "intake" = "work") => workerOf({ ...valid, ...change }, { organization: "org", purpose })

test("a token of this organization and purpose, for a device and its workflows, is a worker", () => {
  expect(accept()).toEqual({ issuedBy: "jive", device: "d1", deviceName: "laptop", workflows: ["flow"] })
  expect(accept({ purpose: "intake" }, "intake").device).toBe("d1")
})

test.each([
  { name: "another issuer", change: { issuer: "https://evil.test" } },
  { name: "another organization", change: { organization: "other" } },
  { name: "no organization", change: { organization: undefined } },
  { name: "another purpose", change: { purpose: "intake" } },
  { name: "a purpose added later", change: { purpose: "reader" } },
  { name: "no device", change: { device: undefined } },
  { name: "an empty device", change: { device: "" } },
  { name: "a device too long", change: { device: "x".repeat(201) } },
  { name: "no device name", change: { deviceName: undefined } },
  { name: "no workflows", change: { workflows: [] } },
  { name: "workflows that aren't a list", change: { workflows: "flow" } },
  { name: "a workflow that isn't a name", change: { workflows: [1] } },
  { name: "too many workflows", change: { workflows: Array.from({ length: 21 }, (_, i) => `flow${i}`) } },
])("$name is refused", ({ change }) => {
  expect(() => accept(change)).toThrow("This worker's token doesn't allow this.")
})

test("an identity of no one is refused", () => {
  expect(() => workerOf(null, { organization: "org", purpose: "work" })).toThrow("This worker's token doesn't allow this.")
})

test("a worker's token is trusted only from Jive's issuer, for this organization's audience, over ES256", () => {
  const providers = organizationAuthConfig({ organization: "org", installed: WITH_GITHUB, jive: { jwks: "https://keys.test/jwks.json" } }).providers
  expect(providers.filter(({ issuer, applicationID }) => issuer === WORKER_ISSUER && applicationID === "jive-organization:org")).toEqual([
    { type: "customJwt", issuer: "https://api.jive.sh", algorithm: "ES256", applicationID: "jive-organization:org", jwks: "https://keys.test/jwks.json" },
  ])
  expect(organizationAudience("org")).toBe("jive-organization:org")
})

test("a GitHub Actions job's token is no worker, whatever else it claims", () => {
  expect(() => accept({ issuer: "https://token.actions.githubusercontent.com" })).toThrow("This worker's token doesn't allow this.")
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

describe("a compute worker's token, which the organization's own server signs", () => {
  const own = "https://org-server.convex.site"
  const compute = { ...valid, issuer: own, device: "compute:checks/w1", deviceName: "compute worker checks/w1" }
  const accepting = (change: Record<string, unknown> = {}, purpose: "work" | "intake" = "work") => workerOf({ ...compute, ...change }, { organization: "org", purpose, ownIssuer: own })

  test("is a worker issued by the organization, for its one machine", () => {
    expect(accepting()).toEqual({ issuedBy: "organization", device: "compute:checks/w1", deviceName: "compute worker checks/w1", workflows: ["flow"] })
  })

  test.each([
    { name: "a device that is no compute worker", change: { device: "d1" }, purpose: "work" as const },
    { name: "the intake purpose", change: { purpose: "intake" }, purpose: "intake" as const },
  ])("refuses $name", ({ change, purpose }) => {
    expect(() => accepting(change, purpose)).toThrow("This worker's token doesn't allow this.")
  })

  test("is refused by a server that names no issuer of its own", () => {
    expect(() => workerOf(compute, { organization: "org", purpose: "work" })).toThrow("This worker's token doesn't allow this.")
  })

  test("is trusted only from the server's own issuer and keys, for the organization's worker audience, over ES256", () => {
    const providers = organizationAuthConfig({ organization: "org", installed: WITH_GITHUB, own: { issuer: own, jwks: `${own}/keys.json` } }).providers
    expect(providers.filter(({ issuer }) => issuer === own)).toEqual([
      { type: "customJwt", issuer: own, jwks: `${own}/keys.json`, algorithm: "ES256", applicationID: "jive-organization-worker:org" },
    ])
  })
})
