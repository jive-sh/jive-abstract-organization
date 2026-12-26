import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { defineSchema, getFunctionName, makeFunctionReference } from "convex/server"
import { convexTest } from "convex-test"
import {
  DEFAULT_KEYS_MODULE,
  keyFunctions,
  keyTables,
  openOrganizationKey,
  passkeyKeyBinding,
  sealOrganizationKey,
  signOrganizationPasskey,
  signOrganizationSsh,
  SSH_KEY_COMMENT,
  sshKeyBinding,
  withKeyComment,
} from "../app/keys/index"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { workflowHolder } from "../app/compute/launcher-tables"
import { GITHUB_ACTIONS_ISSUER } from "./github-pipeline"
import schema from "./keys/convex/schema"

const ORGANIZATION = "acme"
const OWN_ISSUER = "https://acme.convex.site"

const makeConnectionKey = (version = 1): string =>
  `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`

const appModules: Record<string, () => Promise<any>> = {
  "./convex/_generated/api.ts": async () => ({}),
  "./convex/schema.ts": () => import("./keys/convex/schema"),
  "./convex/keys.ts": () => import("./keys/convex/keys"),
  "./convex/keysNoWorkers.ts": () => import("./keys/convex/keysNoWorkers"),
}

const refs = (moduleName: "keys" | "keysNoWorkers" = "keys") => ({
  initialize: makeFunctionReference<"action">(`${moduleName}:initialize`),
  createPasskey: makeFunctionReference<"action">(`${moduleName}:createPasskey`),
  lookupPasskey: makeFunctionReference<"query">(`${moduleName}:lookupPasskey`),
  listPasskeys: makeFunctionReference<"query">(`${moduleName}:listPasskeys`),
  signPasskeyAssertion: makeFunctionReference<"action">(`${moduleName}:signPasskeyAssertion`),
  sshPublicKey: makeFunctionReference<"query">(`${moduleName}:sshPublicKey`),
  signWithSshKey: makeFunctionReference<"action">(`${moduleName}:signWithSshKey`),
  lookupPasskeyInternal: makeFunctionReference<"query">(`${moduleName}:lookupPasskeyInternal`),
  signSshInternal: makeFunctionReference<"action">(`${moduleName}:signSshInternal`),
})

const fn = refs("keys")
const fnNoWorkers = refs("keysNoWorkers")

const person = (account: string, role: string, organization = ORGANIZATION) => ({
  issuer: WORKER_ISSUER,
  subject: account,
  organization,
  role,
})

const jiveWorker = (workflows: Array<string>, purpose = "work", organization = ORGANIZATION, device = "device-1") => ({
  issuer: WORKER_ISSUER,
  subject: device,
  organization,
  purpose,
  device,
  deviceName: `machine ${device}`,
  workflows,
})

const managedWorker = (workflows: Array<string>, organization = ORGANIZATION, device = "device-1") => ({
  issuer: OWN_ISSUER,
  subject: device,
  organization,
  purpose: "work",
  workerKind: "managed",
  device,
  deviceName: `managed ${device}`,
  workflows,
})

const computeWorker = (workflow: string, workerId = "pool/w1", organization = ORGANIZATION) => ({
  issuer: OWN_ISSUER,
  subject: `compute:${workerId}`,
  organization,
  purpose: "work",
  device: `compute:${workerId}`,
  deviceName: `compute worker ${workerId}`,
  workflows: [workflow],
})

const githubJob = {
  issuer: GITHUB_ACTIONS_ISSUER,
  repository_id: "42",
  repository_owner_id: "1001",
  repository: "acme/app",
  workflow_ref: "acme/app/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
  ref: "refs/heads/main",
  event_name: "push",
  runner_environment: "github-hosted",
  environment: "Production",
  iat: Math.floor(Date.now() / 1000),
}

const tagOf = async (call: Promise<unknown>): Promise<string> => {
  try {
    await call
  } catch (error) {
    return (error as { data?: { tag?: string } }).data?.tag ?? String(error)
  }
  return "allowed"
}

/** The bytes of a WebAuthn assertion for `rpId`: its hash, the flags and counter, and the client data's hash. */
const assertionFor = (rpId: string, text = "challenge"): ArrayBuffer => {
  const sha256 = (value: string) => [...new Bun.CryptoHasher("sha256").update(value).digest()]
  return new Uint8Array([...sha256(rpId), 0x05, 0, 0, 0, 0, ...sha256(text)]).buffer
}
const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).slice().buffer

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0))

/** Verifies raw 64-byte ECDSA P-256 SHA-256 `r||s` signature against SPKI base64 public key. */
const verifyP256Signature = async (publicKeySpki: string, data: ArrayBuffer, signature: ArrayBuffer): Promise<boolean> => {
  const key = await crypto.subtle.importKey(
    "spki",
    fromBase64(publicKeySpki),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  )
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, data)
}

/** Reads length-prefixed RFC 4251 wire strings from a buffer. */
const readSshStrings = (buffer: Uint8Array): Array<Uint8Array> => {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const parts: Array<Uint8Array> = []
  let offset = 0
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset)
    offset += 4
    parts.push(buffer.subarray(offset, offset + length))
    offset += length
  }
  return parts
}

/** Verifies RFC 8709 `ssh-ed25519` wire signature against an OpenSSH `authorized_keys` line. */
const verifySshSignature = async (publicKeyLine: string, data: ArrayBuffer, wireSignature: ArrayBuffer): Promise<boolean> => {
  const [alg, blobB64, comment] = publicKeyLine.split(" ")
  expect(alg).toBe("ssh-ed25519")
  expect(comment).toBe(SSH_KEY_COMMENT)
  const [keyAlgBytes, rawPubKey] = readSshStrings(fromBase64(blobB64!))
  expect(new TextDecoder().decode(keyAlgBytes)).toBe("ssh-ed25519")
  expect(rawPubKey!.byteLength).toBe(32)

  const [sigAlgBytes, rawSig] = readSshStrings(new Uint8Array(wireSignature))
  expect(new TextDecoder().decode(sigAlgBytes)).toBe("ssh-ed25519")
  expect(rawSig!.byteLength).toBe(64)

  const key = await crypto.subtle.importKey("raw", rawPubKey!.slice(), { name: "Ed25519" }, false, ["verify"])
  return await crypto.subtle.verify({ name: "Ed25519" }, key, rawSig!.slice(), data)
}

let t: ReturnType<typeof convexTest>

const owner = () => t.withIdentity(person("account-owner", "owner"))
const member = () => t.withIdentity(person("account-member", "member"))

const seedComputeLaunch = async (overrides: Partial<{
  worker: string
  workflow: string
  state: "starting" | "running" | "ended"
  result: string | undefined
  deadline: number
  receiptOrg: string
}> = {}) => {
  const workerId = overrides.worker ?? "pool/w1"
  const workflow = overrides.workflow ?? "publishing"
  await t.run(async (ctx) => {
    await ctx.db.insert("computeLaunches", {
      worker: workerId,
      connection: "c1",
      holder: workflowHolder(workflow),
      workflow,
      resource: "machines",
      state: overrides.state ?? "running",
      deadline: overrides.deadline ?? Date.now() + 60_000,
      startedAt: Date.now(),
      ...(overrides.result === undefined ? {} : { result: overrides.result }),
      receipt: {
        organization: overrides.receiptOrg ?? ORGANIZATION,
        pool: "pool",
        getBound: "handle:get",
        removeBound: "handle:remove",
      },
    })
  })
}

beforeEach(() => {
  process.env["CONNECTION_KEY"] = makeConnectionKey(1)
  process.env["CONVEX_SITE_URL"] = OWN_ISSUER
  t = convexTest(schema, appModules)
})

afterEach(() => {
  delete process.env["CONNECTION_KEY"]
  delete process.env["CONVEX_SITE_URL"]
})

describe("visibility and configuration", () => {
  test("public APIs are public and internal initialization, signing and storage helpers are strictly internal", () => {
    const fns = keyFunctions({ organization: ORGANIZATION })
    for (const name of ["createPasskey", "lookupPasskey", "listPasskeys", "signPasskeyAssertion", "sshPublicKey", "signWithSshKey"] as const) {
      expect((fns[name] as any).isPublic).toBe(true)
    }
    for (const name of [
      "initialize",
      "lookupPasskeyInternal",
      "signSshInternal",
      "_keyState",
      "_storePasskeyKey",
      "_storePasskeyCredential",
      "_passkeyForSigning",
      "_storeSshKey",
      "_sshForSigning",
    ] as const) {
      expect((fns[name] as any).isInternal).toBe(true)
    }
    expect(Object.values(fns.references).map((ref) => getFunctionName(ref as any)).sort()).toEqual([
      `${DEFAULT_KEYS_MODULE}:initialize`,
      `${DEFAULT_KEYS_MODULE}:lookupPasskeyInternal`,
      `${DEFAULT_KEYS_MODULE}:signSshInternal`,
    ])
  })

  test("refuses invalid rpId in workerPasskeyRpIds at configuration time", () => {
    expect(() => keyFunctions({ organization: ORGANIZATION, workerPasskeyRpIds: { publishing: ["https://www.npmjs.com"] } })).toThrow()
  })
})

describe("key initialization and sealing", () => {
  test("initialize creates the P-256 passkey root key and Ed25519 SSH key once and is idempotent without rotating", async () => {
    expect(await owner().query(fn.sshPublicKey, {})).toBeNull()

    const first = await t.action(fn.initialize, {})
    expect(first.created).toEqual({ passkeyKey: true, sshKey: true })
    expect(fromBase64(first.passkeyPublicKeySpki).byteLength).toBe(91)
    expect(first.sshPublicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ jive\.sh$/)
    expect(withKeyComment("ssh-ed25519 AAAA old@host")).toBe("ssh-ed25519 AAAA jive.sh")

    const second = await t.action(fn.initialize, {})
    expect(second).toEqual({
      passkeyPublicKeySpki: first.passkeyPublicKeySpki,
      sshPublicKey: first.sshPublicKey,
      created: { passkeyKey: false, sshKey: false },
    })

    // Verify private keys are stored sealed (never plaintext PKCS#8) and no public response leaks key material.
    const passkeyRows = await t.run((ctx) => ctx.db.query("organizationPasskeyKeys").collect())
    const sshRows = await t.run((ctx) => ctx.db.query("organizationSshKeys").collect())
    expect(passkeyRows).toHaveLength(1)
    expect(sshRows).toHaveLength(1)
    expect(passkeyRows[0]!.sealedPrivateKey).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(sshRows[0]!.sealedPrivateKey).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(passkeyRows[0]!.keyVersion).toBe(1)
    expect(sshRows[0]!.keyVersion).toBe(1)
    expect(Object.keys(first).sort()).toEqual(["created", "passkeyPublicKeySpki", "sshPublicKey"])
  })

  test("sealing uses explicit context bindings so ciphertext cannot cross organizations or key purposes", async () => {
    const key = process.env["CONNECTION_KEY"]
    const sealed = await sealOrganizationKey(key, "secret-pkcs8", passkeyKeyBinding("acme"))
    expect(await openOrganizationKey(key, sealed, passkeyKeyBinding("acme"))).toBe("secret-pkcs8")
    expect(await tagOf(openOrganizationKey(key, sealed, passkeyKeyBinding("other")))).toBe("KeyUnusable")
    expect(await tagOf(openOrganizationKey(key, sealed, sshKeyBinding("acme")))).toBe("KeyUnusable")
    expect(await tagOf(openOrganizationKey(key, sealed, JSON.stringify(["acme", "npm"])))).toBe("KeyUnusable")
    expect(await tagOf(openOrganizationKey(makeConnectionKey(2), sealed, passkeyKeyBinding("acme")))).toBe("KeyUnusable")
    expect(await tagOf(openOrganizationKey(undefined, sealed, passkeyKeyBinding("acme")))).toBe("KeyUnusable")
  })

  test("missing CONNECTION_KEY refuses initialization and signing without storing unsealed material", async () => {
    delete process.env["CONNECTION_KEY"]
    expect(await tagOf(t.action(fn.initialize, {}))).toBe("KeyUnusable")
    expect(await t.run((ctx) => ctx.db.query("organizationPasskeyKeys").collect())).toEqual([])
    expect(await t.run((ctx) => ctx.db.query("organizationSshKeys").collect())).toEqual([])
  })
})

describe("passkey creation, lookup, listing and assertion signing", () => {
  test("createPasskey reuses the single org P-256 key across sites, is idempotent per rpId, and returns public metadata only", async () => {
    const initialized = await t.action(fn.initialize, {})
    const npm = await owner().action(fn.createPasskey, {
      rpId: "www.npmjs.com",
      origin: "https://www.npmjs.com",
      challenge: "Y2hhbGxlbmdl",
    })
    expect(Object.keys(npm).sort()).toEqual(["credentialId", "publicKeySpki", "rpId"])
    expect(npm.rpId).toBe("www.npmjs.com")
    expect(npm.publicKeySpki).toBe(initialized.passkeyPublicKeySpki)
    expect(npm.credentialId).toMatch(/^[A-Za-z0-9_-]{22}$/)

    // Idempotent for the same rpId.
    const npmAgain = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    expect(npmAgain).toEqual(npm)

    // Second site gets a distinct credentialId backed by the exact same org P-256 public key.
    const gh = await owner().action(fn.createPasskey, {
      rpId: "github.com",
      origin: "https://sub.github.com",
      challenge: bytes("raw-challenge"),
    })
    expect(gh.rpId).toBe("github.com")
    expect(gh.publicKeySpki).toBe(initialized.passkeyPublicKeySpki)
    expect(gh.credentialId).not.toBe(npm.credentialId)

    // Localhost HTTP origin allowed only for rpId === "localhost".
    const local = await owner().action(fn.createPasskey, { rpId: "localhost", origin: "http://localhost:3000" })
    expect(local.rpId).toBe("localhost")
    expect(local.publicKeySpki).toBe(initialized.passkeyPublicKeySpki)

    // Lookup and list return public metadata only.
    expect(await member().query(fn.lookupPasskey, { rpId: "www.npmjs.com" })).toEqual(npm)
    expect(await member().query(fn.lookupPasskey, { rpId: "unregistered.example" })).toBeNull()
    expect(await member().query(fn.listPasskeys, {})).toEqual([gh, local, npm])
  })

  test("createPasskey lazily creates the single org P-256 root key when initialize has not run yet, and later initialize preserves it", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    const initialized = await t.action(fn.initialize, {})
    expect(initialized.created).toEqual({ passkeyKey: false, sshKey: true })
    expect(initialized.passkeyPublicKeySpki).toBe(npm.publicKeySpki)
  })

  test("owner signs passkey assertions with raw ECDSA r||s signature that verifies against publicKeySpki", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    const payload = assertionFor("www.npmjs.com")
    const signed = await owner().action(fn.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: npm.credentialId,
      signedBytes: payload,
    })
    expect(Object.keys(signed)).toEqual(["signature"])
    expect(signed.signature.byteLength).toBe(64)
    expect(await verifyP256Signature(npm.publicKeySpki, payload, signed.signature)).toBe(true)
    expect(await verifyP256Signature(npm.publicKeySpki, bytes("tampered"), signed.signature)).toBe(false)
  })

  test("cross-rpId credential and unknown credential are refused on signPasskeyAssertion", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    await owner().action(fn.createPasskey, { rpId: "github.com" })
    expect(await tagOf(owner().action(fn.signPasskeyAssertion, {
      rpId: "github.com",
      credentialId: npm.credentialId,
      signedBytes: bytes("assertion"),
    }))).toBe("PasskeyNotFound")
    expect(await tagOf(owner().action(fn.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: "AAAAAAAAAAAAAAAAAAAAAA",
      signedBytes: bytes("assertion"),
    }))).toBe("PasskeyNotFound")
  })

  test.each([
    { name: "empty rpId", rpId: "" },
    { name: "scheme in rpId", rpId: "https://www.npmjs.com" },
    { name: "port in rpId", rpId: "www.npmjs.com:443" },
    { name: "path in rpId", rpId: "www.npmjs.com/login" },
    { name: "uppercase rpId", rpId: "WWW.NPMJS.COM" },
    { name: "whitespace in rpId", rpId: "www.npmjs.com " },
    { name: "leading dot", rpId: ".npmjs.com" },
    { name: "double dot", rpId: "www..npmjs.com" },
    { name: "IPv4 literal", rpId: "127.0.0.1" },
    { name: "overlong rpId", rpId: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.${"e".repeat(15)}.example` },
  ])("refuses invalid rpId: $name", async ({ rpId }) => {
    expect(await tagOf(owner().action(fn.createPasskey, { rpId }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().query(fn.lookupPasskey, { rpId }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.signPasskeyAssertion, {
      rpId,
      credentialId: "AAAAAAAAAAAAAAAAAAAAAA",
      signedBytes: bytes("x"),
    }))).toBe("KeyInputRefused")
  })

  test.each([
    { name: "mismatched domain origin", rpId: "www.npmjs.com", origin: "https://evil.com" },
    { name: "suffix-spoofed domain origin", rpId: "www.npmjs.com", origin: "https://evil-www.npmjs.com" },
    { name: "http origin on non-localhost", rpId: "www.npmjs.com", origin: "http://www.npmjs.com" },
    { name: "origin with path", rpId: "www.npmjs.com", origin: "https://www.npmjs.com/settings" },
    { name: "not a URL", rpId: "www.npmjs.com", origin: "not-a-url" },
  ])("refuses invalid origin on createPasskey: $name", async ({ rpId, origin }) => {
    expect(await tagOf(owner().action(fn.createPasskey, { rpId, origin }))).toBe("KeyInputRefused")
  })

  test("refuses to sign anything but an assertion for the credential's own site", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    await owner().action(fn.createPasskey, { rpId: "github.com" })
    const sign = (signedBytes: ArrayBuffer) => tagOf(owner().action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes }))
    // One key backs every passkey, so this signature would sign in at GitHub.
    expect(await sign(assertionFor("github.com"))).toBe("KeyInputRefused")
    expect(await sign(bytes("anything else"))).toBe("KeyInputRefused")
    expect(await sign(assertionFor("www.npmjs.com").slice(0, 68))).toBe("KeyInputRefused")
  })

  test("refuses invalid challenge, credentialId and signedBytes inputs", async () => {
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    expect(await tagOf(owner().action(fn.createPasskey, { rpId: "github.com", challenge: "" }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.createPasskey, { rpId: "github.com", challenge: "has space" }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.createPasskey, { rpId: "github.com", challenge: new ArrayBuffer(0) }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: "bad/id+=",
      signedBytes: bytes("x"),
    }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: npm.credentialId,
      signedBytes: new ArrayBuffer(0),
    }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.signPasskeyAssertion, {
      rpId: "www.npmjs.com",
      credentialId: npm.credentialId,
      signedBytes: new ArrayBuffer(16_385),
    }))).toBe("KeyInputRefused")
  })
})

describe("SSH public key and signing", () => {
  test("owner signs SSH payload and signature verifies against OpenSSH public key with jive.sh comment", async () => {
    expect(await tagOf(owner().action(fn.signWithSshKey, { data: bytes("ssh-auth-blob") }))).toBe("KeyNotInitialized")
    await t.action(fn.initialize, {})
    const pub = await member().query(fn.sshPublicKey, {})
    expect(pub).not.toBeNull()
    expect(Object.keys(pub!)).toEqual(["publicKey"])
    expect(pub!.publicKey.endsWith(` ${SSH_KEY_COMMENT}`)).toBe(true)

    const payload = bytes("ssh-userauth-request-payload")
    const signed = await owner().action(fn.signWithSshKey, { data: payload })
    expect(Object.keys(signed)).toEqual(["signature"])
    expect(await verifySshSignature(pub!.publicKey, payload, signed.signature)).toBe(true)
    expect(await verifySshSignature(pub!.publicKey, bytes("other"), signed.signature)).toBe(false)
  })

  test("refuses empty or oversized SSH signing payloads", async () => {
    await t.action(fn.initialize, {})
    expect(await tagOf(owner().action(fn.signWithSshKey, { data: new ArrayBuffer(0) }))).toBe("KeyInputRefused")
    expect(await tagOf(owner().action(fn.signWithSshKey, { data: new ArrayBuffer(65_537) }))).toBe("KeyInputRefused")
  })
})

describe("authentication and role/scope enforcement", () => {
  test("unauthenticated caller is refused on every public API", async () => {
    await t.action(fn.initialize, {})
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    expect(await tagOf(t.action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused")
    expect(await tagOf(t.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
    expect(await tagOf(t.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused")
    expect(await tagOf(t.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
    expect(await tagOf(t.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused")
    expect(await tagOf(t.action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused")
  })

  test("wrong organization is refused on every public API (person and worker tokens)", async () => {
    await t.action(fn.initialize, {})
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    for (const identity of [
      person("account-other", "owner", "other-org"),
      jiveWorker(["publishing"], "work", "other-org"),
      managedWorker(["publishing"], "other-org"),
      computeWorker("publishing", "pool/w1", "other-org"),
    ]) {
      const caller = t.withIdentity(identity)
      expect(await tagOf(caller.action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused")
    }
  })

  test("wrong role: member may read public metadata but is refused createPasskey, signPasskeyAssertion and signWithSshKey", async () => {
    await t.action(fn.initialize, {})
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })

    // Allowed read-only public metadata.
    expect(await member().query(fn.lookupPasskey, { rpId: "www.npmjs.com" })).toEqual(npm)
    expect(await member().query(fn.listPasskeys, {})).toEqual([npm])
    expect(await member().query(fn.sshPublicKey, {})).not.toBeNull()

    // Refused mutating/signing operations.
    expect(await tagOf(member().action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused")
    expect(await tagOf(member().action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
    expect(await tagOf(member().action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused")

    // Unknown role, GitHub Actions CI job, intake worker, and hybrid worker-with-role token are refused everywhere.
    for (const identity of [
      person("account-viewer", "viewer"),
      githubJob,
      jiveWorker(["publishing"], "intake"),
      { ...person("account-owner", "owner"), purpose: "work", device: "d1", deviceName: "x", workflows: ["reviewing"] },
    ]) {
      const caller = t.withIdentity(identity)
      expect(await tagOf(caller.action(fn.createPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused")
      expect(await tagOf(caller.action(fn.signWithSshKey, { data: bytes("a") }))).toBe("KeyAccessRefused")
    }
  })

  test("scoped automated workers may look up and sign assertions only for authorized rpIds and live compute launches", async () => {
    await t.action(fn.initialize, {})
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    const gh = await owner().action(fn.createPasskey, { rpId: "github.com" })
    await seedComputeLaunch({ worker: "pool/w1", workflow: "publishing", state: "running" })
    await seedComputeLaunch({ worker: "pool/ended", workflow: "publishing", state: "ended", result: "succeeded" })
    await seedComputeLaunch({ worker: "pool/expired", workflow: "publishing", state: "running", deadline: Date.now() - 1000 })
    await seedComputeLaunch({ worker: "pool/other-org", workflow: "publishing", state: "running", receiptOrg: "other-org" })

    // Authorized Jive worker, managed worker, and live compute worker succeed on www.npmjs.com.
    for (const identity of [
      jiveWorker(["publishing"]),
      managedWorker(["publishing"]),
      computeWorker("publishing", "pool/w1"),
    ]) {
      const worker = t.withIdentity(identity)
      expect(await worker.query(fn.lookupPasskey, { rpId: "www.npmjs.com" })).toEqual(npm)
      const payload = assertionFor("www.npmjs.com", "worker")
      const signed = await worker.action(fn.signPasskeyAssertion, {
        rpId: "www.npmjs.com",
        credentialId: npm.credentialId,
        signedBytes: payload,
      })
      expect(await verifyP256Signature(npm.publicKeySpki, payload, signed.signature)).toBe(true)

      // Refused on unauthorized rpId, passkey creation, listing, and SSH.
      expect(await tagOf(worker.query(fn.lookupPasskey, { rpId: "github.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(worker.action(fn.signPasskeyAssertion, { rpId: "github.com", credentialId: gh.credentialId, signedBytes: payload }))).toBe("KeyAccessRefused")
      expect(await tagOf(worker.action(fn.createPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(worker.query(fn.listPasskeys, {}))).toBe("KeyAccessRefused")
      expect(await tagOf(worker.query(fn.sshPublicKey, {}))).toBe("KeyAccessRefused")
      expect(await tagOf(worker.action(fn.signWithSshKey, { data: payload }))).toBe("KeyAccessRefused")
    }

    // Worker for another workflow is refused on www.npmjs.com.
    const otherWorkflow = t.withIdentity(jiveWorker(["reviewing"]))
    expect(await tagOf(otherWorkflow.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
    expect(await tagOf(otherWorkflow.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")

    // Ended, expired, wrong-org-receipt, or missing compute worker launches are refused even with a valid token.
    for (const workerId of ["pool/ended", "pool/expired", "pool/other-org", "pool/missing"]) {
      const deadCompute = t.withIdentity(computeWorker("publishing", workerId))
      expect(await tagOf(deadCompute.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
      expect(await tagOf(deadCompute.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
    }

    // Default module without workerPasskeyRpIds refuses every worker.
    const workerOnDefault = t.withIdentity(jiveWorker(["publishing"]))
    expect(await tagOf(workerOnDefault.query(fnNoWorkers.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
    expect(await tagOf(workerOnDefault.action(fnNoWorkers.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
  })

  test("compute worker fails closed when computeLauncherTables is absent from the organization schema", async () => {
    const minimalSchema = defineSchema({ ...keyTables })
    const minimal = convexTest(minimalSchema, {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/schema.ts": async () => ({ default: minimalSchema }),
      "./convex/keys.ts": () => import("./keys/convex/keys"),
    })
    const npm = await minimal.withIdentity(person("account-owner", "owner")).action(fn.createPasskey, { rpId: "www.npmjs.com" })
    const compute = minimal.withIdentity(computeWorker("publishing", "pool/w1"))
    expect(await tagOf(compute.query(fn.lookupPasskey, { rpId: "www.npmjs.com" }))).toBe("KeyAccessRefused")
    expect(await tagOf(compute.action(fn.signPasskeyAssertion, { rpId: "www.npmjs.com", credentialId: npm.credentialId, signedBytes: bytes("a") }))).toBe("KeyAccessRefused")
  })
})

describe("internal org-server signing helpers (no HTTP loopback)", () => {
  test("signOrganizationPasskey, lookupPasskeyInternal and signSshInternal work directly inside the org deployment", async () => {
    const initialized = await t.action(fn.initialize, {})
    const npm = await owner().action(fn.createPasskey, { rpId: "www.npmjs.com" })
    await owner().action(fn.createPasskey, { rpId: "github.com" })

    expect(await t.query(fn.lookupPasskeyInternal, { rpId: "www.npmjs.com" })).toEqual(npm)
    expect(await t.query(fn.lookupPasskeyInternal, { rpId: "missing.example" })).toBeNull()

    const payload = assertionFor("www.npmjs.com", "internal")
    const sign = (input: { readonly rpId: string; readonly credentialId?: string }) =>
      signOrganizationPasskey({ runQuery: (ref, args) => t.query(ref, args) }, { organization: ORGANIZATION, signedBytes: payload, ...input })
    // With omitted credentialId (resolves by rpId).
    const signedByRp = await sign({ rpId: "www.npmjs.com" })
    expect(signedByRp.credentialId).toBe(npm.credentialId)
    expect(signedByRp.publicKeySpki).toBe(npm.publicKeySpki)
    expect(await verifyP256Signature(npm.publicKeySpki, payload, signedByRp.signature)).toBe(true)

    // With explicit credentialId.
    const signedByCred = await sign({ rpId: "www.npmjs.com", credentialId: npm.credentialId })
    expect(await verifyP256Signature(npm.publicKeySpki, payload, signedByCred.signature)).toBe(true)

    // Cross-rpId credentialId is still refused internally.
    expect(await tagOf(sign({ rpId: "github.com", credentialId: npm.credentialId }))).toBe("PasskeyNotFound")

    // Internal SSH signing.
    const sshPayload = bytes("internal-ssh-payload")
    const signedSsh = await t.action(fn.signSshInternal, { data: sshPayload })
    expect(signedSsh.publicKey).toBe(initialized.sshPublicKey)
    expect(await verifySshSignature(signedSsh.publicKey, sshPayload, signedSsh.signature)).toBe(true)

    // The TypeScript helper dispatches to keys:signSshInternal.
    const viaSshHelper = await signOrganizationSsh(
      { runAction: (ref, args) => t.action(ref, args) },
      { data: sshPayload },
    )
    expect(await verifySshSignature(viaSshHelper.publicKey, sshPayload, viaSshHelper.signature)).toBe(true)
  })
})
