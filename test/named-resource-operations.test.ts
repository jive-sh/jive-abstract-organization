import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, internalQueryGeneric, makeFunctionReference, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { caller, defineProvider, type ResourceTypeDefinition } from "jive-abstract-connector"
import { gitHost } from "jive-abstract-resource-provider-git-host"
import { namedResourceFunctions, type ResourceInstallation } from "../app/named-resources/functions"
import type { IdempotentProvision } from "../app/named-resources/operation"
import { resourceOperatorFunctions } from "../app/named-resources/operator"
import { WORKER_ISSUER } from "../app/worker-access/claims"

const organization = "acme"
const account = "person"
const member = { issuer: WORKER_ISSUER, subject: account, organization, role: "member" as const }
const target = { provider: "test-store", name: "build-artifacts" }
const source = { workflow: "deploy", resource: "store" }
const id = "team/build"
const bound = { provider: target.provider, type: "bucket", instance: id, connection: "store:second" }
const enabled = { provider: target.provider, resourceType: bound.type }
const call = makeFunctionReference<"action">("named:call")
const operatorCall = makeFunctionReference<"action">("namedResources:call")
const refused = { status: "refused", reason: "The named resource operation is unavailable." }
const resource = v.object({ id: v.string() })
const ready = v.object({ status: v.literal("ready"), resource })
const provision = { requires: "provision", idempotent: true, args: {}, returns: ready } satisfies IdempotentProvision
const listObjects = {
  requires: "read", args: { prefix: v.string(), options: v.optional(v.object({ limit: v.number() })) },
  returns: v.object({ status: v.literal("listed"), url: v.string() }),
}
const permissions = ["read", "provision", "administer"]

// Use a real provider's canonical id, creation-place and rename rules. Record even unexpected dispatches.
function fixture(options: {
  module?: string
  system?: string
  idempotent?: boolean
  operations?: ResourceTypeDefinition["operations"]
  duplicateModule?: boolean
  secondProvider?: "shared" | "distinct" | "unknown"
  duplicateMount?: boolean
  onMemberCheck?: () => void
  afterCall?: () => void
} = {}) {
  const module = options.module ?? "buckets"
  const type: ResourceTypeDefinition = {
    ...gitHost.resourceTypes.repository, module, resource,
    changes: v.object({ name: v.optional(v.string()), publishers: v.optional(v.array(v.string())) }),
    operations: options.operations ?? {
      provision: options.idempotent === true ? provision : { requires: "provision", args: {}, returns: ready },
      listObjects,
      copy: { requires: "administer", args: { from: v.string() }, returns: ready,
        idArguments: [{ argument: "from", resourceType: "bucket", permission: "read" }] },
      publish: { requires: "administer", args: {}, returns: ready },
      publication: { requires: "read", args: {}, returns: ready },
    },
  }
  const resourceTypes: Record<string, ResourceTypeDefinition> = { bucket: type }
  if (options.duplicateModule) resourceTypes.sibling = type
  const provider = defineProvider({ kind: target.provider, resourceTypes })
  const sibling = options.secondProvider === "shared" ? type : { ...type, module: "archives" }
  const other = defineProvider({ kind: "other-store", resourceTypes: { sibling } })
  const mount = { mount: "store", identity: { system: options.system ?? "storage", name: "Storage", connect: null } }
  const state = {
    permissions: [...permissions],
    accounts: ["first", "second"].map((connection) => ({
      connection, resources: [enabled], account: { id: connection, name: "private-label" }, expiresAt: null as number | null,
    })),
    binding: { ...bound },
    calls: [] as Array<{ operation: string; args: object }>,
    result: { status: "ready", resource: { id } } as object,
  }
  const installation: ResourceInstallation = {
    organization, organizationId: "org-id", module: "named", components: componentsGeneric(),
    installed: options.duplicateMount ? [mount, mount] : [mount],
    providers: options.secondProvider && options.secondProvider !== "unknown" ? [provider, other] : [provider],
    registrations: [{ ...target, type: bound.type, source }],
    authority: {
      currentMember: async () => {
        options.onMemberCheck?.()
        return { account, organization, organizationId: "org-id", role: member.role, expiresAt: Date.now() + 60_000 }
      },
    },
  }
  const functions = namedResourceFunctions(installation)
  const mounted = resourceOperatorFunctions({
    ...installation, module: "namedResources", configuration: { name: organization },
  })
  const app = convexTest(defineSchema({}), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/named.ts": async () => functions,
    "./convex/namedResources.ts": async () => mounted,
    "./convex/workflows.ts": async () => ({
      resourceRequirements: internalQueryGeneric({
        args: { workflow: v.string() },
        handler: (_ctx, args) => args.workflow !== source.workflow ? [] : [{
          status: "bound", name: source.resource, provider: target.provider, type: bound.type,
          binding: state.binding, use: { status: "unused" },
        }],
      }),
    }),
  })
  const operation = (name: string) => actionGeneric({
    args: {
      caller, connection: v.string(), id: v.optional(v.string()), changes: v.optional(v.any()), spec: v.optional(v.any()),
      prefix: v.optional(v.any()), options: v.optional(v.any()), from: v.optional(v.string()), parent: v.optional(v.any()),
    },
    handler: (_ctx, args) => {
      state.calls.push({ operation: name, args })
      options.afterCall?.()
      return state.result
    },
  })
  const methods = Object.fromEntries(["get", "list", "create", "update", "remove", ...Object.keys(type.operations)]
    .map((name) => [name, operation(name)]))
  app.registerComponent("store", defineSchema({}), {
    "./store/_generated/api.ts": async () => ({}),
    [`./store/${module}.ts`]: async () => methods,
    "./store/connection.ts": async () => ({
      ...methods,
      types: queryGeneric({ args: {}, handler: () => [
        { provider: target.provider, type: bound.type, permissions: state.permissions },
        ...(options.secondProvider ? [{ provider: other.kind, type: "sibling", permissions: state.permissions }] : []),
      ] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() }, handler: (_ctx, args) => args.organization === organization ? state.accounts : [],
      }),
    }),
  })
  const person = app.withIdentity(member)
  const invoke = (request: { operation: string; input?: unknown }) => person.action(call, { ...target, ...request })
  const operate = (request: object) => person.action(operatorCall, { request })
  return { state, invoke, operate }
}

test("the selected component receives the provider arguments, bound id and member holder, without returning signed links", async () => {
  const { state, invoke } = fixture()
  state.result = { status: "listed", url: "https://example.test/private-link" }
  const input = { prefix: "release/", options: { limit: 2 } }
  expect(await invoke({ operation: "listObjects", input })).toEqual({ status: "listed" })
  expect(state.calls).toEqual([{
    operation: "listObjects", args: { ...input, id, connection: "second", caller: { organization, holder: "account:person" } },
  }])
  state.permissions = ["administer"]
  expect(await invoke({ operation: "listObjects", input })).toEqual(refused)
  expect(state.calls).toHaveLength(1)
})

test("only the bound account's current enablement counts, without another-account fallback", async () => {
  const { state, invoke } = fixture()
  const request = { operation: "listObjects", input: { prefix: "release/" } }
  for (const second of [[], [enabled, enabled], [{ ...enabled, provider: "other" }]]) {
    state.accounts[1]!.resources = second
    expect(await invoke(request)).toEqual(refused)
  }
  state.accounts[1]!.resources = [enabled]
  state.accounts.push(state.accounts[1]!)
  expect(await invoke(request)).toEqual(refused)
  expect(state.calls).toEqual([])
})

test("separate provider modules can share a connector without sharing the account's enabled types", async () => {
  const { state, invoke } = fixture({ secondProvider: "distinct" })
  state.result = { status: "found", resource: { id } }
  expect(await invoke({ operation: "get" })).toEqual({ status: "found", resource: { id } })
  expect(state.calls).toHaveLength(1)
})

test("a named instance cannot stand in for a creation parent with the same id format", async () => {
  const listSiblings = { ...listObjects, authorizeAt: "createdIn" as const }
  const parentProvision = { ...provision, authorizeAt: "createdIn" as const }
  const { state, invoke, operate } = fixture({ operations: { listObjects, listSiblings, provision: parentProvision } })
  const binding = { ...target, ...bound }
  const input = { prefix: "release/" }
  const denied = { status: "refused" }
  expect(await operate({ _tag: "Support", operation: "Provision" })).toEqual({ status: "unsupported" })
  expect(await operate({ _tag: "Provision", binding, input: {} })).toEqual(denied)
  expect(await invoke({ operation: "provision" })).toEqual(refused)

  state.result = { status: "listed", url: "https://example.test/private-link" }
  expect(await operate({ _tag: "Operation", binding, operation: "listSiblings", input })).toEqual(denied)
  expect(await invoke({ operation: "listSiblings", input })).toEqual(refused)
  expect(state.calls).toEqual([])
  expect(await operate({ _tag: "Operation", binding, operation: "listObjects", input }))
    .toEqual({ status: "ok", value: { status: "listed" } })
  expect(state.calls).toEqual([{
    operation: "listObjects", args: { ...input, id, connection: "second", caller: { organization, holder: "account:person" } },
  }])
})

test("provision requires explicit idempotence, never create or an operation name alone", async () => {
  const absent = fixture()
  expect(await absent.invoke({ operation: "provision" })).toEqual(refused)
  expect(absent.state.calls).toEqual([])
  const { state, invoke } = fixture({ idempotent: true })
  expect(await invoke({ operation: "provision" })).toEqual({ status: "ready", resource: { id } })
  expect(state.calls).toEqual([{ operation: "provision", args: { id, connection: "second", caller: { holder: "account:person", organization } } }])
  state.result = { status: "ready", resource: { id: "team/elsewhere" } }
  expect(await invoke({ operation: "provision" })).toEqual(refused)
  state.permissions = ["read"]
  expect(await invoke({ operation: "provision" })).toEqual(refused)
  expect(state.calls).toHaveLength(2)
})

const spec = { organization: "team", name: "build", visibility: "private", defaultBranch: "main" }
test("create gets only a spec for the exact bound instance, update cannot move it", async () => {
  const { state, invoke } = fixture()
  expect(await invoke({ operation: "create", input: { spec } })).toEqual({ status: "ready", resource: { id } })
  expect(await invoke({ operation: "update", input: { changes: { name: "build" } } })).toEqual({ status: "ready", resource: { id } })
  expect(state.calls.map((one) => one.args)).toEqual([
    { spec, connection: "second", caller: { holder: "account:person", organization } },
    { changes: { name: "build" }, id, connection: "second", caller: { holder: "account:person", organization } },
  ])
})

test.each([
  { operation: "create", input: { spec: { ...spec, name: "elsewhere" } } },
  { operation: "update", input: { changes: { name: "elsewhere" } } },
  { operation: "copy", input: { from: "team/elsewhere" } },
  { operation: "list", input: { parent: { organization: "team" } } },
  { operation: "listObjects", input: { prefix: "a", options: { limit: "2" } } },
  { operation: "listObjects", input: { prefix: "a", options: { unknown: 3 } } },
  { operation: "listObjects", input: {} },
  { operation: "get", input: null },
  { operation: "get", input: [] },
  { operation: "get", input: { id: "team/elsewhere" } },
  { operation: "get", input: { connection: "first" } },
  { operation: "get", input: { caller: { holder: "workflow:deploy" } } },
  { operation: "get", input: { token: "private-diagnostic" } },
  { operation: "get", input: { module: "connection" } },
  { operation: "buckets.get", input: {} },
  { operation: "constructor", input: {} },
  { operation: "toString", input: {} },
  { operation: "allow", input: {} },
])("rejects malformed or out-of-scope $operation arguments before dispatch", async (request) => {
  const { state, invoke } = fixture()
  expect(await invoke(request)).toEqual(refused)
  expect(state.calls).toEqual([])
})

test.each([
  { module: "sites", operation: "publish" },
  { module: "sites", operation: "publication" },
  { module: "packages", system: "npm", operation: "create", input: { spec } },
  { module: "packages", system: "npm", operation: "provision", idempotent: true },
  { module: "packages", system: "npm", operation: "update", input: { changes: { publishers: [] } } },
  { module: "connection", operation: "remove" },
  { module: "deviceSignIn", operation: "remove" },
  { module: "toString", operation: "remove" },
  { module: "buckets", operation: "remove", duplicateMount: true },
  { module: "buckets", operation: "remove", duplicateModule: true },
  { module: "buckets", operation: "remove", secondProvider: "shared" },
  { module: "buckets", operation: "remove", secondProvider: "unknown" },
])("retains protected CI and management boundaries and rejects collisions for $module.$operation", async (item) => {
  const { state, invoke } = fixture(item)
  expect(await invoke({ operation: item.operation, input: "input" in item ? item.input : {} })).toEqual(refused)
  expect(state.calls).toEqual([])
})

test("a rebind while confirming current membership stops dispatch", async () => {
  let checks = 0
  const { state, invoke } = fixture({ onMemberCheck: () => { if (++checks === 2) state.binding.connection = "store:first" } })
  expect(await invoke({ operation: "update", input: { changes: {} } })).toEqual(refused)
  expect(state.calls).toEqual([])
})

test("unexpected provider results and private diagnostics never become successful replies", async () => {
  const { state, invoke } = fixture()
  for (const result of [
    { status: "found", resource: { id: "team/other" } },
    { status: "found", resource: { id, secret: "fixture-only" } },
    { status: "missing", resource: { id } },
    { status: "inProgress", retryAfterSeconds: 1 },
    { status: "refused", reason: "fixture-only" },
  ]) {
    state.result = result
    expect(await invoke({ operation: "get" })).toEqual(refused)
  }
  state.result = { status: "missing" }
  expect(await invoke({ operation: "get" })).toEqual({ status: "missing" })
  state.result = { status: "ready", resource: { id } }
  expect(await invoke({ operation: "remove" })).toEqual(refused)
})

test("a binding changed during a call invalidates the answer and never retries", async () => {
  const { state, invoke } = fixture({ afterCall: () => { state.binding.connection = "store:first" } })
  state.result = { status: "found", resource: { id } }
  expect(await invoke({ operation: "get" })).toEqual(refused)
  expect(state.calls).toHaveLength(1)
})

const update = { operation: "update", input: { changes: {} } }
const boundUpdate = {
  operation: update.operation, args: { ...update.input, id, connection: "second", caller: { organization, holder: "account:person" } },
}

test("the connector can renew the bound account's expired access token during an update", async () => {
  const { state, invoke } = fixture({ afterCall: () => { state.accounts[1]!.expiresAt = Date.now() + 60_000 } })
  state.accounts[1]!.expiresAt = 1
  expect(await invoke(update)).toEqual({ status: "ready", resource: { id } })
  expect(state.calls).toEqual([boundUpdate])
})

test("a refused renewal stops the update without retrying or falling back to another account", async () => {
  const { state, invoke } = fixture()
  state.accounts[1]!.expiresAt = 1
  state.result = { status: "refused", reason: "private renewal diagnostic" }
  expect(await invoke(update)).toEqual(refused)
  expect(state.calls).toEqual([boundUpdate])
})

test("replacing the provider account during an update invalidates its result", async () => {
  const { state, invoke } = fixture({ afterCall: () => { state.accounts[1]!.account.id = "replacement" } })
  expect(await invoke(update)).toEqual(refused)
  expect(state.calls).toEqual([boundUpdate])
})
