import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { componentsGeneric, defineSchema, makeFunctionReference } from "convex/server"
import { v } from "convex/values"
import { Effect, Redacted } from "effect"
import {
  connectionTables, defineConnector, defineProvider, type ConnectionApi, type ConnectorSystem,
} from "jive-abstract-connector"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import type { NamedResourceRegistration } from "../app/named-resources/directory"
import type { IdempotentProvision } from "../app/named-resources/operation"
import { resourceOperatorFunctions } from "../app/named-resources/operator"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { newConnectionKey } from "../src/deploy/convex-deployer"

const organization = "acme"
const organizationId = "org-1"
const member = { issuer: WORKER_ISSUER, subject: "person", role: "member" as const, organization, organizationId }
const name = "artifacts"
const instance = "team/build"
const enabled = { provider: "object-store", resourceType: "bucket" }
const resource = v.object({ id: v.string() })
const provision = {
  requires: "provision", idempotent: true, args: { region: v.string() },
  returns: v.object({ status: v.literal("ready"), resource }),
} satisfies IdempotentProvision
const inspect = { requires: "read", args: {}, returns: v.object({ status: v.literal("found"), privateUrl: v.string() }) }
const providers = [defineProvider({
  kind: enabled.provider, resourceTypes: {
    bucket: { ...gitHost.resourceTypes.repository, module: "buckets", resource, operations: { provision, inspect } },
  },
})] as const

test("mounted provider operations check live grants and only provision the exact binding idempotently", async () => {
  const previous = process.env.CONNECTION_KEY
  process.env.CONNECTION_KEY = Redacted.value(newConnectionKey())
  try {
    const created = new Map<string, string>()
    const calls: string[] = []
    let active = true
    const unused = () => {
      calls.push("unexpected")
      return Effect.die("Unexpected provider call")
    }
    const system: ConnectorSystem<typeof providers, string> = {
      system: "storage", legacyResources: [enabled], refusals: {},
      tokenOf: (blob) => blob, secretsOf: (secret) => [secret],
      credentialFor: () => ({ request: { scopes: [], parameters: {} }, warning: "" }),
      exchange: () => Effect.succeed({
        credential: { blob: "sealed-fixture-only", refreshable: false, expiresAt: null },
        account: { id: "storage-owner", name: "private-label" }, covers: [enabled],
      }),
      end: unused, refresh: unused, issue: unused,
      resources: { bucket: {
        create: unused, get: unused, list: unused, update: unused, remove: unused,
        provision: ({ id, region, caller }) => Effect.sync(() => {
          calls.push(caller.holder)
          if (!created.has(id)) created.set(id, region)
          if (region === "revoke") active = false
          return { status: "ready" as const, resource: { id } }
        }),
        inspect: ({ caller }) => Effect.sync(() => {
          calls.push(caller.holder)
          return { status: "found" as const, privateUrl: "https://private.test/" }
        }),
      } },
    }
    const connector = defineConnector({ providers, system })
    const components: Readonly<Record<string, object>> = componentsGeneric()
    const registrations: NamedResourceRegistration[] = []
    const mounted = resourceOperatorFunctions({
      module: "namedResources", organization, organizationId, components, providers, registrations,
      configuration: { name: organization },
      installed: [{ mount: "store", identity: { system: "storage", name: "Storage", connect: null } }],
      authority: { currentMember: async () => active ? {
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
    const { connection } = components.store as { connection: ConnectionApi<"store"> }
    const connected = await app.action(connection.connect, { organization, reach: ["team"], requested: [enabled], blob: "fixture" })
    if (connected.status !== "connected") throw new Error("Fixture connection missing")
    const binding = { provider: enabled.provider, name, type: enabled.resourceType, connection: "store:" + connected.connection, instance }
    registrations.push(binding)
    const person = app.withIdentity(member)
    const action = makeFunctionReference<"action">("namedResources:call")
    const invoke = (request: object) => person.action(action, { request })
    const request = { _tag: "Provision", binding, input: { region: "west" } }
    const operation = { _tag: "Operation", binding, operation: "inspect", input: {} }
    const grant = (permissions: string[]) => app.mutation(connection.allow, {
      connection: connected.connection, organization, holder: "account:person",
      grants: permissions.map((permission) => ({ resourceType: "bucket", instance, permission })),
    })
    const denied = { status: "refused" }
    expect(await invoke({ _tag: "Support", operation: "Provision" })).toEqual({
      status: "supported", version: 1, operation: "Provision",
    })
    expect(await invoke(request)).toEqual(denied)
    await grant(["read"])
    expect(await invoke(request)).toEqual(denied)
    expect(calls).toEqual([])
    expect(await invoke(operation)).toEqual({ status: "ok", value: { status: "found" } })
    await grant(["provision"])
    expect(await invoke(operation)).toEqual(denied)
    for (const invalid of [
      { ...request, binding: { ...binding, connection: "store:other" } },
      { ...request, binding: { ...binding, instance: "team/other" } },
      { ...request, input: { ...request.input, caller: { holder: "account:other" } } },
      { ...request, input: { region: 3 } },
      { ...request, _tag: "Operation", operation: "provision" },
      { ...request, operation: "create" },
    ]) expect(await invoke(invalid)).toEqual(denied)
    expect(calls).toEqual(["account:person"])
    const expected = { status: "ok", value: { status: "ready", resource: { id: instance } } }
    expect(await invoke(request)).toEqual(expected)
    expect(await invoke(request)).toEqual(expected)
    expect(created.size).toBe(1)
    expect(created.get(instance)).toBe("west")
    await grant([])
    expect(await invoke(request)).toEqual(denied)
    await grant(["provision"])
    expect(await invoke({ ...request, input: { region: "revoke" } })).toEqual(denied)
    expect(await invoke(request)).toEqual(denied)
    expect(calls).toEqual(Array(4).fill("account:person"))
  } finally {
    if (previous === undefined) delete process.env.CONNECTION_KEY
    else process.env.CONNECTION_KEY = previous
  }
})
