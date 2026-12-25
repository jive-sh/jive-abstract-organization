import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  actionGeneric,
  componentsGeneric,
  defineSchema,
  defineTable,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type FunctionHandle,
} from "convex/server"
import { v } from "convex/values"
import { convexTest } from "convex-test"
import { GITHUB_OWNER_ID_VARIABLE } from "../app/ci-gate/claims"
import { connectorFunctions } from "../app/connectors/functions"
import type { InstalledConnector } from "../app/connectors/inventory"
import { NPM_PASSKEY_RP_ID } from "../app/connectors/passkey"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { GITHUB_ACTIONS_ISSUER, GITHUB_PIPELINE } from "./github-pipeline"
import schema from "./keys/convex/schema"

const ORGANIZATION = "acme"

const makeConnectionKey = (version = 1): string =>
  `${version}:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0))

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

const person = (account: string, role: string, organization = ORGANIZATION) => ({
  issuer: WORKER_ISSUER,
  subject: account,
  organization,
  role,
})

const worker = (organization = ORGANIZATION) => ({
  issuer: WORKER_ISSUER,
  subject: "device-1",
  organization,
  purpose: "work",
  device: "device-1",
  deviceName: "machine-1",
  workflows: ["publishing"],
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

/** Component schema mimicking `jive-connector-npm` after PR #2 (`passkeyReferences` + `connections`). */
const npmComponentSchema = defineSchema({
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
  passkeyReferences: defineTable({
    organization: v.string(),
    signerHandle: v.optional(v.string()),
    passkeyId: v.optional(v.string()),
    verifiedConnections: v.optional(
      v.array(v.object({ connection: v.string(), passkeyId: v.string(), verifiedAt: v.number() })),
    ),
  }).index("by_organization", ["organization"]),
})

const makeNpmComponentModules = (options: { readonly legacy?: boolean } = {}): Record<string, () => Promise<any>> => {
  const base: Record<string, () => Promise<any>> = {
    "./component/_generated/api.ts": async () => ({}),
    "./component/schema.ts": async () => ({ default: npmComponentSchema }),
    "./component/connection.ts": async () => ({
      types: queryGeneric({
        args: {},
        handler: async () => [{ provider: "package-registry", type: "package", permissions: ["publish"] }],
      }),
      forOrganization: queryGeneric({
        args: { organization: v.string() },
        handler: async (ctx, { organization }) => {
          const rows = await ctx.db
            .query("connections")
            .withIndex("by_organization", (q: any) => q.eq("organization", organization))
            .collect()
          return rows.map((row: any) => ({
            connection: row._id,
            account: { id: row.accountId, name: row.accountName },
            expiresAt: null,
          }))
        },
      }),
      seed: mutationGeneric({
        args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
        handler: async (ctx, args) => await ctx.db.insert("connections", args),
      }),
    }),
  }

  if (options.legacy === true) {
    // Mirrors pinned jive-connector-npm@0.2.3: has passkeyReference.note only, lacking configureSigner/setupStatuses/markVerified.
    base["./component/passkeyReference.ts"] = async () => ({
      note: mutationGeneric({
        args: { organization: v.string(), passkeyId: v.string() },
        handler: async () => null,
      }),
    })
    return base
  }

  base["./component/passkeyReference.ts"] = async () => ({
    configureSigner: mutationGeneric({
      args: { organization: v.string(), signerHandle: v.union(v.string(), v.null()), passkeyId: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { organization, signerHandle, passkeyId }) => {
        if (signerHandle !== null && !signerHandle.startsWith("function://")) {
          throw new Error("passkeySignerHandle must be a Convex function handle (function://...).")
        }
        const existing = await ctx.db
          .query("passkeyReferences")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        if (existing === null) {
          if (signerHandle === null && passkeyId === undefined) return null
          await ctx.db.insert("passkeyReferences", {
            organization,
            ...(signerHandle === null ? {} : { signerHandle }),
            ...(passkeyId === undefined ? {} : { passkeyId }),
          })
          return null
        }
        await ctx.db.patch(existing._id, {
          signerHandle: signerHandle ?? undefined,
          ...(passkeyId === undefined ? {} : { passkeyId }),
        })
        return null
      },
    }),
    setupStatuses: queryGeneric({
      args: { organization: v.string() },
      handler: async (ctx, { organization }) => {
        const connections = await ctx.db
          .query("connections")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .collect()
        const ref = await ctx.db
          .query("passkeyReferences")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        return connections.map((conn: any) => {
          const verifiedEntry = ref?.verifiedConnections?.find((entry: any) => entry.connection === conn._id)
          const validUsername = /^[a-zA-Z0-9._-]+$/.test(conn.accountName)
          return {
            connection: conn._id,
            account: conn.accountName,
            rpId: NPM_PASSKEY_RP_ID,
            tfaSetupUrl: validUsername ? `https://www.npmjs.com/settings/${conn.accountName}/tfa` : null,
            instructions: `Add the ${organization} organization passkey on npm's 2FA settings page.`,
            signerConfigured: typeof ref?.signerHandle === "string" && ref.signerHandle.startsWith("function://"),
            passkeyId: verifiedEntry?.passkeyId ?? ref?.passkeyId ?? null,
            verified: verifiedEntry !== undefined,
            verifiedAt: verifiedEntry?.verifiedAt ?? null,
          }
        })
      },
    }),
    markVerified: mutationGeneric({
      args: { organization: v.string(), connection: v.string(), passkeyId: v.string() },
      handler: async (ctx, { organization, connection, passkeyId }) => {
        const id = ctx.db.normalizeId("connections", connection)
        if (id === null) return { status: "refused" as const, reason: "The npm connection does not exist for this organization." }
        const conn = await ctx.db.get(id)
        if (conn === null || conn.organization !== organization) {
          return { status: "refused" as const, reason: "The npm connection does not exist for this organization." }
        }
        const verifiedAt = Date.now()
        const existing = await ctx.db
          .query("passkeyReferences")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        const verifiedConnections = [
          ...(existing?.verifiedConnections ?? []).filter((entry: any) => entry.connection !== conn._id),
          { connection: conn._id, passkeyId, verifiedAt },
        ]
        if (existing === null) {
          await ctx.db.insert("passkeyReferences", { organization, passkeyId, verifiedConnections })
        } else {
          await ctx.db.patch(existing._id, { passkeyId, verifiedConnections })
        }
        return { status: "verified" as const, connection: conn._id, account: conn.accountName, passkeyId, verifiedAt }
      },
    }),
    signerHandleOf: queryGeneric({
      args: { organization: v.string() },
      handler: async (ctx, { organization }) => {
        const ref = await ctx.db
          .query("passkeyReferences")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        return ref?.signerHandle ?? null
      },
    }),
    invokeStoredSigner: actionGeneric({
      args: { organization: v.string(), signedBytes: v.bytes() },
      handler: async (ctx, { organization, signedBytes }): Promise<any> => {
        const signerHandle = (await ctx.runQuery(
          makeFunctionReference<"query">("passkeyReference:signerHandleOf"),
          { organization },
        )) as FunctionHandle<"action"> | null
        if (signerHandle === null) throw new Error("No signer configured")
        return await ctx.runAction(signerHandle, { rpId: NPM_PASSKEY_RP_ID, signedBytes })
      },
    }),
  })
  return base
}

const githubComponentSchema = defineSchema({
  connections: defineTable({
    organization: v.string(),
    accountId: v.string(),
    accountName: v.string(),
  }).index("by_organization", ["organization"]),
})

const githubComponentModules: Record<string, () => Promise<any>> = {
  "./component/_generated/api.ts": async () => ({}),
  "./component/schema.ts": async () => ({ default: githubComponentSchema }),
  "./component/connection.ts": async () => ({
    types: queryGeneric({
      args: {},
      handler: async () => [{ provider: "git-host", type: "repository", permissions: ["read"] }],
    }),
    forOrganization: queryGeneric({
      args: { organization: v.string() },
      handler: async (ctx, { organization }) => {
        const rows = await ctx.db
          .query("connections")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .collect()
        return rows.map((row: any) => ({
          connection: row._id,
          account: { id: row.accountId, name: row.accountName },
          expiresAt: null,
        }))
      },
    }),
    seed: mutationGeneric({
      args: { organization: v.string(), accountId: v.string(), accountName: v.string() },
      handler: async (ctx, args) => await ctx.db.insert("connections", args),
    }),
  }),
}

const installedAll: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: { system: "github", name: "GitHub", connect: null, pipelineIdentity: GITHUB_PIPELINE } },
  { mount: "packageRegistryNpm", identity: { system: "npm", name: "npm", connect: null } },
  { mount: "legacyNpm", identity: { system: "npm", name: "Legacy npm", connect: null } },
]

const installedNoNpm: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: { system: "github", name: "GitHub", connect: null, pipelineIdentity: GITHUB_PIPELINE } },
]

const makeAppModules = (installed: ReadonlyArray<InstalledConnector>): Record<string, () => Promise<any>> => ({
  "./convex/_generated/api.ts": async () => ({}),
  "./convex/schema.ts": () => import("./keys/convex/schema"),
  "./convex/keys.ts": () => import("./keys/convex/keys"),
  "./convex/connectors.ts": async () =>
    connectorFunctions({
      organization: ORGANIZATION,
      installed,
      components: componentsGeneric(),
    }),
})

const fn = {
  keysInitialize: makeFunctionReference<"action">("keys:initialize"),
  keysCreatePasskey: makeFunctionReference<"action">("keys:createPasskey"),
  configurePasskeySigners: makeFunctionReference<"action">("connectors:configurePasskeySigners"),
  groups: makeFunctionReference<"query">("connectors:groups"),
  markPasskeyVerified: makeFunctionReference<"mutation">("connectors:markPasskeyVerified"),
}

let t: ReturnType<typeof convexTest>

const owner = () => t.withIdentity(person("account-owner", "owner"))
const member = () => t.withIdentity(person("account-member", "member"))

beforeEach(() => {
  process.env["CONNECTION_KEY"] = makeConnectionKey(1)
  process.env[GITHUB_OWNER_ID_VARIABLE] = "1001"
  t = convexTest(schema, makeAppModules(installedAll))
  t.registerComponent("github", githubComponentSchema, githubComponentModules)
  t.registerComponent("packageRegistryNpm", npmComponentSchema, makeNpmComponentModules())
  t.registerComponent("legacyNpm", npmComponentSchema, makeNpmComponentModules({ legacy: true }))
})

afterEach(() => {
  delete process.env["CONNECTION_KEY"]
  delete process.env[GITHUB_OWNER_ID_VARIABLE]
})

describe("npm passkey signer handle wiring", () => {
  test("visibility: configurePasskeySigners is an internal action and markPasskeyVerified is a public mutation", () => {
    const fns = connectorFunctions({ organization: ORGANIZATION, installed: installedAll, components: componentsGeneric() })
    expect((fns.configurePasskeySigners as any).isInternal).toBe(true)
    expect((fns.configurePasskeySigners as any).isAction).toBe(true)
    expect((fns.markPasskeyVerified as any).isPublic).toBe(true)
    expect((fns.markPasskeyVerified as any).isMutation).toBe(true)
  })

  test("registers a live FunctionHandle to keys:signPasskeyInternal on modern npm connectors and fails soft on older mounts", async () => {
    await t.action(fn.keysInitialize, {})
    const passkey = await owner().action(fn.keysCreatePasskey, { rpId: NPM_PASSKEY_RP_ID })

    const result = await t.action(fn.configurePasskeySigners, {})
    expect(result).toEqual({ configured: ["packageRegistryNpm"], skipped: ["legacyNpm"] })

    // Verify the mounted npm component actually received a real function:// handle and can sign via keys:signPasskeyInternal.
    const npmComponent = componentsGeneric().packageRegistryNpm!
    const storedHandle = await t.query(npmComponent.passkeyReference.signerHandleOf as any, { organization: ORGANIZATION })
    expect(typeof storedHandle).toBe("string")
    expect(storedHandle).toMatch(/^function:\/\//)

    const payload = new TextEncoder().encode("npm-webauthn-assertion-bytes").slice().buffer
    const signed = await t.action(npmComponent.passkeyReference.invokeStoredSigner as any, {
      organization: ORGANIZATION,
      signedBytes: payload,
    })
    expect(signed.credentialId).toBe(passkey.credentialId)
    expect(signed.publicKeySpki).toBe(passkey.publicKeySpki)
    expect(await verifyP256Signature(passkey.publicKeySpki, payload, signed.signature)).toBe(true)
  })

  test("returns empty configured and skipped arrays when no npm connector is installed", async () => {
    const withoutNpm = convexTest(schema, makeAppModules(installedNoNpm))
    withoutNpm.registerComponent("github", githubComponentSchema, githubComponentModules)
    expect(await withoutNpm.action(fn.configurePasskeySigners, {})).toEqual({ configured: [], skipped: [] })
  })
})

describe("connectors:groups surfacing passkeySetup metadata", () => {
  test("attaches passkeySetup on npm connections (including null tfaSetupUrl), fails soft on older npm, and omits it on non-npm", async () => {
    const comps = componentsGeneric()
    const ghId = await t.mutation(comps.github!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "gh-1",
      accountName: "acme-gh",
    })
    const npmGoodId = await t.mutation(comps.packageRegistryNpm!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "npm-1",
      accountName: "acme-bot",
    })
    const npmOddNameId = await t.mutation(comps.packageRegistryNpm!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "npm-2",
      accountName: "invalid name/with spaces",
    })
    const legacyId = await t.mutation(comps.legacyNpm!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "npm-old",
      accountName: "legacy-bot",
    })

    await t.action(fn.keysInitialize, {})
    await t.action(fn.configurePasskeySigners, {})

    const groups = await member().query(fn.groups, {})
    const allConnectors = groups.categories.flatMap((category: any) => category.connectors)
    const githubConn = allConnectors.find((c: any) => c.mount === "github").connections[0]
    expect(githubConn).toEqual({
      connectionId: `github:${ghId}`,
      accountName: "acme-gh",
      resources: null,
      enabled: [],
    })
    expect("passkeySetup" in githubConn).toBe(false)

    const modernConns = allConnectors.find((c: any) => c.mount === "packageRegistryNpm").connections
    expect(modernConns).toEqual([
      {
        connectionId: `packageRegistryNpm:${npmGoodId}`,
        accountName: "acme-bot",
        resources: null,
        enabled: [],
        passkeySetup: {
          rpId: NPM_PASSKEY_RP_ID,
          tfaSetupUrl: "https://www.npmjs.com/settings/acme-bot/tfa",
          instructions: `Add the ${ORGANIZATION} organization passkey on npm's 2FA settings page.`,
          signerConfigured: true,
          verified: false,
          verifiedAt: null,
        },
      },
      {
        connectionId: `packageRegistryNpm:${npmOddNameId}`,
        accountName: "invalid name/with spaces",
        resources: null,
        enabled: [],
        passkeySetup: {
          rpId: NPM_PASSKEY_RP_ID,
          tfaSetupUrl: null,
          instructions: `Add the ${ORGANIZATION} organization passkey on npm's 2FA settings page.`,
          signerConfigured: true,
          verified: false,
          verifiedAt: null,
        },
      },
    ])

    // Legacy npm connector without setupStatuses fails soft and omits passkeySetup.
    const legacyConn = allConnectors.find((c: any) => c.mount === "legacyNpm").connections[0]
    expect(legacyConn).toEqual({
      connectionId: `legacyNpm:${legacyId}`,
      accountName: "legacy-bot",
      resources: null,
      enabled: [],
    })
    expect("passkeySetup" in legacyConn).toBe(false)
  })
})

describe("connectors:markPasskeyVerified authorization and verification", () => {
  test("refuses unauthenticated callers, non-owner members, wrong-org owners, workers and CI jobs", async () => {
    const comps = componentsGeneric()
    const npmId = await t.mutation(comps.packageRegistryNpm!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "npm-1",
      accountName: "acme-bot",
    })
    await t.action(fn.keysInitialize, {})
    await owner().action(fn.keysCreatePasskey, { rpId: NPM_PASSKEY_RP_ID })
    const connectionId = `packageRegistryNpm:${npmId}`

    expect(await t.mutation(fn.markPasskeyVerified, { connectionId })).toMatchObject({ status: "refused" })
    expect(await member().mutation(fn.markPasskeyVerified, { connectionId })).toEqual({
      status: "refused",
      reason: "Only an owner of this organization may mark a passkey verified.",
    })
    expect(await t.withIdentity(person("other-owner", "owner", "other-org")).mutation(fn.markPasskeyVerified, { connectionId })).toMatchObject({
      status: "refused",
    })
    expect(await t.withIdentity(worker()).mutation(fn.markPasskeyVerified, { connectionId })).toMatchObject({ status: "refused" })
    expect(await t.withIdentity(githubJob).mutation(fn.markPasskeyVerified, { connectionId })).toEqual({
      status: "refused",
      reason: "Only an owner of this organization may mark a passkey verified.",
    })

    // Confirm connection remains unverified after all refused attempts.
    const groups = await owner().query(fn.groups, {})
    const npmConn = groups.categories
      .flatMap((c: any) => c.connectors)
      .find((c: any) => c.mount === "packageRegistryNpm").connections[0]
    expect(npmConn.passkeySetup.verified).toBe(false)
    expect(npmConn.passkeySetup.verifiedAt).toBeNull()
  })

  test("refuses missing org passkey, non-npm connections, unknown connections and older npm connectors, then succeeds for valid owner", async () => {
    const comps = componentsGeneric()
    const ghId = await t.mutation(comps.github!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "gh-1",
      accountName: "acme-gh",
    })
    const npmId = await t.mutation(comps.packageRegistryNpm!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "npm-1",
      accountName: "acme-bot",
    })
    const otherOrgNpmId = await t.mutation(comps.packageRegistryNpm!.connection.seed as any, {
      organization: "other-org",
      accountId: "npm-other",
      accountName: "other-bot",
    })
    const legacyId = await t.mutation(comps.legacyNpm!.connection.seed as any, {
      organization: ORGANIZATION,
      accountId: "npm-old",
      accountName: "legacy-bot",
    })
    const connectionId = `packageRegistryNpm:${npmId}`

    await t.action(fn.keysInitialize, {})
    await t.action(fn.configurePasskeySigners, {})

    // Refuses before the organization creates a www.npmjs.com passkey.
    expect(await owner().mutation(fn.markPasskeyVerified, { connectionId })).toEqual({
      status: "refused",
      reason: "This organization has no passkey for www.npmjs.com yet.",
    })

    // Refuses non-npm connection and unknown/other-org connections.
    expect(await owner().mutation(fn.markPasskeyVerified, { connectionId: `github:${ghId}` })).toEqual({
      status: "refused",
      reason: "Passkey verification is only supported for npm connections.",
    })
    expect(await owner().mutation(fn.markPasskeyVerified, { connectionId: `packageRegistryNpm:${otherOrgNpmId}` })).toEqual({
      status: "refused",
      reason: "That account is not connected.",
    })
    expect(await owner().mutation(fn.markPasskeyVerified, { connectionId: "packageRegistryNpm:missing" })).toEqual({
      status: "refused",
      reason: "That account is not connected.",
    })

    // Create the org's www.npmjs.com passkey.
    const passkey = await owner().action(fn.keysCreatePasskey, { rpId: NPM_PASSKEY_RP_ID })

    // Legacy npm connector without markVerified fails soft with a clear refusal.
    expect(await owner().mutation(fn.markPasskeyVerified, { connectionId: `legacyNpm:${legacyId}` })).toEqual({
      status: "refused",
      reason: "This npm connector version does not support passkey verification.",
    })

    // Valid owner succeeds on the modern npm connection.
    const verified = await owner().mutation(fn.markPasskeyVerified, { connectionId })
    expect(verified).toEqual({
      status: "verified",
      connectionId,
      account: "acme-bot",
      passkeyId: passkey.credentialId,
      verifiedAt: expect.any(Number),
    })

    // Subsequent connectors:groups reflects verified=true and verifiedAt, while preserving signerConfigured=true.
    const groups = await member().query(fn.groups, {})
    const npmConn = groups.categories
      .flatMap((c: any) => c.connectors)
      .find((c: any) => c.mount === "packageRegistryNpm").connections[0]
    expect(npmConn.passkeySetup).toEqual({
      rpId: NPM_PASSKEY_RP_ID,
      tfaSetupUrl: "https://www.npmjs.com/settings/acme-bot/tfa",
      instructions: `Add the ${ORGANIZATION} organization passkey on npm's 2FA settings page.`,
      signerConfigured: true,
      verified: true,
      verifiedAt: (verified as { verifiedAt: number }).verifiedAt,
    })
  })
})
