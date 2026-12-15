import { afterEach, beforeEach, expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server"
import { Effect, Option, Redacted } from "effect"
import { connectionTables, defineConnector, type ConnectorSystem } from "jive-abstract-connector"
import { objectStore, type ListObjectsResult, type ObjectStoreComponentApi } from "jive-abstract-resource-provider-object-store"
import { operationArguments, operationResult, refused } from "../app/named-resources/operation"
import { resourceOperatorFunctions } from "../app/named-resources/operator"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { newConnectionKey } from "../src/deploy/convex-deployer"

const organization = "acme"
const organizationId = "org-1"
const member = { issuer: WORKER_ISSUER, subject: "person", role: "member" as const, organization, organizationId }
const providers = [objectStore] as const
const target = { provider: objectStore.kind, name: "build-artifacts" }
const enabled = { provider: target.provider, resourceType: "bucket" }
const instance = "acme/default/build-artifacts"
const binding = { ...target, type: "bucket", instance, connection: "store:second" }
const prefix = "releases/"
const cursor = "next/+==%2F"
const first = { key: "releases/été.zip", size: 0 }
const page = { status: "listed" as const, objects: [first, { key: "releases/app", size: Number.MAX_SAFE_INTEGER }], cursor }
const last = { status: "listed" as const, objects: [], cursor: null }
const denied = { status: "refused" }
const call = makeFunctionReference<"action">("namedResources:call")
const operation = "listObjects"

let previous: string | undefined
beforeEach(() => {
  previous = process.env.CONNECTION_KEY
  process.env.CONNECTION_KEY = Redacted.value(newConnectionKey())
})
afterEach(() => {
  if (previous === undefined) delete process.env.CONNECTION_KEY
  else process.env.CONNECTION_KEY = previous
})

// The published bucket definition and connector gate run in Convex. Only the issuer and storage system are fixtures.
async function fixture(reach = ["acme"]) {
  const state = {
    active: true, revokeDuringRead: false, rebindDuringRead: false,
    calls: [] as Array<{ id: string; holder: string; organization: string; prefix: string; cursor?: string }>,
    unexpected: 0,
  }
  const unused = () => {
    state.unexpected++
    return Effect.die("Unexpected storage operation")
  }
  const registrations = [{ ...binding }]
  const system: ConnectorSystem<typeof providers, string> = {
    system: "storage", legacyResources: [enabled], refusals: {},
    tokenOf: (blob) => blob, secretsOf: (secret) => [secret],
    credentialFor: () => ({ request: { scopes: [], parameters: {} }, warning: "" }),
    exchange: () => Effect.succeed({
      credential: { blob: "sealed-fixture-only", refreshable: false, expiresAt: null },
      account: { id: "acme", name: "private-label" }, covers: [enabled],
    }),
    end: unused, refresh: unused, issue: unused,
    resources: { bucket: {
      create: unused, get: unused, list: unused, update: unused, remove: unused, getObject: unused,
      listObjects: ({ id, caller, prefix, cursor }) => Effect.sync((): ListObjectsResult => {
        state.calls.push({ id, ...caller, prefix, ...(cursor === undefined ? {} : { cursor }) })
        if (state.revokeDuringRead) state.active = false
        if (state.rebindDuringRead) registrations[0]!.instance = "acme/default/other"
        return cursor === undefined ? page : last
      }),
    } },
  }
  const connector = defineConnector({ providers, system })
  const components: Readonly<Record<string, object>> = componentsGeneric()
  const mounted = resourceOperatorFunctions({
    module: "namedResources", organization, organizationId, components, providers, registrations,
    configuration: { name: organization },
    installed: [{ mount: "store", identity: { system: "storage", name: "Storage", connect: null } }],
    authority: { currentMember: async () => state.active ? {
      organization, organizationId, account: member.subject, role: member.role, expiresAt: Date.now() + 60_000,
    } : null },
  })
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/namedResources.ts": async () => mounted,
  })
  app.registerComponent("store", defineSchema(connectionTables), {
    "./store/_generated/api.ts": async () => ({}),
    "./store/connection.ts": async () => connector.connection,
    "./store/buckets.ts": async () => connector.resourceType("bucket"),
  })
  const { connection } = components.store as ObjectStoreComponentApi<"store">
  const connected = await app.action(connection.connect, { organization, reach, requested: [enabled], blob: "fixture" })
  if (connected.status !== "connected") throw new Error("Fixture connection missing")
  const current = { ...binding, connection: "store:" + connected.connection }
  registrations[0] = { ...current }
  const grant = ({ holder = "account:person", instances = [instance] }: { holder?: string; instances?: string[] } = {}) =>
    app.mutation(connection.allow, {
      connection: connected.connection, organization, holder,
      grants: instances.map((instance) => ({ resourceType: enabled.resourceType, instance, permission: "read" })),
    })
  const person = app.withIdentity(member)
  const invoke = (request: object) => person.action(call, { request })
  const request = { _tag: "Operation", binding: current, operation, input: { prefix } }
  return { state, grant, invoke, request }
}

test("each page uses the bound bucket, current member's grant and original opaque cursor", async () => {
  const { state, grant, invoke, request } = await fixture()
  expect(await invoke(request)).toEqual(denied)
  await grant({ holder: "workflow:deploy" })
  await grant({ instances: ["acme/default/other"] })
  expect(await invoke(request)).toEqual(denied)
  expect(state.calls).toEqual([])
  await grant()
  expect(await invoke(request)).toEqual({ status: "ok", value: page })
  const next = { ...request, input: { prefix, cursor } }
  expect(await invoke(next)).toEqual({ status: "ok", value: last })
  await grant({ instances: [] })
  expect(await invoke(next)).toEqual(denied)
  const expected = { id: instance, holder: "account:person", organization, prefix }
  expect(state.calls).toEqual([expected, { ...expected, cursor }])
  expect(state.unexpected).toBe(0)
})

test("a current read grant cannot extend a connection's reach", async () => {
  const { state, grant, invoke, request } = await fixture(["elsewhere"])
  await grant()
  expect(await invoke(request)).toEqual(denied)
  expect(state.calls).toEqual([])
})

test.each([{ revokeDuringRead: true }, { rebindDuringRead: true }])(
  "a change of membership or bucket during a listing suppresses the entire page",
  async (change) => {
    const { state, grant, invoke, request } = await fixture()
    await grant()
    Object.assign(state, change)
    expect(await invoke(request)).toEqual(denied)
    expect(await invoke(request)).toEqual(denied)
    expect(state.calls).toHaveLength(1)
  },
)

test("a bucket read never authorizes other operations, a redirect or additional arguments", async () => {
  const { state, grant, invoke, request } = await fixture()
  await grant()
  const { binding } = request
  expect(await invoke({ _tag: "Support", operation: "Provision" })).toEqual({ status: "unsupported" })
  expect(await invoke({ _tag: "Provision", binding, input: {} })).toEqual(denied)
  for (const change of [
    { operation: "get", input: {} }, { operation: "list", input: { parent: {} } },
    { operation: "create", input: { spec: { account: "acme", location: "default", name: "build-artifacts" } } },
    { operation: "update", input: { changes: {} } }, { operation: "remove", input: {} },
    { operation: "getObject", input: { key: first.key } }, { operation: "provision", input: {} },
    { binding: { ...binding, instance: "acme/default/other" } }, { binding: { ...binding, connection: "store:other" } },
    { binding: { ...binding, name: "other" } }, { input: {} }, { input: { prefix: 1 } },
    { input: { prefix, cursor: null } }, { input: { prefix, cursor: "" } }, { input: { prefix, cursor: 1 } },
    { input: { prefix, id: "acme/default/other" } }, { input: { prefix, caller: { holder: "workflow:deploy" } } },
    { input: { prefix, limit: 1 } }, { input: { prefix, connection: "store:other" } },
  ]) expect(await invoke({ ...request, ...change })).toEqual(denied)
  expect(state.calls).toEqual([])
  expect(state.unexpected).toBe(0)
})

test("a list operation authorized at the creation parent cannot use a bucket binding", () => {
  const bucket = objectStore.resourceTypes.bucket
  const listObjects = { ...bucket.operations.listObjects, authorizeAt: "createdIn" as const }
  const args = operationArguments({
    entry: { binding, mount: "store", permissions: ["read"], providerAccountId: "acme" },
    type: { ...bucket, operations: { ...bucket.operations, listObjects } },
    request: { ...target, operation, input: { prefix } },
  })
  expect(Option.isNone(args)).toBe(true)
})

test("an incomplete or invalid provider page never releases individual entries or diagnostics", () => {
  const request = { ...target, operation, input: { prefix, cursor: "previous" } }
  const signed = "https://storage.test/private?signature=fixture"
  const invalid = [
    { status: "listed" }, { status: "listed", objects: [] }, { ...page, objects: null },
    { ...page, cursor: "" }, { ...page, cursor: "previous" }, { ...page, cursor: 2 }, { ...page, cursor: signed },
    { ...page, resource: { id: "acme/default/other" } }, { ...page, url: signed }, { ...page, reason: "private" },
    { status: "unavailable", reason: "private" }, { status: "refused", reason: "private" },
    { status: "ready", url: signed, expiresAt: 42 },
  ]
  for (const entry of [
    null, { key: first.key }, { size: 1 }, { ...first, key: 2 }, { ...first, key: "release/app" },
    { ...first, key: "releases/\nsecret" }, { ...first, key: prefix + signed }, { ...first, url: signed },
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "2", null].map((size) => ({ ...first, size })),
  ]) {
    const result = { ...page, objects: [first, entry] }
    expect(operationResult({ binding, type: objectStore.resourceTypes.bucket, request, result })).toEqual(refused())
  }
  for (const result of invalid) {
    expect(operationResult({ binding, type: objectStore.resourceTypes.bucket, request, result })).toEqual(refused())
  }
})
