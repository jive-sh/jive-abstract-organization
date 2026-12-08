import { describe, expect, test } from "bun:test"
import { TaskSchema, Workflow } from "@jive-sh/workflow-platform"
import { Schema } from "effect"
import { machineCommand, machineGrants, planResource, workerNameOf, type WorkflowCounts } from "../app/compute/launcher-plan"
import { newWorkerSigningKey, signWorkerToken, workerJwksOf } from "../app/worker-access/organization-tokens"

const run = function* () {
  return { endState: "done" as const }
}
const mixed = Workflow.make({
  name: "mixed",
  task: TaskSchema.make({ fields: Schema.Struct({ n: Schema.Number }) }),
  endStates: ["done"],
  budgets: { agents: 1, cpu: 3 },
  resources: { machines: { provider: "compute", type: "worker" } },
  events: { arrive: { kind: "task" } },
  steps: (step) => ({
    build: step.code({ endStates: ["done"], access: { resources: ["machines"] }, run }),
    local: step.code({ endStates: ["done"], run }),
  }),
  lines: [
    { from: { event: "arrive" }, to: { step: "build" } },
    { from: { step: "build", endState: "done" }, to: { step: "local" } },
    { from: { step: "local", endState: "done" }, to: { end: "done" } },
  ],
})
const graph = mixed.graph
const counts = (input: { readonly intoBuild: number; readonly inBuild: number; readonly intoLocal?: number }): WorkflowCounts => ({
  lines: graph.lines.map((line) => ({
    line: line.id,
    tasks: "step" in line.to && line.to.step === "build" ? input.intoBuild : "step" in line.to && line.to.step === "local" ? input.intoLocal ?? 0 : 0,
  })),
  steps: [{ step: "build", tasks: input.inBuild }, { step: "local", tasks: 0 }],
  budgets: { agents: { inUse: 0, limit: 1 }, cpu: { inUse: 0, limit: 3 } },
})

describe("planResource", () => {
  test.each([
    { name: "starts a machine per queued task", intoBuild: 2, inBuild: 0, most: 5, live: 0, start: 2, removeAll: false },
    { name: "stops at the workflow's CPU budget for code steps", intoBuild: 9, inBuild: 0, most: 5, live: 0, start: 3, removeAll: false },
    { name: "stops at the organization's cap", intoBuild: 9, inBuild: 0, most: 1, live: 0, start: 1, removeAll: false },
    { name: "counts the machines it has", intoBuild: 9, inBuild: 1, most: 5, live: 2, start: 1, removeAll: false },
    { name: "starts none while tasks only run", intoBuild: 0, inBuild: 2, most: 5, live: 2, start: 0, removeAll: false },
    { name: "removes every machine once nothing is queued or running", intoBuild: 0, inBuild: 0, most: 5, live: 2, start: 0, removeAll: true },
  ])("$name", ({ intoBuild, inBuild, most, live, start, removeAll }) => {
    const plan = planResource({ graph, steps: ["build"], counts: counts({ intoBuild, inBuild }), most, live })
    expect({ start: plan.start, removeAll: plan.removeAll }).toEqual({ start, removeAll })
  })

  test("never counts tasks waiting for a step that runs elsewhere", () => {
    expect(planResource({ graph, steps: ["build"], counts: counts({ intoBuild: 0, inBuild: 0, intoLocal: 4 }), most: 5, live: 0 })).toMatchObject({ queued: 0, start: 0, removeAll: true })
  })
})

describe("machineGrants", () => {
  test("runs in the pool and on each machine, and keeps what the workflow's other bindings on the connection grant it", () => {
    expect(machineGrants({ pool: "pool", workers: ["pool/a"], bound: [{ resourceType: "volume", instance: "data", permission: "read" }] })).toEqual([
      { resourceType: "worker", instance: "pool", permission: "run" },
      { resourceType: "worker", instance: "pool/a", permission: "run" },
      { resourceType: "volume", instance: "data", permission: "read" },
    ])
  })
})

describe("workerNameOf", () => {
  test.each([
    { name: "a plain name", workflow: "Skill refinement", unique: "abc123", expected: "skill-refinement-abc123" },
    { name: "a long name", workflow: "a".repeat(60), unique: "u1", expected: `${"a".repeat(37)}-u1` },
    { name: "a name with nothing the connector takes", workflow: "___", unique: "u1", expected: "u1" },
  ])("spells $name as the compute connector takes it", ({ workflow, unique, expected }) => {
    const name = workerNameOf({ workflow, unique })
    expect(name).toBe(expected)
    expect(name).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/)
  })
})

describe("machineCommand", () => {
  test("installs the packages, then runs the platform's compute worker", () => {
    expect(machineCommand(["@jive-sh/workflow-platform@1.6.0", "effect@4.1.7"])).toEqual([
      "sh",
      "-c",
      `set -e; mkdir -p /work && cd /work; echo '{"private":true}' > package.json; bun add --no-progress @jive-sh/workflow-platform@1.6.0 effect@4.1.7 > /dev/null; exec bun node_modules/@jive-sh/workflow-platform/worker/compute-worker.ts`,
    ])
  })
  test.each([
    { name: "a spec a shell would read as more", packages: ["@jive-sh/workflow-platform@1.6.0", "x@1; rm -rf /"] },
    { name: "a spec with no version", packages: ["@jive-sh/workflow-platform@1.6.0", "effect"] },
    { name: "no platform", packages: ["effect@4.1.7"] },
  ])("refuses $name", ({ packages }) => {
    expect(() => machineCommand(packages)).toThrow()
  })
})

describe("a worker's token", () => {
  test("is an ES256 JWT for the worker's one workflow, until its deadline, that the published key verifies", async () => {
    const signingKey = await newWorkerSigningKey()
    const now = 1_800_000_000_000
    const token = await signWorkerToken({ issuer: "https://org.convex.site", signingKey, organization: "org", worker: "pool/w1", workflow: "flow", expiresAt: now + 3_600_000, now })
    const [header, payload, signature] = token.split(".") as [string, string, string]
    const json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString())
    expect(json(header)).toMatchObject({ alg: "ES256", typ: "JWT" })
    expect(json(payload)).toEqual({
      iss: "https://org.convex.site", aud: "jive-organization-worker:org", sub: "compute:pool/w1", iat: 1_800_000_000, exp: 1_800_003_600,
      organization: "org", purpose: "work", device: "compute:pool/w1", deviceName: "compute worker pool/w1", workflows: ["flow"],
    })
    const [published] = workerJwksOf(signingKey).keys
    expect(published).not.toHaveProperty("d")
    expect(published!["kid"]).toBe(json(header).kid)
    const key = await crypto.subtle.importKey("jwk", published as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    const verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(signature, "base64url"), new TextEncoder().encode(`${header}.${payload}`))
    expect(verified).toBe(true)
  })

  test("is never signed without the server's key, and the server with none publishes no key", async () => {
    await expect(signWorkerToken({ issuer: "https://org.convex.site", signingKey: undefined, organization: "org", worker: "pool/w1", workflow: "flow", expiresAt: 2, now: 1 })).rejects.toThrow("WORKER_SIGNING_KEY")
    expect(workerJwksOf(undefined)).toEqual({ keys: [] })
    expect(workerJwksOf("not json")).toEqual({ keys: [] })
  })
})
