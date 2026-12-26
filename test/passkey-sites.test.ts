import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { componentsGeneric, makeFunctionReference } from "convex/server"
import { convexTest, type TestConvex } from "convex-test"
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims"
import { connectorFunctions } from "../app/connectors/functions"
import type { InstalledConnector } from "../app/connectors/inventory"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { GITHUB_ACTIONS_ISSUER, PLAIN, WITH_GITHUB } from "./github-pipeline"
import schema from "./keys/convex/schema"
import { assertionFor, BOX, passkeyConnector } from "./passkey-connectors"

/**
 * What each installed connector may have the organization's passkey sign, and who may complete a setup step: this
 * server's rules, over connectors that try to go past them.
 */
const ORGANIZATION = "acme"
const SITE = "sign.example"
const OTHER_SITE = "other.example"
/** A site the organization has a passkey for that no installed connector declares. */
const UNDECLARED_SITE = "bank.example"

const identityOf = (system: string, passkeySites: ReadonlyArray<string>) => ({ system, name: system, signIn: { _tag: "NotOffered" as const }, reach: "account" as const, passkeySites })
const installed: ReadonlyArray<InstalledConnector> = [
  { ...PLAIN, mount: "signs", identity: identityOf("signs", [SITE]) },
  { ...PLAIN, mount: "signsElsewhere", identity: identityOf("signs-elsewhere", [OTHER_SITE]) },
  { ...PLAIN, mount: "neverSigns", identity: identityOf("never-signs", []) },
]
let proven = true

const person = (role: string, organization = ORGANIZATION) => ({ issuer: WORKER_ISSUER, subject: `account-${role}`, organization, role })
const action = (name: string) => makeFunctionReference<"action">(name)
const query = (name: string) => makeFunctionReference<"query">(name)
const component = (mount: string) => componentsGeneric()[mount] as any

const start = async (connectors: ReadonlyArray<InstalledConnector> = installed): Promise<TestConvex<any>> => {
  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": () => import("./keys/convex/schema"),
    "./convex/keys.ts": () => import("./keys/convex/keys"),
    "./convex/connectors.ts": async () => connectorFunctions({ organization: ORGANIZATION, installed: connectors, components: componentsGeneric() }),
  })
  for (const { mount, identity } of installed) {
    const made = passkeyConnector({ identity, proves: () => proven })
    app.registerComponent(mount, made.schema, made.modules)
  }
  for (const rpId of [SITE, OTHER_SITE, UNDECLARED_SITE]) await app.withIdentity(person("owner")).action(action("keys:createPasskey"), { rpId })
  return app
}

let t: TestConvex<any>
beforeEach(async () => {
  process.env["CONNECTION_KEY"] = `1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`
  proven = true
  t = await start()
})
afterEach(() => { delete process.env["CONNECTION_KEY"] })

const configure = (app = t) => app.action(action("connectors:configurePasskeySigners"), {})
const ask = async (mount: string, rpId: string, signedFor = rpId, app = t) =>
  await app.action(component(mount).ask.sign, { organization: ORGANIZATION, rpId, signedBytes: await assertionFor(signedFor) })
/** The handle and key this server gave a connector, read out of that connector's own table. */
const signerOf = async (mount: string): Promise<{ readonly signer: string; readonly key: string }> =>
  await (t as any).run(async (ctx: any) => (await ctx.runQuery(component(mount).connection.passkeySignerOf, { organization: ORGANIZATION })))
const verifies = async (rpId: string, signature: ArrayBuffer): Promise<boolean> => {
  const { publicKeySpki } = await t.query(query("keys:lookupPasskeyInternal"), { rpId })
  const key = await crypto.subtle.importKey("spki", Uint8Array.from(atob(publicKeySpki), (c) => c.charCodeAt(0)), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, await assertionFor(rpId))
}

describe("a signature from the organization's passkey", () => {
  test("is given to each connector for the site it declares", async () => {
    expect(await configure()).toEqual({ configured: ["signs", "signsElsewhere"], skipped: [] })
    expect(await verifies(SITE, (await ask("signs", SITE)).signature)).toBe(true)
    expect(await verifies(OTHER_SITE, (await ask("signsElsewhere", OTHER_SITE)).signature)).toBe(true)
  })

  test.each([
    { name: "another connector's site", rpId: OTHER_SITE },
    { name: "a site no connector declares, which the organization has a passkey for", rpId: UNDECLARED_SITE },
  ])("is refused for $name", async ({ rpId }) => {
    await configure()
    await expect(ask("signs", rpId)).rejects.toThrow()
  })

  // Every passkey of the organization shares one key, so bytes for another site would be a working sign-in there.
  test("is refused for another site's assertion sent under the declared site's name", async () => {
    await configure()
    await expect(ask("signs", SITE, UNDECLARED_SITE)).rejects.toThrow()
    await expect(ask("signs", SITE, OTHER_SITE)).rejects.toThrow()
  })

  test("is refused to a connector that declares no site, which gets no signer", async () => {
    await configure()
    expect(await signerOf("neverSigns")).toBeNull()
    await expect(ask("neverSigns", SITE)).rejects.toThrow()
  })

  test("goes by the connector's own key: another's handle with one's own key reaches only one's own site", async () => {
    await configure()
    const [mine, others] = [await signerOf("signs"), await signerOf("signsElsewhere")]
    expect(mine.key).not.toBe(others.key)
    const signWith = async (input: { readonly signer: string; readonly key: string; readonly rpId: string }) =>
      await t.action(component("signs").ask.signWith, { ...input, signedBytes: await assertionFor(input.rpId) })
    await expect(signWith({ signer: others.signer, key: mine.key, rpId: OTHER_SITE })).rejects.toThrow()
    for (const key of ["", "a guess", others.key.slice(0, -1)]) {
      await expect(signWith({ signer: mine.signer, key, rpId: OTHER_SITE })).rejects.toThrow("No installed connector has that passkey signer")
    }
  })

  test("needs the key of the latest deploy", async () => {
    await configure()
    const earlier = await signerOf("signs")
    await configure()
    const latest = await signerOf("signs")
    expect(latest.key).not.toBe(earlier.key)
    const signedBytes = await assertionFor(SITE)
    await expect(t.action(component("signs").ask.signWith, { ...earlier, rpId: SITE, signedBytes })).rejects.toThrow()
    expect(await t.action(component("signs").ask.signWith, { ...latest, rpId: SITE, signedBytes })).toMatchObject({ credentialId: expect.any(String) })
  })

  test("is refused by the site declared now, and by nothing once a deploy finds no site declared", async () => {
    const changed = installed.map((connector) => connector.mount === "signs" ? { ...connector, identity: identityOf("signs", []) } : connector)
    t = await start(changed)
    expect(await configure()).toEqual({ configured: ["signsElsewhere"], skipped: [] })
    await expect(ask("signs", SITE)).rejects.toThrow()
  })

  test("this server keeps only each key's hash, and no function of it signs for a connector without one", async () => {
    await configure()
    const rows = JSON.stringify(await (t as any).run((ctx: any) => ctx.db.query("connectorPasskeySigners").collect()))
    for (const mount of ["signs", "signsElsewhere"]) expect(rows).not.toContain((await signerOf(mount)).key)
    const functions = connectorFunctions({ organization: ORGANIZATION, installed, components: componentsGeneric() }) as Record<string, any>
    for (const name of ["signPasskey", "configurePasskeySigners", "_storePasskeySigners", "_passkeySignerMount"]) expect(functions[name].isInternal).toBe(true)
    expect(Object.keys(await import("./keys/convex/keys"))).not.toContain("signPasskeyInternal")
  })
})

describe("completing an account's setup step", () => {
  let connectionId: string
  const complete = (identity: object, input: { readonly connectionId?: string; readonly step?: string } = {}) =>
    t.withIdentity(identity as any).action(action("connectors:completeSetupStep"), { connectionId: input.connectionId ?? connectionId, step: input.step ?? "passkey" })
  const accountOf = async (mount = "signs") => {
    const { categories } = await t.withIdentity(person("member")).query(query("connectors:groups"), {})
    return categories.flatMap(({ connectors }: any) => connectors).find((one: any) => one.mount === mount).connections[0]
  }
  const connect = async (mount: string, organization = ORGANIZATION): Promise<string> => {
    const answer = await t.action(component(mount).connection.connect, { organization, reach: ["*"], requested: [BOX], blob: `${organization}-account` })
    expect(answer).toMatchObject({ status: "connected" })
    return `${mount}:${answer.connection}`
  }
  const INCOMPLETE = { status: { _tag: "SetupIncomplete", missing: ["passkey"] } }

  beforeEach(async () => {
    await configure()
    connectionId = await connect("signs")
  })

  test("an owner completes it once the connector's own system confirms it, and every member sees it", async () => {
    expect(await accountOf()).toMatchObject({
      ...INCOMPLETE,
      setup: [{ step: "passkey", rpId: SITE, instructions: `Add ${ORGANIZATION}'s key`, url: `https://${SITE}/keys`, signerConfigured: true }],
      // What an app before 0.76.0 reads.
      passkeySetup: { rpId: SITE, tfaSetupUrl: `https://${SITE}/keys`, signerConfigured: true, verified: false, verifiedAt: null },
    })
    expect(await complete(person("owner"))).toEqual({ status: "completed" })
    const completed = await accountOf()
    expect(completed.status).toEqual({ _tag: "Connected" })
    expect(completed.passkeySetup).toMatchObject({ verified: true, verifiedAt: completed.setup[0].completedAt })
  })

  test("the owner's word alone completes nothing", async () => {
    proven = false
    expect(await complete(person("owner"))).toMatchObject({ status: "refused", reason: expect.stringContaining("doesn't know that key") })
    expect(await accountOf()).toMatchObject(INCOMPLETE)
  })

  test.each([
    { name: "a member", identity: person("member") },
    { name: "an owner of another organization", identity: person("owner", "other") },
    { name: "a job of the CI gate", identity: {
      issuer: GITHUB_ACTIONS_ISSUER, repository_id: "42", repository_owner_id: "1001", repository: "acme/app", ref: "refs/heads/main", event_name: "push",
    } },
    { name: "nobody signed in", identity: null },
  ])("is refused to $name", async ({ identity }) => {
    const asked = identity === null ? await t.action(action("connectors:completeSetupStep"), { connectionId, step: "passkey" }) : await complete(identity)
    expect(asked).toMatchObject({ status: "refused" })
    expect(await accountOf()).toMatchObject(INCOMPLETE)
  })

  test("reaches only this organization's accounts, and only the steps they have", async () => {
    const others = await connect("signs", "other")
    for (const wrong of [others, "signs:unknown", "notInstalled:1", ""]) {
      expect(await complete(person("owner"), { connectionId: wrong })).toEqual({ status: "refused", reason: "That account is not connected." })
    }
    expect(await complete(person("owner"), { step: "another" })).toEqual({ status: "refused", reason: "That account has no such setup step." })
    expect(await accountOf()).toMatchObject(INCOMPLETE)
  })

  test("says when the organization has no passkey for the site yet", async () => {
    await (t as any).run(async (ctx: any) => {
      for (const row of await ctx.db.query("organizationPasskeys").collect()) if (row.rpId === SITE) await ctx.db.delete(row._id)
    })
    expect(await complete(person("owner"))).toEqual({ status: "refused", reason: `This organization has no passkey for ${SITE} yet.` })
  })

  test("the call an older app makes completes nothing, and says what to do", async () => {
    expect(await t.withIdentity(person("owner")).mutation(makeFunctionReference<"mutation">("connectors:markPasskeyVerified"), { connectionId })).toEqual({
      status: "refused", reason: "Update Jive to finish this account's setup.",
    })
    expect(await accountOf()).toMatchObject(INCOMPLETE)
  })

  test("a connector with no setup step lists its accounts connected, with nothing to set up", async () => {
    await connect("neverSigns")
    const account = await accountOf("neverSigns")
    expect(account.status).toEqual({ _tag: "Connected" })
    expect("setup" in account || "passkeySetup" in account).toBe(false)
  })
})

test("a gate that trusts GitHub's jobs still completes no setup step for one", async () => {
  const functions = connectorFunctions({ organization: ORGANIZATION, installed: [...WITH_GITHUB, ...installed], components: componentsGeneric() })
  const job = {
    issuer: GITHUB_ACTIONS_ISSUER, repository_id: "42", repository_owner_id: "1001", repository: "acme/app",
    workflow_ref: "acme/app/.github/workflows/pipeline.yml@refs/heads/main", job_workflow_ref: "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main",
    ref: "refs/heads/main", event_name: "push", runner_environment: "github-hosted", environment: "Production", iat: Math.floor(Date.now() / 1000),
  }
  const calls: Array<unknown> = []
  const record = async (reference: unknown) => { calls.push(reference) }
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001"
  try {
    const answer = await (functions.completeSetupStep as any)._handler({ auth: { getUserIdentity: async () => job }, runQuery: record, runAction: record, runMutation: record }, { connectionId: "signs:1", step: "passkey" })
    expect(answer).toEqual({ status: "refused", reason: "Only an owner of this organization may complete an account's setup." })
    expect(calls).toEqual([])
  } finally {
    delete process.env[GITHUB_OWNER_ID_VARIABLE]
  }
})
