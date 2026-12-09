import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"

/**
 * What a worker's token opens, on a real Convex backend, local and anonymous, on ports of its own. The tokens are made
 * here with a key pair of this run's own, so nothing but this test can make one the backend trusts. Run by hand with
 * `bun test ./integration-worker`: this package's pipeline runs no backend.
 */
setDefaultTimeout(180_000)
const directory = import.meta.dir
const home = resolve(directory, "../.home-worker")
const url = "http://127.0.0.1:3262"
const site = "http://127.0.0.1:3263"
const environment = {
  PATH: process.env.PATH ?? "", HOME: home, TMPDIR: resolve(home, "tmp"), CONVEX_TMPDIR: resolve(home, "tmp"), CONVEX_AGENT_MODE: "anonymous",
}
const convex = resolve(directory, "../node_modules/.bin/convex")
let backend: ReturnType<typeof Bun.spawn> | undefined
let adminKey = ""
let keys: { readonly own: JsonWebKey; readonly other: JsonWebKey }

beforeAll(async () => {
  // A backend keeps its data between runs, so each run starts from none: the same item would otherwise already be there.
  rmSync(resolve(directory, ".convex"), { recursive: true, force: true })
  mkdirSync(resolve(home, "tmp"), { recursive: true })
  const logPath = resolve(home, `worker-${Date.now()}.log`)
  writeFileSync(logPath, "")
  const log = Bun.file(logPath)
  await Bun.spawn(["bun", "run", "keys.ts"], { cwd: directory }).exited
  keys = (await Bun.file(resolve(directory, ".keys.json")).json()) as typeof keys
  backend = Bun.spawn([convex, "dev", "--local-cloud-port", "3262", "--local-site-port", "3263", "--typecheck", "disable", "--tail-logs", "disable"], {
    cwd: directory, env: environment, stdout: log, stderr: log,
  })
  const config = resolve(directory, ".convex/local/default/config.json")
  for (let tries = 0; tries < 80; tries += 1) {
    if ((await Bun.file(logPath).text().catch(() => "")).includes("Convex functions ready")) break
    await Bun.sleep(2_000)
  }
  expect(await Bun.file(logPath).text()).toContain("Convex functions ready")
  expect(existsSync(config)).toBe(true)
  adminKey = ((await Bun.file(config).json()) as { adminKey: string }).adminKey
})

afterAll(async () => {
  backend?.kill("SIGINT")
  await backend?.exited
})

const encode = (value: string | Uint8Array) => Buffer.from(value).toString("base64url")
const sign = async (claims: Record<string, unknown>, jwk: JsonWebKey, kid = "test-1") => {
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
  const body = `${encode(JSON.stringify({ alg: "ES256", typ: "JWT", kid }))}.${encode(JSON.stringify(claims))}`
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(body)))
  return `${body}.${encode(signature)}`
}
const now = () => Math.floor(Date.now() / 1000)
const claims = (change: Record<string, unknown> = {}) => ({
  iss: "https://api.jive.sh", aud: "jive-organization:fixture", sub: "account1", organization: "fixture", device: "device-1", deviceName: "testbox",
  purpose: "work", workflows: ["skillRefinement"], iat: now(), exp: now() + 600, ...change,
})
const tokenOf = (change: Record<string, unknown> = {}) => sign(claims(change), keys.own)

type Client = { mutation(name: string, args: Record<string, unknown>): Promise<any>; query(name: string, args: Record<string, unknown>): Promise<any> }
const as = async (token: string | null): Promise<Client> => {
  const client = new ConvexHttpClient(url)
  if (token !== null) client.setAuth(token)
  return {
    mutation: (name, args) => client.mutation(makeFunctionReference<"mutation">(`workers:${name}`), args),
    query: (name, args) => client.query(makeFunctionReference<"query">(`workers:${name}`), args),
  }
}
const withKey = () => {
  const client = new ConvexHttpClient(url)
  ;(client as unknown as { setAdminAuth(key: string): void }).setAdminAuth(adminKey)
  return client
}
const refusal = async (call: Promise<unknown>): Promise<string> => {
  try {
    await call
  } catch (e) {
    return String((e as { readonly message: string }).message)
  }
  return "answered"
}
/** Each worker call, with the arguments it takes. */
const calls: ReadonlyArray<{ readonly name: string; readonly kind: "mutation" | "query"; readonly args: Record<string, unknown> }> = [
  { name: "take", kind: "mutation", args: { steps: [{ workflow: "skillRefinement", step: "reader" }], leaseMs: 60_000 } },
  { name: "complete", kind: "mutation", args: { workflow: "skillRefinement", run: "r", endState: "done" } },
  { name: "fail", kind: "mutation", args: { workflow: "skillRefinement", run: "r", error: "e" } },
  { name: "heartbeat", kind: "mutation", args: { workflow: "skillRefinement", run: "r", leaseMs: 60_000 } },
  { name: "findTasks", kind: "query", args: { workflow: "skillRefinement", run: "r", in: "skillRefinement", limit: 1 } },
  { name: "budgets", kind: "query", args: {} },
]
const call = async (client: Client, c: (typeof calls)[number], args = c.args) => (c.kind === "mutation" ? client.mutation(c.name, args) : client.query(c.name, args))

const takeRun = async (device: string, step = "reader"): Promise<{ run: string; task: { id: string } }> => (await as(await tokenOf({ device }))).mutation("take", { steps: [{ workflow: "skillRefinement", step }], leaseMs: 60_000 })

test("no token, a wrong audience, a wrong issuer, an expired token and one signed by another key are refused everywhere", async () => {
  const bad: ReadonlyArray<readonly [string, string | null]> = [
    ["no token", null],
    ["another organization's audience", await tokenOf({ aud: "jive-organization:other" })],
    ["another issuer", await tokenOf({ iss: "https://evil.test" })],
    ["an expired token", await tokenOf({ iat: now() - 1200, exp: now() - 600 })],
    ["another key", await sign(claims(), keys.other)],
  ]
  for (const [name, token] of bad) {
    const client = await as(token)
    for (const c of calls) expect([name, c.name, await refusal(call(client, c))]).not.toEqual([name, c.name, "answered"])
  }
})

test("a token of another purpose, of another organization's claim, of another workflow or without a device opens nothing", async () => {
  const bad: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["the intake purpose", { purpose: "intake" }],
    ["a purpose Jive adds later", { purpose: "reader" }],
    ["no purpose", { purpose: undefined }],
    ["another organization in the claim", { organization: "other" }],
    ["no device", { device: undefined }],
    ["an empty device", { device: "" }],
    ["another workflow", { workflows: ["otherFlow"] }],
    ["no workflows", { workflows: [] }],
    ["workflows that aren't a list", { workflows: "skillRefinement" }],
  ]
  for (const [name, change] of bad) {
    const client = await as(await tokenOf(change))
    for (const c of calls) {
      if (name === "another workflow" && c.name === "budgets") continue
      expect([name, c.name, await refusal(call(client, c))]).not.toEqual([name, c.name, "answered"])
    }
  }
})

test("a work token takes a task under its device's own name, whatever the caller asks", async () => {
  const client = await as(await tokenOf({ device: "device-take" }))
  const taken = await client.mutation("take", { steps: [{ workflow: "skillRefinement", step: "reader" }], leaseMs: 60_000, worker: "someone-else" }).catch(async () =>
    client.mutation("take", { steps: [{ workflow: "skillRefinement", step: "reader" }], leaseMs: 60_000 }))
  expect(taken.workflow).toBe("skillRefinement")
  const seen = (await withKey().query(makeFunctionReference<"query">("probe:calls") as any, {})) as ReadonlyArray<{ name: string; args: { worker?: string } }>
  expect(seen.filter((c) => c.name === "take").map((c) => c.args.worker)).toContain("device-take")
  expect(seen.every((c) => c.name !== "take" || c.args.worker !== "someone-else")).toBe(true)
})

test("a run belongs to the device that took it: another device, with its own valid token, is refused", async () => {
  const mine = await takeRun("device-a")
  const other = await as(await tokenOf({ device: "device-b" }))
  for (const c of [
    { name: "complete", args: { workflow: "skillRefinement", run: mine.run, endState: "done" } },
    { name: "fail", args: { workflow: "skillRefinement", run: mine.run, error: "e" } },
    { name: "heartbeat", args: { workflow: "skillRefinement", run: mine.run, leaseMs: 60_000 } },
  ]) expect(await refusal(other.mutation(c.name, c.args))).toContain("isn't this device's")
  expect(await refusal(other.query("findTasks", { workflow: "skillRefinement", run: mine.run, in: "skillRefinement", limit: 1 }))).toContain("isn't this device's")
  // Its own device may.
  const own = await as(await tokenOf({ device: "device-a" }))
  expect(await own.mutation("heartbeat", { workflow: "skillRefinement", run: mine.run, leaseMs: 60_000 })).toBeNull()
  expect(await own.mutation("complete", { workflow: "skillRefinement", run: mine.run, endState: "done" })).toBeNull()
})

test("a resource call is made as the run's own workflow and step, and only by the device that took the run", async () => {
  const mine = await takeRun("device-resource")
  const action = (token: string | null, args: Record<string, unknown>) => {
    const client = new ConvexHttpClient(url)
    if (token !== null) client.setAuth(token)
    return client.action(makeFunctionReference<"action">("workers:resourceCall"), args)
  }
  const args = { run: mine.run, resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } }
  expect(await action(await tokenOf({ device: "device-resource" }), args)).toEqual({
    status: "found",
    asked: { run: mine.run, workflow: "skillRefinement", step: "reader", resource: "source", module: "repositories", function: "get", args: { id: "jive-sh/docs" } },
  })
  expect(await refusal(action(await tokenOf({ device: "device-other" }), args))).toContain("isn't this device's")
  expect(await refusal(action(await tokenOf({ device: "device-resource", purpose: "intake" }), args))).not.toBe("answered")
  expect(await refusal(action(null, args))).not.toBe("answered")
})

test("a run nobody took through these functions is refused, even by a valid token", async () => {
  const client = await as(await tokenOf())
  expect(await refusal(client.mutation("heartbeat", { workflow: "skillRefinement", run: "r-unknown", leaseMs: 60_000 }))).toContain("isn't this device's")
})

test("a run's workflow must be the one named, and the other workflows a call names must be the token's", async () => {
  const mine = await takeRun("device-c")
  const client = await as(await tokenOf({ device: "device-c" }))
  expect(await refusal(client.mutation("complete", { workflow: "secretFlow", run: mine.run, endState: "done" }))).not.toBe("answered")
  expect(await refusal(client.mutation("complete", { workflow: "skillRefinement", run: mine.run, endState: "done", others: [{ workflow: "secretFlow", task: "t", note: "n" }] }))).not.toBe("answered")
  expect(await refusal(client.mutation("complete", { workflow: "skillRefinement", run: mine.run, endState: "done", others: [{ task: "t", note: "n" }] }))).not.toBe("answered")
  expect(await refusal(client.query("findTasks", { workflow: "skillRefinement", run: mine.run, in: "secretFlow", limit: 1 }))).not.toBe("answered")
  // The budgets of workflows the token doesn't name aren't shown.
  expect((await client.query("budgets", {})).map((row: { workflow: string }) => row.workflow)).toEqual(["skillRefinement"])
})

const files = async (path: string, init: RequestInit & { readonly token: string | null }) => fetch(`${site}${path}`, { ...init, redirect: "error", headers: { ...(init.headers ?? {}), ...(init.token === null ? {} : { authorization: `Bearer ${init.token}` }) } })

test("a stored file is read only through a run of its task, by its device, and no answer carries an address", async () => {
  const mine = await takeRun("device-d")
  const token = await tokenOf({ device: "device-d" })
  const stored = await files(`/worker/files?run=${mine.run}&name=draft.json`, { method: "POST", body: "the draft", token })
  expect(stored.status).toBe(200)
  const { ref, name } = (await stored.json()) as { ref: string; name: string }
  expect(name).toBe("draft.json")
  expect(Object.values(await (await files(`/worker/files?run=${mine.run}&name=draft2.json`, { method: "POST", body: "the second", token })).json()).every((v) => !String(v).startsWith("http"))).toBe(true)
  const read = await files(`/worker/files?run=${mine.run}&ref=${ref}`, { token })
  expect(await read.text()).toBe("the draft")
  // No token, another device, a run of another task, and the same device's other run are each refused.
  const other = await takeRun("device-e", "lonely")
  const sameDeviceOther = await takeRun("device-d")
  for (const [who, run, tok] of [
    ["no token", mine.run, null],
    ["another device", mine.run, await tokenOf({ device: "device-e" })],
    ["another device's own run", other.run, await tokenOf({ device: "device-e" })],
    ["the intake purpose", mine.run, await tokenOf({ device: "device-d", purpose: "intake" })],
    ["another organization", mine.run, await tokenOf({ device: "device-d", aud: "jive-organization:other" })],
    ["an unknown run", "r-unknown", await tokenOf({ device: "device-d" })],
  ] as const) expect([who, (await files(`/worker/files?run=${run}&ref=${ref}`, { token: tok })).status]).toEqual([who, 403])
  // A run of the step whose access lists the workflow may read other tasks' files; a step that lists none may not.
  expect((await files(`/worker/files?run=${sameDeviceOther.run}&ref=${ref}`, { token: await tokenOf({ device: "device-d" }) })).status).toBe(200)
  const lonely = await takeRun("device-d", "lonely")
  expect((await files(`/worker/files?run=${lonely.run}&ref=${ref}`, { token: await tokenOf({ device: "device-d" }) })).status).toBe(403)
})

test("a run reports only files stored for its own task", async () => {
  const mine = await takeRun("device-f")
  const other = await takeRun("device-f")
  const token = await tokenOf({ device: "device-f" })
  const { ref } = (await (await files(`/worker/files?run=${other.run}&name=a`, { method: "POST", body: "x", token })).json()) as { ref: string }
  const client = await as(token)
  expect(await refusal(client.mutation("complete", { workflow: "skillRefinement", run: mine.run, endState: "done", files: [{ name: "a", ref }] }))).toContain("wasn't stored for its task")
  expect(await client.mutation("complete", { workflow: "skillRefinement", run: other.run, endState: "done", files: [{ name: "a", ref }] })).toBeNull()
})

const feedback = async (body: unknown, change: Record<string, unknown> = {}, token?: string | null) =>
  files("/worker/feedback", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, token: token === undefined ? await tokenOf({ purpose: "intake", ...change }) : token })

test("feedback is added once by an intake token: the same item and text again is the same task, other content is refused", async () => {
  const item = "2026-11-30T10-00-00-first"
  const first = await feedback({ item, text: "his words" }, { device: "device-g" })
  expect(first.status).toBe(200)
  const { task, added } = (await first.json()) as { task: string; added: boolean }
  expect(added).toBe(true)
  const again = await feedback({ item, text: "his words" }, { device: "device-g" })
  expect(await again.json()).toEqual({ task, added: false })
  expect((await feedback({ item, text: "someone else's words" }, { device: "device-g" })).status).toBe(409)
  // Another machine's item of the same name is its own.
  expect(((await (await feedback({ item, text: "other" }, { device: "device-h" })).json()) as { added: boolean }).added).toBe(true)
  // The task carries the item's fields and text file.
  const seen = (await withKey().query(makeFunctionReference<"query">("probe:calls") as any, {})) as ReadonlyArray<{ name: string; args: { workflow?: string; fields?: Record<string, unknown>; files?: ReadonlyArray<{ name: string }> } }>
  const created = seen.filter((c) => c.name === "createTask")
  expect(created[0]!.args).toMatchObject({ workflow: "skillRefinement", fields: { item, machine: "testbox", earlierTries: false } })
  expect(created[0]!.args.files!.map((f) => f.name)).toEqual(["item.md"])
})

test("an imported item keeps its earlier tries as a file of its own", async () => {
  const added = await feedback({ item: "2026-11-20T07-12-20-imported", text: "his words", earlierTries: "after 2 drafts, no candidate wins" }, { device: "device-i" })
  expect(((await added.json()) as { added: boolean }).added).toBe(true)
  const seen = (await withKey().query(makeFunctionReference<"query">("probe:calls") as any, {})) as ReadonlyArray<{ name: string; args: { files?: ReadonlyArray<{ name: string }>; fields?: { earlierTries?: boolean } } }>
  const created = seen.filter((c) => c.name === "createTask").at(-1)!
  expect(created.args.fields).toMatchObject({ earlierTries: true })
  expect(created.args.files!.map((f) => f.name)).toEqual(["item.md", "earlier-tries.md"])
})

test("feedback that isn't well formed, too large, or from a work, reader or foreign token is refused", async () => {
  expect((await feedback({ item: "2026-11-30T10-00-00-x", text: "x" }, { purpose: "work" })).status).toBe(403)
  expect((await feedback({ item: "2026-11-30T10-00-00-x", text: "x" }, { purpose: "reader" })).status).toBe(403)
  expect((await feedback({ item: "2026-11-30T10-00-00-x", text: "x" }, {}, null)).status).toBe(403)
  expect((await feedback({ item: "2026-11-30T10-00-00-x", text: "x" }, { aud: "jive-organization:other" })).status).toBe(403)
  expect((await feedback({ item: "2026-11-30T10-00-00-x", text: "x" }, { workflows: ["otherFlow"] })).status).toBe(403)
  expect((await feedback({ item: "../../x", text: "x" })).status).toBe(403)
  expect((await feedback({ text: "x" })).status).toBe(400)
  expect((await feedback({ item: "2026-11-30T10-00-00-x" })).status).toBe(400)
  expect((await feedback("not an object")).status).toBe(400)
  expect((await feedback({ item: "2026-11-30T10-00-00-big", text: "x".repeat(150_000) })).status).toBe(413)
})

test("the functions a token can't reach stay internal: nothing public but the list, and the key alone opens the rest", async () => {
  const publics = ["take", "complete", "fail", "heartbeat", "findTasks", "budgets"]
  const internals = ["runAllowed", "fileAllowed", "recordFile", "recordFeedback", "forgetFile"]
  for (const name of internals) {
    const client = await as(await tokenOf())
    expect(await refusal(client.mutation(name, {}))).toContain("Could not find public function")
    expect(await refusal(client.query(name, {}))).toContain("Could not find public function")
  }
  expect(publics.length).toBe(6)
})
