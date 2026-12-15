import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server"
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

async function fixture(options: { legacy?: boolean; noPin?: boolean; duplicate?: boolean } = {}) {
  const user = {
    issuer: WORKER_ISSUER, subject: "owner-1", role: "owner", organization, organizationId, deployment,
    membershipCheck: "A".repeat(43), membershipExpiresAt: Date.now() + 120_000,
  }
  const state = {
    registry: registry(), nonces: new Set<string>(), revokeAt: Infinity, requests: [] as string[],
    proofs: [] as object[], writes: [] as object[], grants: true, attached: true, active: true,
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
  const host = { mount: "sourceHost", identity }
  const connectors = options.duplicate ? [host, host] : [host]
  const components = componentsGeneric()
  const { list } = repositoryAccountFunctions({ organization, installed: connectors, components, module: "accounts", additionalAccountMounts: [] })
  const functions = dependencyFunctions({
    organization, connectors, components, dependencies: { "jive-connector-github": "1.0.0" }, module: "dependencies",
    operator: { membership, accounts: { list } },
  })
  const app = convexTest(defineSchema({ ...dependencyTables, ...repositoryAccountTables }), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/dependencies.ts": async () => functions,
  })
  const caller = v.object({ holder: v.string(), organization: v.string() })
  const connection = v.string()
  const pins = { repositoryImmutableId: v.string(), ownerImmutableId: v.string() }
  const call = { connection, caller, id: v.string() }
  app.registerComponent(host.mount, defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [
        { provider: "git-host", type: "repository", permissions: ["read", "write-source"] },
      ] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => !state.attached || args.organization !== organization ? [] : [{
          connection: "saved", account: { id: state.account, name: "private display name" }, expiresAt: state.expiresAt,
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
              args.connection !== "saved" || args.id !== source.id || args.repositoryImmutableId !== source.repositoryImmutableId ||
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
          state.afterWrite()
          return { status: "committed", commit: "b".repeat(40) }
        },
      }),
    }),
  })
  if (!options.noPin) await app.run((ctx) => ctx.db.insert("repositoryConnectorAccounts", {
    mount: host.mount, repositoryId: source.repositoryImmutableId, connection: "saved",
  }))
  const owner = app.withIdentity(user)
  return {
    app, state, user, owner,
    read: (request: unknown) => owner.action(index, { request }),
    write: (request: unknown) => owner.action(change, { request }),
  }
}

test("the two managed actions probe only the current signed owner and the installed capability", async () => {
  const { app, read, write, state, user } = await fixture()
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
})

test("only a selected subset of signed provider offers can reach one pinned commit, without granting access", async () => {
  const { app, owner, read, write, state } = await fixture()
  expect(await owner.action(makeFunctionReference<"action">("dependencies:add"), { package: name })).toMatchObject({ status: "refused" })
  expect(await read({ ...install, name: "other" })).toEqual({ status: "refused" })
  const answer = await read(install)
  expect(answer).toEqual({ status: "ok", value: {
    ...install, revision: expect.stringMatching(/^[a-f0-9]{64}$/), available: [{ connector: "jira", offers: [board, task] }],
  } })
  const request = { ...install, revision: answer.value.revision, package: name, requested: [task] }
  for (const requested of [[], [task, board], [task, task], [{ ...task, grant: true }], [{ ...task, provider: "unknown" }]]) {
    expect(await write({ ...request, requested })).toEqual({ status: "refused" })
  }
  expect(state.writes).toEqual([])
  expect(await write(request)).toEqual({ status: "ok", value: "accepted" })
  expect(state.writes).toEqual([expect.objectContaining({
    ...source, caller: { organization, holder: DEPENDENCIES_HOLDER }, connection: "saved", expectedHead: head, branch: "main",
  })])
  expect(await app.run((ctx) => ctx.db.query("dependencyAdditions").collect())).toMatchObject([
    { requested: [task], addedBy: "owner-1", package: name },
  ])
  expect(await app.run((ctx) => ctx.db.query("repositoryConnectorAccounts").collect())).toMatchObject([
    { mount: "sourceHost", connection: "saved", repositoryId: source.repositoryImmutableId },
  ])
  expect(state.requests.every((url) => !url.includes("untrusted.invalid"))).toBe(true)
})

test("uninstall enumerates exact mounts, but an unprotected deployment never advertises or accepts removal", async () => {
  const { read, write, state } = await fixture()
  const answer = await read(uninstall)
  expect(answer).toEqual({ status: "ok", value: { ...uninstall, mounts: ["sourceHost"], revision: expect.any(String) } })
  expect(await write({ ...support, operation: "Uninstall" })).toEqual({ status: "unsupported" })
  expect(await write({ ...uninstall, revision: answer.value.revision, mount: "sourceHost" })).toEqual({ status: "unsupported" })
  expect(state.writes).toEqual([])
})

test("a sole connected account does not create a pin, and duplicate or legacy mounts cannot authorize", async () => {
  const missing = await fixture({ noPin: true })
  expect(await missing.read(install)).toEqual({ status: "refused" })
  expect(await missing.app.run((ctx) => ctx.db.query("repositoryConnectorAccounts").collect())).toEqual([])
  expect(missing.state.proofs).toEqual([])
  expect(await (await fixture({ duplicate: true })).read(uninstall)).toEqual({ status: "refused" })
  expect(await (await fixture({ legacy: true })).read(support)).toEqual({ status: "unsupported" })
})

test("a legacy probe, withdrawn grant, expired connection or changed provider account fails closed", async () => {
  const { read, state } = await fixture()
  for (const change of [
    { legacyProbe: true }, { grants: false }, { expiresAt: 1 }, { active: false }, { account: "43" }, { attached: false },
  ]) {
    const initial = { ...state }
    Object.assign(state, change)
    expect(await read(install)).toEqual({ status: "refused" })
    Object.assign(state, initial)
  }
  expect(state.requests).toEqual([])
})

test("revocation and branch movement during the archive read invalidate the selection before writing", async () => {
  const { read, write, state } = await fixture()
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
})

test("missing, unverifiable or changed registry evidence cannot authorize an install", async () => {
  const { read, write, state } = await fixture()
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
})
