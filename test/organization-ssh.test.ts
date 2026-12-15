import { expect, test } from "bun:test"
import { convexTest } from "convex-test"
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { Bytes, Redacted } from "effect"
import { organizationSshFunctions, organizationSshTables, type OrganizationSshAuthority } from "../app/index"
import type { SignRequest } from "../app/ssh/authority"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { newConnectionKey } from "../src/deploy/convex-deployer"

const organization = "acme"
const organizationId = "tenant-1"
const account = "account-7"
const member = { organization, issuer: WORKER_ISSUER, subject: account, role: "member" as const }
const repository = { id: "acme/site", immutableId: "42", ownerImmutableId: "9" }
const git = { operation: "sign" as const, connectionId: "host:first", repository }
const file = { operation: "file" as const, namespace: "release" }
const ssh = { operation: "ssh" as const, user: "operator" }
const unavailable = "Organization SSH access is unavailable."
const expiresAt = () => Date.now() + 60_000
const currentMember: OrganizationSshAuthority["currentMember"] = async () =>
  ({ account, organization, organizationId, role: member.role, expiresAt: expiresAt() })

// The test authority alone supplies these independent permissions. No component can write grants.
const permissions: OrganizationSshAuthority = {
  currentMember,
  authorizeRepositoryUse: async ({ use }) => ({ ...use, expiresAt: expiresAt() }),
  authorizeHostUse: async ({ use }) => ({ ...use, hostKeyFingerprint: "server-key", expiresAt: expiresAt() }),
  authorizeFileUse: async ({ use }) => ({ ...use, expiresAt: expiresAt() }),
}

type Published = { organizationId: string; publicKey: string }
const ensure = makeFunctionReference<"action", {}, Published>("ssh:ensure")
const publicKeyOf = makeFunctionReference<"action", {}, (Published & { organization: string }) | null>("ssh:publicKey")
const sign = makeFunctionReference<"action", SignRequest, { signature: ArrayBuffer }>("ssh:sign")

function fixture(options: { authority?: OrganizationSshAuthority | null; organization?: string } = {}) {
  const state = {
    connectionKey: Redacted.value(newConnectionKey()) as string | undefined,
    enabled: true, attached: true, canRead: true, providerAccountId: "host-1",
    resource: {
      ...repository, organization, name: "site", visibility: "private", defaultBranch: "main",
      protected: true, url: "https://example.test/acme/site",
    },
    reads: [] as Array<{ connection: string; caller: { organization: string; holder: string }; id: string }>,
  }
  const config = {
    organization: options.organization ?? organization, organizationId,
    installed: [{ mount: "host", identity: { system: "example", name: "Host", connect: null } }],
    components: componentsGeneric(), readConnectionKey: () => state.connectionKey,
    authority: options.authority === null ? undefined : options.authority ?? permissions,
  }
  const functions = organizationSshFunctions({ ...config, module: "ssh" })
  const app = convexTest(defineSchema(organizationSshTables), {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/ssh.ts": async () => functions,
    "./convex/other.ts": async () => organizationSshFunctions({ ...config, module: "other", organizationId: "tenant-2" }),
    "./convex/renamed.ts": async () => organizationSshFunctions({ ...config, module: "renamed", organization: "renamed" }),
  })
  app.registerComponent("host", defineSchema({}), {
    "./host/_generated/api.ts": async () => ({}),
    "./host/connection.ts": async () => ({
      types: queryGeneric({ args: {}, handler: () => [{ provider: "git-host", type: "repository", permissions: ["read"] }] }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: (_ctx, args) => args.organization !== organization || !state.attached ? [] :
          ["first", "second"].map((connection) => ({
            connection, account: { name: "display", id: connection === "first" ? state.providerAccountId : "host-2" },
            expiresAt: null, resources: state.enabled ? [{ provider: "git-host", resourceType: "repository" }] : [],
          })),
      }),
    }),
    "./host/repositories.ts": async () => ({
      get: actionGeneric({
        args: { connection: v.string(), caller: v.object({ organization: v.string(), holder: v.string() }), id: v.string() },
        handler: (_ctx, args) => {
          state.reads.push(args)
          return state.canRead ? { status: "found", resource: state.resource }
            : { status: "refused", code: "accessDenied", reason: "private diagnostic" }
        },
      }),
    }),
  })
  const person = app.withIdentity({ ...member, organization: config.organization })
  const rows = () => app.run((ctx) => ctx.db.query("organizationSshKeys").collect())
  return { app, person, state, functions, rows, provision: () => app.action(ensure, {}) }
}

const text = (value: string) => new TextEncoder().encode(value)
function field(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? text(value) : value
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Bytes.concat([length, bytes])
}
const blob = (line: string) => Uint8Array.from(Buffer.from(line.split(" ")[1]!, "base64"))
const signedFile = (namespace: string) => Bytes.concat([
  text("SSHSIG"), field(namespace), field(""), field("sha512"), field(new Uint8Array(64).fill(17)),
]).buffer
const authentication = (input: { publicKey: string; user: string }) => Bytes.concat([
  field(new Uint8Array(32).fill(29)), Uint8Array.of(50), field(input.user), field("ssh-connection"),
  field("publickey"), Uint8Array.of(1), field("ssh-ed25519"), field(blob(input.publicKey)),
]).buffer

async function verify(input: { request: SignRequest; signature: ArrayBuffer }) {
  const { publicKey, data } = input.request
  const bytes = new Uint8Array(input.signature)
  const raw = bytes.slice(-64)
  expect(bytes).toEqual(Bytes.concat([field("ssh-ed25519"), field(raw)]))
  const key = await crypto.subtle.importKey("raw", blob(publicKey).slice(-32), "Ed25519", false, ["verify"])
  expect(await crypto.subtle.verify("Ed25519", key, raw, data)).toBe(true)
  expect(await crypto.subtle.verify("Ed25519", key, raw, new Uint8Array(1))).toBe(false)
}

test("only internal provisioning creates a key, concurrent callers get the stored winner and login reads only public fields", async () => {
  const { app, person, rows, functions, provision } = fixture()
  for (const fn of [functions.ensure, functions.store, functions.lookup, functions.sealedKey]) expect(fn.isInternal).toBe(true)
  expect(await person.action(publicKeyOf, {})).toBeNull()
  expect(await rows()).toHaveLength(0)
  const results = await Promise.all([provision(), provision(), provision()])
  const first = results[0]!
  expect(first.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]{68} jive\.sh$/)
  expect(results).toEqual([first, first, first])
  expect(await provision()).toEqual(first)
  expect(await person.action(publicKeyOf, {})).toEqual({ organization, organizationId, publicKey: first.publicKey })
  const stored = await rows()
  expect(stored).toHaveLength(1)
  expect(stored[0]!.keyVersion).toBe(1)
  expect(stored[0]!.sealed).toMatch(/^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/)
  expect(Object.keys(stored[0]!).sort()).toEqual(["_creationTime", "_id", "keyVersion", "organizationId", "publicKey", "sealed"])
  expect(await app.action(makeFunctionReference<"action">("renamed:ensure"), {})).toEqual(first)
  const other = await app.action(makeFunctionReference<"action", {}, Published>("other:ensure"), {})
  expect(other.publicKey).not.toBe(first.publicKey)
  expect(await rows()).toHaveLength(2)
  await expect(person.action(makeFunctionReference<"action">("other:publicKey"), {})).rejects.toThrow(unavailable)
})

test("an unusable deployment key cannot create or replace an organization key", async () => {
  const { state, provision, rows, person } = fixture()
  const saved = state.connectionKey
  state.connectionKey = undefined
  await expect(provision()).rejects.toThrow(unavailable)
  expect(await rows()).toHaveLength(0)
  state.connectionKey = saved
  const original = await provision()
  const request = { publicKey: original.publicKey, use: file, data: signedFile(file.namespace) }
  for (const replacement of [undefined, saved!.replace(/^1:/, "2:"), Redacted.value(newConnectionKey())]) {
    state.connectionKey = replacement
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
    expect(await provision()).toEqual(original)
  }
  state.connectionKey = saved
  await verify({ request, ...await person.action(sign, request) })
})

test("a sealed key cannot move to a different tenant or a different public key", async () => {
  const { app, provision, rows, person } = fixture()
  const foreign = await app.action(makeFunctionReference<"action", {}, Published>("other:ensure"), {})
  const source = (await rows())[0]!
  await expect(app.mutation(makeFunctionReference<"mutation">("ssh:store"), {
    ...foreign, sealed: source.sealed, keyVersion: source.keyVersion,
  })).rejects.toThrow(unavailable)
  expect(await rows()).toHaveLength(1)
  const own = await provision()
  const target = (await rows()).find((row) => row.organizationId === own.organizationId)!
  for (const sealed of [source.sealed, target.sealed]) {
    await app.run((ctx) => ctx.db.patch(target._id, { sealed, publicKey: foreign.publicKey }))
    await expect(person.action(sign, { publicKey: foreign.publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  }
})

test("a rename changes the login name without replacing the key or accepting the old identity", async () => {
  let currentName = organization
  const { app, person, provision } = fixture({ authority: {
    currentMember: async () => ({ organization: currentName, organizationId, account, role: member.role, expiresAt: expiresAt() }),
  } })
  const published = await provision()
  expect(await person.action(publicKeyOf, {})).toEqual({ ...published, organization })
  currentName = "renamed"
  await expect(person.action(publicKeyOf, {})).rejects.toThrow(unavailable)
  const renamed = makeFunctionReference<"action">("renamed:publicKey")
  await expect(person.action(renamed, {})).rejects.toThrow(unavailable)
  expect(await app.withIdentity({ ...member, organization: currentName }).action(renamed, {}))
    .toEqual({ ...published, organization: currentName })
})

test("a live session must match the exact organization, role and account even with a cached key", async () => {
  const { app, provision, state } = fixture()
  const { publicKey } = await provision()
  const request = { publicKey, data: signedFile("git"), use: git }
  const identities = [
    { ...member, issuer: "untrusted" }, { ...member, organization: "ACME" }, { ...member, organization: "../acme" },
    { ...member, organization: "old-name" }, { ...member, subject: "other" }, { ...member, role: "owner" },
    { ...member, device: "machine" }, { ...member, purpose: "work" }, { ...member, issuer: "https://token.actions.githubusercontent.com" },
  ]
  for (const actor of [app, ...identities.map((identity) => app.withIdentity(identity))]) {
    await expect(actor.action(publicKeyOf, {})).rejects.toThrow(unavailable)
    await expect(actor.action(sign, request)).rejects.toThrow(unavailable)
  }
  expect(state.reads).toHaveLength(0)
})

test("no authority, revoked membership and expired sessions deny reads and signing without revealing a diagnostic", async () => {
  for (const authority of [null, { currentMember: async () => null },
    { currentMember: async () => ({ account, organization, organizationId, role: member.role, expiresAt: Date.now() - 1 }) },
    { currentMember: async () => { throw new Error("private diagnostic") } }]) {
    const { person, provision } = fixture({ authority })
    const { publicKey } = await provision()
    await expect(person.action(publicKeyOf, {})).rejects.toThrow(unavailable)
    await expect(person.action(sign, { publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  }
})

test("login withholds a public key when membership ends during the read", async () => {
  let checked = false
  const { person, provision } = fixture({ authority: {
    currentMember(input) {
      if (checked) return Promise.resolve(null)
      checked = true
      return currentMember(input)
    },
  } })
  await provision()
  await expect(person.action(publicKeyOf, {})).rejects.toThrow(unavailable)
})

test("an organization named account uses its stable ID, never a local key filename as identity", async () => {
  const { person, provision } = fixture({ organization: "account", authority: {
    ...permissions,
    currentMember: async () => ({ organization: "account", organizationId, account, role: member.role, expiresAt: expiresAt() }),
  } })
  const published = await provision()
  expect(await person.action(publicKeyOf, {})).toEqual({ ...published, organization: "account" })
  const request = { publicKey: published.publicKey, use: file, data: signedFile(file.namespace) }
  await verify({ request, ...await person.action(sign, request) })
  await expect(person.action(sign, { ...request, publicKey: "~/.jive/ssh/account.pub" })).rejects.toThrow(unavailable)
})

test("the same organization key signs Git and authenticates transport across connections using the caller's current read grant", async () => {
  const { person, provision, state } = fixture()
  const { publicKey } = await provision()
  for (const operation of ["sign", "fetch", "push"] as const) {
    const connection = operation === "sign" ? "first" : "second"
    const request = {
      publicKey, use: { ...git, operation, connectionId: `host:${connection}` },
      data: operation === "sign" ? signedFile("git") : authentication({ publicKey, user: "git" }),
    }
    const response = await person.action(sign, request)
    expect(Object.keys(response)).toEqual(["signature"])
    await verify({ request, ...response })
    const expected = { connection, caller: { organization, holder: `account:${account}` }, id: repository.id }
    expect(state.reads.splice(0)).toEqual([expected, expected])
  }
})

test("repository reads cannot substitute for an operation grant, even for a matching repository", async () => {
  const { person, provision, state } = fixture({ authority: { currentMember } })
  const { publicKey } = await provision()
  await expect(person.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(0)
})

test("a detached or disabled connection, denied read, rename, transfer or replacement prevents signing", async () => {
  const { person, provision, state } = fixture()
  const { publicKey } = await provision()
  const request = { publicKey, use: git, data: signedFile("git") }
  for (const connectionId of ["missing:first", "host:foreign", "host:"]) {
    await expect(person.action(sign, { ...request, use: { ...git, connectionId } })).rejects.toThrow(unavailable)
  }
  for (const flag of ["attached", "enabled", "canRead"] as const) {
    state[flag] = false
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
    state[flag] = true
  }
  const original = state.resource
  for (const change of [{ id: "acme/other" }, { name: "other" }, { organization: "foreign" },
    { immutableId: "123" }, { ownerImmutableId: "987" }]) {
    state.resource = { ...original, ...change }
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  }
})

test("an authority decision for different bytes, operation, caller, key or repository cannot be replayed", async () => {
  for (const change of [
    { account: "other" }, { organizationId: "tenant-2" }, { organization: "other" }, { role: "owner" as const },
    { connectionId: "host:second" }, { providerAccountId: "host-2" }, { operation: "push" as const },
    { repository: { ...repository, immutableId: "71" } }, { repository: { ...repository, ownerImmutableId: "2" } },
    { repository: { ...repository, id: "acme/other" } }, { publicKey: "different" }, { data: signedFile("another") },
    { expiresAt: Date.now() - 1 },
  ]) {
    const { person, provision } = fixture({ authority: { currentMember,
      authorizeRepositoryUse: async ({ use }) => ({ ...use, expiresAt: expiresAt(), ...change }),
    } })
    const { publicKey } = await provision()
    await expect(person.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
  }
})

test("changes while signing withhold the signature and the next call must reauthorize", async () => {
  for (const change of ["membership", "grant", "repository", "read", "connection", "deployment"]) {
    let revoked = false
    const { person, provision, state } = fixture({ authority: {
      currentMember: (input) => revoked && change === "membership" ? Promise.resolve(null) : currentMember(input),
      authorizeRepositoryUse: async ({ use }) => {
        if (revoked && change === "grant") return null
        revoked = true
        if (change === "repository") state.resource.immutableId = "replacement"
        if (change === "read") state.canRead = false
        if (change === "connection") state.providerAccountId = "replacement"
        if (change === "deployment" && use.providerAccountId === "host-1") state.connectionKey = Redacted.value(newConnectionKey())
        return { ...use, expiresAt: expiresAt() }
      },
    } })
    const { publicKey } = await provision()
    const request = { publicKey, use: git, data: signedFile("git") }
    await expect(person.action(sign, request)).rejects.toThrow(unavailable)
    if (change === "membership" || change === "grant") await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  }
})

test("direct SSH agent requests and explicit file signatures need no repository and use only their own grants", async () => {
  const authority = { currentMember, authorizeHostUse: permissions.authorizeHostUse, authorizeFileUse: permissions.authorizeFileUse }
  const { person, provision, state } = fixture({ authority })
  const { publicKey } = await provision()
  const hostRequest = { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user }) }
  const fileRequest = { publicKey, use: file, data: signedFile(file.namespace) }
  for (const request of [hostRequest, fileRequest]) await verify({ request, ...await person.action(sign, request) })
  await expect(person.action(sign, { publicKey, use: git, data: signedFile("git") })).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(0)
})

test("direct server and file permissions are independent and scoped to the exact user or namespace", async () => {
  const hostOnly = fixture({ authority: { currentMember, authorizeHostUse: permissions.authorizeHostUse } })
  const fileOnly = fixture({ authority: { currentMember, authorizeFileUse: permissions.authorizeFileUse } })
  const wrongTarget = fixture({ authority: {
    currentMember,
    authorizeHostUse: async ({ use }) => ({ ...use, user: "someone-else", hostKeyFingerprint: "server-key", expiresAt: expiresAt() }),
    authorizeFileUse: async ({ use }) => ({ ...use, namespace: "another", expiresAt: expiresAt() }),
  } })
  for (const app of [hostOnly, fileOnly, wrongTarget]) {
    const { publicKey } = await app.provision()
    const hostRequest = { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user }) }
    const fileRequest = { publicKey, use: file, data: Bytes.concat([
      text("SSHSIG"), field(file.namespace), field(""), field("sha256"), field(new Uint8Array(32).fill(23)),
    ]).buffer }
    if (app === hostOnly) await verify({ request: hostRequest, ...await app.person.action(sign, hostRequest) })
    else await expect(app.person.action(sign, hostRequest)).rejects.toThrow(unavailable)
    if (app === fileOnly) await verify({ request: fileRequest, ...await app.person.action(sign, fileRequest) })
    else await expect(app.person.action(sign, fileRequest)).rejects.toThrow(unavailable)
    expect(app.state.reads).toHaveLength(0)
  }
})

test("Git authority alone cannot sign files or authenticate to a server, including the git user", async () => {
  const { person, provision, state } = fixture({ authority: { currentMember, authorizeRepositoryUse: permissions.authorizeRepositoryUse } })
  const { publicKey } = await provision()
  for (const user of ["git", ssh.user]) {
    await expect(person.action(sign, { publicKey, use: { ...ssh, user }, data: authentication({ publicKey, user }) })).rejects.toThrow(unavailable)
  }
  await expect(person.action(sign, { publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  expect(state.reads).toHaveLength(0)
})

test("the proven host must stay the same and a file grant must still be live at delivery", async () => {
  let hostReads = 0
  let fileReads = 0
  const { provision, person } = fixture({ authority: {
    currentMember,
    authorizeHostUse: async ({ use }) => ({ ...use, hostKeyFingerprint: `host-${++hostReads}`, expiresAt: expiresAt() }),
    authorizeFileUse: async ({ use }) => ++fileReads === 1 ? { ...use, expiresAt: expiresAt() } : null,
  } })
  const { publicKey } = await provision()
  await expect(person.action(sign, { publicKey, use: ssh, data: authentication({ publicKey, user: ssh.user }) })).rejects.toThrow(unavailable)
  await expect(person.action(sign, { publicKey, use: file, data: signedFile(file.namespace) })).rejects.toThrow(unavailable)
  expect(hostReads).toBe(2)
  expect(fileReads).toBe(2)
})

test("even a permissive fixture cannot sign arbitrary data, switch keys or cross the SSH and Git namespaces", async () => {
  const { app, person, provision } = fixture()
  const { publicKey } = await provision()
  const other = await app.action(makeFunctionReference<"action", {}, Published>("other:ensure"), {})
  const transport = authentication({ publicKey, user: "git" })
  const requests: SignRequest[] = [
    { publicKey, use: git, data: text("anything").buffer },
    { publicKey, use: git, data: transport },
    { publicKey, use: git, data: signedFile("file") },
    { publicKey, use: git, data: Bytes.concat([new Uint8Array(signedFile("git")), Uint8Array.of(1)]).buffer },
    { publicKey, use: { ...git, operation: "fetch" }, data: signedFile("git") },
    { publicKey, use: { ...git, operation: "push" }, data: authentication({ publicKey: other.publicKey, user: "git" }) },
    { publicKey: other.publicKey, use: git, data: signedFile("git") },
    { publicKey, use: ssh, data: authentication({ publicKey, user: "root" }) },
    { publicKey, use: ssh, data: signedFile("release") },
    { publicKey, use: file, data: signedFile("other") },
    { publicKey, use: { operation: "file", namespace: "git" }, data: signedFile("git") },
  ]
  for (const request of requests) await expect(person.action(sign, request)).rejects.toThrow(unavailable)
  await expect(person.action(makeFunctionReference<"action">("ssh:sign"), {
    ...requests[0], data: signedFile("git"), caller: { holder: "account:other" },
  })).rejects.toThrow()
})
