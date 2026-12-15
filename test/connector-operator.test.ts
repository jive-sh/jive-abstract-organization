import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { gzipSync } from "fflate"
import { createTar } from "nanotar"
import { repositoryAccountFunctions, repositoryAccountTables } from "../app/connectors/repository-accounts"
import { dependencyFunctions, dependencyTables, DEPENDENCIES_HOLDER } from "../app/dependencies/functions"
import { JIVE_PACKAGE_INDEX_URL, NPM_REGISTRY_URL } from "../app/dependencies/package-catalog"
import { issuerMembership } from "../app/ssh/membership"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { TEMPLATE_FILES, versionDocumentOf } from "./connector-versions"

const organization = "acme"
const organizationId = "tenant-1"
const deployment = "https://acme-1.convex.cloud"
const source = { id: "acme/infra", repositoryImmutableId: "100", ownerImmutableId: "21" }
const pin = { mount: "sourceHost", repositoryId: source.repositoryImmutableId, connection: "saved" }
const selection = { mount: pin.mount, repositoryId: pin.repositoryId, connectionId: `${pin.mount}:${pin.connection}` }
const reassign = makeFunctionReference<"mutation", typeof selection, boolean>("repositoryAccounts:reassign")
const head = "a".repeat(40)
const install = { _tag: "Install", name: organization }
const uninstall = { _tag: "Uninstall", name: organization }
const support = { _tag: "Support", operation: "Install" }
const board = { provider: "task-board", resourceType: "board" }
const task = { provider: "task-board", resourceType: "task" }
const name = "jive-connector-jira"
const index = makeFunctionReference<"action">("dependencies:connectorIndex")
const change = makeFunctionReference<"action">("dependencies:changeConnector")
const env = {
  JIVE_ORGANIZATION_ID: organizationId, CONVEX_CLOUD_URL: deployment, ORGANIZATION_SOURCE_REPOSITORY: source.id,
  ORGANIZATION_SOURCE_REPOSITORY_ID: source.repositoryImmutableId, ORGANIZATION_GITHUB_OWNER_ID: source.ownerImmutableId,
}
let saved: Record<string, string | undefined>
let previousFetch: typeof fetch
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  Object.assign(process.env, env)
  previousFetch = globalThis.fetch
})
afterEach(() => {
  globalThis.fetch = previousFetch
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// Sign real tarball bytes with an isolated registry key. The registry's unsigned summary
// advertises a different order to catch readers that trust it instead of the release.
function registry() {
  const document = versionDocumentOf(name)
  const version = String(document.version)
  const connector = { identity: "jiraIdentity", component: "taskBoardJira", environment: ["REQUIRE_ACCOUNT_ACTIVATION"] }
  const manifest = { ...document, jive: { connector: { ...connector, offers: [board, task] } } }
  const bytes = gzipSync(createTar([{ name: "package/package.json", data: JSON.stringify(manifest) }]))
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64")
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const key = publicKey.export({ format: "der", type: "spki" }).toString("base64")
  const keyid = "fixture"
  const scheme = "ecdsa-sha2-nistp256"
  const sig = sign("sha256", Buffer.from(`${name}@${version}:${integrity}`), privateKey).toString("base64")
  const dist = { integrity, signatures: [{ keyid, sig }], tarball: "https://untrusted.invalid/archive" }
  return {
    version, bytes, keys: [{ keyid, key, scheme, keytype: scheme, expires: null as string | null }],
    document: { name, version, dist, jive: { connector: { ...connector, offers: [task, board] } } },
    entries: [{ name, kind: "connector" }],
  }
}

/** Git archives carry their commit in a global pax record before the source files. */
function archive() {
  const tar = createTar([
    { name: "pax_global_header", data: `52 comment=${head}\n` },
    ...Object.entries(TEMPLATE_FILES).map(([path, data]) => ({ name: "infra/" + path, data })),
  ])
  tar[156] = "g".charCodeAt(0)
  tar.fill(32, 148, 156)
  const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0)
  tar.set(new TextEncoder().encode(checksum.toString(8).padStart(6, "0") + "\0 "), 148)
  return gzipSync(tar)
}

function fixture(options: { legacy?: boolean; duplicate?: boolean } = {}) {
  const user = {
    issuer: WORKER_ISSUER, subject: "owner-1", role: "owner", organization, organizationId, deployment,
    membershipCheck: "A".repeat(43), membershipExpiresAt: Date.now() + 120_000,
  }
  const state = {
    registry: registry(), nonces: new Set<string>(), revokeAt: Infinity, requests: [] as string[],
    proofs: [] as object[], writes: [] as object[], grantWrites: [] as object[], grants: true, attached: true, active: true,
    connection: pin.connection,
    account: "42", head, legacyProbe: false, expiresAt: null as number | null,
    beforeArchive: () => {}, afterWrite: () => {},
  }
  const membership = issuerMembership({
    request: async (url, init) => {
      const body = JSON.parse(String(init?.body))
      const { membershipCheck, ...current } = body.args[0]
      if (String(url) !== WORKER_ISSUER + "/api/mutation" || body.path !== "organizations:currentMember" ||
          new Headers(init?.headers).has("authorization") || membershipCheck !== user.membershipCheck ||
          current.account !== user.subject || current.organization !== organization || current.organizationId !== organizationId ||
          current.role !== "owner" || current.deployment !== deployment || state.nonces.has(current.nonce)) return Response.error()
      state.nonces.add(current.nonce)
      return Response.json({ status: "success", value: state.nonces.size >= state.revokeAt ? null : current })
    },
  })
  const archiveUrl = "https://archive.invalid/infra"
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input)
    state.requests.push(url)
    if (new Headers(init?.headers).has("authorization")) return Response.error()
    if (url === archiveUrl) return new Response(archive().slice().buffer)
    if (init?.redirect !== "error") return Response.error()
    const release = state.registry
    if (url === JIVE_PACKAGE_INDEX_URL + "?kind=connector") return Response.json(release.entries)
    if (url === NPM_REGISTRY_URL + "/-/npm/v1/keys") return Response.json({ keys: release.keys })
    if (url === `${NPM_REGISTRY_URL}/${name}/latest`) return Response.json(release.document)
    if (url === `${NPM_REGISTRY_URL}/${name}/-/${name}-${release.version}.tgz`) return new Response(release.bytes.slice().buffer)
    throw new Error("private registry diagnostic")
  }, { preconnect: previousFetch.preconnect })
  const identity = { system: "github", name: "GitHub", connect: null, ...(!options.legacy && { sourceWriteAccessVersion: 1 }) }
  const host = { mount: pin.mount, identity }
  const connectors = options.duplicate ? [host, host] : [host]
  const components = componentsGeneric()
  const accounts = repositoryAccountFunctions({
    organization, installed: connectors, components, module: "repositoryAccounts", additionalAccountMounts: [],
  })
  const functions = dependencyFunctions({
    organization, connectors, components, dependencies: { "jive-connector-github": "1.0.0" }, module: "dependencies",
    operator: { membership, accounts: { list: accounts.list } },
  })
  const app = convexTest(defineSchema({ ...dependencyTables, ...repositoryAccountTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/repositoryAccounts.ts": async () => ({ reassign: accounts.reassign }),
    "./convex/dependencies.ts": async () => functions,
  })
  const caller = v.object({ holder: v.string(), organization: v.string() })
  const connection = v.string()
  const pins = { repositoryImmutableId: v.string(), ownerImmutableId: v.string() }
  const call = { connection, caller, id: v.string() }
  app.registerComponent(host.mount, defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      allow: mutationGeneric({
        args: { connection, organization: v.string(), holder: v.string(), grants: v.array(v.any()) },
        handler: (_ctx, args) => {
          state.grantWrites.push(args)
          return null
        },
      }),
      types: queryGeneric({ args: {}, handler: () => [
        { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
      ] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => !state.attached || args.organization !== organization ? [] : [{
          connection: state.connection, account: { id: state.account, name: "private display name" }, expiresAt: state.expiresAt,
          resources: state.active ? [{ provider: "git-host", resourceType: "repository" }] : [],
        }],
      }),
    }),
    "./host/repositories.ts": async () => ({
      sourceWriteAccess: actionGeneric({
        args: { ...call, ...pins, verify: v.optional(v.object({ branch: v.string(), providerAccountId: v.string() })) },
        handler: (_ctx, args) => {
          state.proofs.push(args)
          if (!state.grants || args.caller.holder !== DEPENDENCIES_HOLDER || args.caller.organization !== organization ||
              args.connection !== pin.connection || args.id !== source.id || args.repositoryImmutableId !== source.repositoryImmutableId ||
              args.ownerImmutableId !== source.ownerImmutableId) return { status: "refused", reason: "private grant detail" }
          if (!args.verify || state.legacyProbe) return { writable: true }
          return args.verify.branch === "main" && args.verify.providerAccountId === "42"
            ? { writable: true, head: state.head } : { writable: false }
        },
      }),
      archiveLink: actionGeneric({
        args: { ...call, ref: v.string(), pin: v.object(pins) },
        handler: (_ctx, args) => {
          state.beforeArchive()
          return args.ref === head ? { status: "issued", url: archiveUrl, expiresAt: null } : { status: "missing" }
        },
      }),
      commitSource: actionGeneric({
        args: { ...call, ...pins, branch: v.string(), expectedHead: v.string(), title: v.string(),
          files: v.array(v.object({ path: v.string(), contents: v.string() })) },
        handler: (_ctx, args) => {
          state.writes.push(args)
          state.head = "b".repeat(40)
          state.afterWrite()
          return { status: "committed", commit: state.head }
        },
      }),
    }),
  })
  const owner = app.withIdentity(user)
  return {
    app, state, user, owner,
    pins: () => app.run((ctx) => ctx.db.query("repositoryConnectorAccounts").collect()),
    additions: () => app.run((ctx) => ctx.db.query("dependencyAdditions").collect()),
    read: (request: unknown) => owner.action(index, { request }),
    write: (request: unknown) => owner.action(change, { request }),
  }
}

async function fixtureWithOwnerSelection(options: { duplicate?: boolean } = {}) {
  const setup = fixture(options)
  expect(await setup.owner.mutation(reassign, selection)).toBe(true)
  return setup
}

test("the two managed actions probe only the current signed owner and the installed capability", async () => {
  const { app, read, write, state, user } = fixture()
  for (const send of [read, write]) {
    expect(await send(support)).toEqual({ status: "supported", operation: "Install", version: 1 })
  }
  expect(state.nonces.size).toBe(4)
  expect(state.proofs).toEqual([])
  expect(state.requests).toEqual([])
  expect(await read({ ...support, grants: [] })).toEqual({ status: "refused" })
  expect(await read({ ...support, operation: "Create" })).toEqual({ status: "unsupported" })
  for (const invalid of [
    { role: "member" }, { organization: "foreign" }, { organizationId: "wrong" }, { deployment: "https://other.convex.cloud" },
    { device: "worker" }, { purpose: "work" }, { membershipCheck: "" }, { membershipExpiresAt: 1 }, { issuer: "https://other.invalid" },
  ]) expect(await app.withIdentity({ ...user, ...invalid }).action(index, { request: support })).toEqual({ status: "refused" })
  expect(await app.action(change, { request: support })).toEqual({ status: "refused" })
  state.revokeAt = state.nonces.size + 2
  expect(await write(support)).toEqual({ status: "refused" })
  expect(state.writes).toEqual([])
  expect(state.grantWrites).toEqual([])
})

test("a member, foreign identity or invalid connection cannot select a repository account", async () => {
  const { app, user, owner, read, write, pins, additions, state } = fixture()
  for (const invalid of [{ role: "member" }, { organization: "foreign" }, { issuer: "https://other.invalid" }]) {
    expect(await app.withIdentity({ ...user, ...invalid }).mutation(reassign, selection)).toBe(false)
    expect(await pins()).toEqual([])
  }
  for (const connectionId of ["other:saved", "sourceHost:missing"]) {
    expect(await owner.mutation(reassign, { ...selection, connectionId })).toBe(false)
    expect(await pins()).toEqual([])
  }
  expect(await read(install)).toEqual({ status: "refused" })
  expect(await write({ ...install, revision: "0".repeat(64), package: name, requested: [task] })).toEqual({ status: "refused" })
  expect(await pins()).toEqual([])
  expect(await additions()).toEqual([])
  expect(state.proofs).toEqual([])
  expect(state.writes).toEqual([])
  expect(state.grantWrites).toEqual([])
})

test("install requires an owner's account selection and commits the selected signed offers once without granting access", async () => {
  const { owner, read, write, pins, additions, state } = fixture()
  expect(await read(install)).toEqual({ status: "refused" })
  expect(await pins()).toEqual([])
  expect(state.proofs).toEqual([])
  expect(state.grantWrites).toEqual([])
  expect(await owner.mutation(reassign, selection)).toBe(true)
  const selected = await pins()
  expect(selected).toEqual([expect.objectContaining(pin)])
  expect(await owner.mutation(reassign, selection)).toBe(true)
  expect(await pins()).toEqual(selected)
  expect(await owner.action(makeFunctionReference<"action">("dependencies:add"), { package: name })).toMatchObject({ status: "refused" })
  expect(await read({ ...install, name: "other" })).toEqual({ status: "refused" })
  const answer = await read(install)
  expect(answer).toEqual({ status: "ok", value: {
    ...install, revision: expect.stringMatching(/^[a-f0-9]{64}$/), available: [{ connector: "jira", offers: [board, task] }],
  } })
  expect(await pins()).toEqual(selected)
  expect(state.grantWrites).toEqual([])
  const request = { ...install, revision: answer.value.revision, package: name, requested: [task] }
  for (const requested of [[], [task, board], [task, task], [{ ...task, grant: true }], [{ ...task, provider: "unknown" }]]) {
    expect(await write({ ...request, requested })).toEqual({ status: "refused" })
  }
  expect(state.writes).toEqual([])
  expect(await additions()).toEqual([])
  expect(await pins()).toEqual(selected)
  let archiveReads = 0
  state.beforeArchive = () => { archiveReads++ }
  expect(await write(request)).toEqual({ status: "ok", value: "accepted" })
  expect(await write(request)).toEqual({ status: "refused" })
  expect(archiveReads).toBe(1)
  expect(state.writes).toEqual([expect.objectContaining({
    ...source, caller: { organization, holder: DEPENDENCIES_HOLDER }, connection: "saved", expectedHead: head, branch: "main",
  })])
  expect(await additions()).toEqual([
    expect.objectContaining({ requested: [task], addedBy: "owner-1", package: name, commit: state.head }),
  ])
  expect(await pins()).toEqual(selected)
  expect(state.grantWrites).toEqual([])
  expect(state.requests.every((url) => !url.includes("untrusted.invalid"))).toBe(true)
})

test("uninstall enumerates exact mounts, but an unprotected deployment never advertises or accepts removal", async () => {
  const { read, write, state } = await fixtureWithOwnerSelection()
  const answer = await read(uninstall)
  expect(answer).toEqual({ status: "ok", value: { ...uninstall, mounts: ["sourceHost"], revision: expect.any(String) } })
  expect(await write({ ...support, operation: "Uninstall" })).toEqual({ status: "unsupported" })
  expect(await write({ ...uninstall, revision: answer.value.revision, mount: "sourceHost" })).toEqual({ status: "unsupported" })
  expect(state.writes).toEqual([])
  expect(state.grantWrites).toEqual([])
})

test("a stale pin cannot fall back to the only attached connection or grant it access", async () => {
  const { owner, read, write, state, pins, additions } = await fixtureWithOwnerSelection()
  const { value } = await read(install)
  const request = { ...install, revision: value.revision, package: name, requested: [task] }
  const selected = await pins()
  const proofs = state.proofs.length
  state.connection = "replacement"
  expect(await read(install)).toEqual({ status: "refused" })
  expect(await write(request)).toEqual({ status: "refused" })
  expect(await pins()).toEqual(selected)
  expect(state.proofs).toHaveLength(proofs)
  expect(await owner.mutation(reassign, { ...selection, connectionId: `${pin.mount}:${state.connection}` })).toBe(true)
  const replacement = await pins()
  expect(replacement).toEqual([expect.objectContaining({ ...pin, connection: state.connection })])
  expect(await read(install)).toEqual({ status: "refused" })
  expect(state.proofs.at(-1)).toMatchObject({ connection: state.connection })
  expect(await write(request)).toEqual({ status: "refused" })
  expect(await pins()).toEqual(replacement)
  expect(await additions()).toEqual([])
  expect(state.writes).toEqual([])
  expect(state.grantWrites).toEqual([])
})

test("duplicate or legacy mounts cannot authorize", async () => {
  const duplicate = await fixtureWithOwnerSelection({ duplicate: true })
  expect(await duplicate.read(uninstall)).toEqual({ status: "refused" })
  expect(duplicate.state.grantWrites).toEqual([])
  const legacy = fixture({ legacy: true })
  expect(await legacy.read(support)).toEqual({ status: "unsupported" })
  expect(legacy.state.grantWrites).toEqual([])
})

test("a legacy probe, withdrawn grant, expired connection or changed provider account fails closed", async () => {
  const { read, state } = await fixtureWithOwnerSelection()
  for (const change of [
    { legacyProbe: true }, { grants: false }, { expiresAt: 1 }, { active: false }, { account: "43" }, { attached: false },
  ]) {
    const initial = { ...state }
    Object.assign(state, change)
    expect(await read(install)).toEqual({ status: "refused" })
    Object.assign(state, initial)
  }
  expect(state.requests).toEqual([])
  expect(state.grantWrites).toEqual([])
})

test("revocation and branch movement during the archive read invalidate the selection before writing", async () => {
  const { read, write, state } = await fixtureWithOwnerSelection()
  const { value } = await read(install)
  const request = { ...install, revision: value.revision, package: name, requested: [task] }
  for (const invalidate of [
    () => { state.head = "c".repeat(40) }, () => { state.grants = false }, () => { state.revokeAt = state.nonces.size + 1 },
  ]) {
    state.beforeArchive = invalidate
    expect(await write(request)).toEqual({ status: "refused" })
    state.head = head
    state.grants = true
    state.revokeAt = Infinity
  }
  expect(state.writes).toEqual([])
  state.beforeArchive = () => {}
  state.afterWrite = () => { state.revokeAt = state.nonces.size + 1 }
  expect(await write(request)).toEqual({ status: "refused" })
  expect(state.writes.length).toBe(1)
  expect(state.grantWrites).toEqual([])
})

test("missing, unverifiable or changed registry evidence cannot authorize an install", async () => {
  const { read, write, state } = await fixtureWithOwnerSelection()
  const { value } = await read(install)
  const request = { ...install, revision: value.revision, package: name, requested: [task] }
  state.registry.entries = []
  expect(await write(request)).toEqual({ status: "refused" })
  state.registry = registry()
  state.registry.document.dist.signatures = []
  expect(await read(install)).toEqual({ status: "unavailable" })
  state.registry = registry()
  state.registry.keys[0]!.expires = "2000-01-01T00:00:00Z"
  expect(await read(install)).toEqual({ status: "unavailable" })
  state.registry = registry()
  state.registry.bytes[0] = 0
  expect(await read(install)).toEqual({ status: "unavailable" })
  expect(state.writes).toEqual([])
  expect(state.grantWrites).toEqual([])
})
