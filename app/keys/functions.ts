import {
  actionGeneric,
  type FunctionReference,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  queryGeneric,
} from "convex/server"
import { ConvexError, v } from "convex/values"
import { isLiveComputeLaunch, requireKeyPerson, requirePasskeyCaller } from "./auth"
import {
  generateCredentialId,
  generatePasskeyRootKey,
  generateSshKey,
  openOrganizationKey,
  passkeyKeyBinding,
  refuseInvalidChallenge,
  refuseInvalidCredentialId,
  refuseInvalidOrigin,
  refuseInvalidRpId,
  refuseInvalidSignedBytes,
  refuseInvalidSshData,
  sealOrganizationKey,
  signPasskeyBytes,
  signSshBytes,
  sshKeyBinding,
  toArrayBuffer,
} from "./crypto"
import { type PublicPasskey, publicPasskeyValidator, sshPublicKeyValidator } from "./tables"

/** Default Convex module name exporting `keyFunctions` (matches `src/template/src/convex/keys.ts` and deploy init). */
export const DEFAULT_KEYS_MODULE = "keys"

const PASSKEY_NOT_FOUND = "No passkey credential matches that relying party for this organization."
const PASSKEY_KEY_NOT_INITIALIZED = "This organization has no passkey signing key yet."
const SSH_KEY_NOT_INITIALIZED = "This organization has no SSH key yet."

export interface KeyFunctionsInput {
  /** The Jive organization whose server this is. */
  readonly organization: string
  /** The app module exporting these functions (`"keys"` by default), used for internal action/query references. */
  readonly module?: string
  /**
   * Optional per-workflow allowlist of relying-party ids (`rpId`) that automated `work` workers may look up and sign
   * passkey assertions for (for example `{ publishing: ["www.npmjs.com"] }`). Omitted or empty, no worker may use
   * passkey APIs.
   */
  readonly workerPasskeyRpIds?: Readonly<Record<string, ReadonlyArray<string>>>
}

const publishedPasskey = (row: {
  readonly credentialId: string
  readonly publicKeySpki: string
  readonly rpId: string
}): PublicPasskey => ({
  credentialId: row.credentialId,
  publicKeySpki: row.publicKeySpki,
  rpId: row.rpId,
})

type PasskeySigningMaterial =
  | { readonly status: "workerRefused" }
  | { readonly status: "notFound" }
  | { readonly status: "noKey" }
  | {
      readonly status: "ready"
      readonly credentialId: string
      readonly publicKeySpki: string
      readonly sealedPrivateKey: string
      readonly keyVersion: number
    }

/**
 * The organization's passkey and SSH key functions, exported from its Convex `keys` module:
 * - Internal initialization (`initialize`, idempotent, run during deploy) creates the org's single sealed P-256 root
 *   passkey key and sealed Ed25519 SSH key if missing without rotating existing keys.
 * - Public APIs (`createPasskey`, `lookupPasskey`, `listPasskeys`, `signPasskeyAssertion`, `sshPublicKey`,
 *   `signWithSshKey`) reuse the organization's existing `organizationAuthConfig` + `callerOf` / `workerOf` auth.
 * - Internal org-server APIs (`lookupPasskeyInternal`, `signPasskeyInternal`, `signSshInternal`) let connectors mounted
 *   inside the organization's Convex deployment sign directly with no HTTP loopback endpoint.
 */
export const keyFunctions = (input: KeyFunctionsInput) => {
  const { organization } = input
  const moduleName = input.module ?? DEFAULT_KEYS_MODULE
  if (input.workerPasskeyRpIds !== undefined) {
    for (const rpIds of Object.values(input.workerPasskeyRpIds)) {
      for (const rpId of rpIds) refuseInvalidRpId(rpId)
    }
  }
  const internalRef = (name: string) => makeFunctionReference<any>(`${moduleName}:${name}`) as any

  const ensurePasskeyRootKey = async (ctx: { readonly runMutation: any }): Promise<{ readonly publicKeySpki: string; readonly created: boolean }> => {
    const generated = await generatePasskeyRootKey()
    const sealed = await sealOrganizationKey(process.env["CONNECTION_KEY"], generated.privateKeyPkcs8, passkeyKeyBinding(organization))
    return await ctx.runMutation(internalRef("_storePasskeyKey"), {
      publicKeySpki: generated.publicKeySpki,
      sealedPrivateKey: sealed.sealed,
      keyVersion: sealed.keyVersion,
    })
  }

  const ensureSshKey = async (ctx: { readonly runMutation: any }): Promise<{ readonly publicKey: string; readonly created: boolean }> => {
    const generated = await generateSshKey()
    const sealed = await sealOrganizationKey(process.env["CONNECTION_KEY"], generated.privateKeyPkcs8, sshKeyBinding(organization))
    return await ctx.runMutation(internalRef("_storeSshKey"), {
      publicKey: generated.publicKey,
      sealedPrivateKey: sealed.sealed,
      keyVersion: sealed.keyVersion,
    })
  }

  const signPasskeyWithMaterial = async (
    material: PasskeySigningMaterial,
    signedBytes: ArrayBuffer,
  ): Promise<{ readonly credentialId: string; readonly publicKeySpki: string; readonly signature: ArrayBuffer }> => {
    if (material.status === "workerRefused") {
      throw new ConvexError({ tag: "KeyAccessRefused", message: "This compute worker is no longer active." })
    }
    if (material.status === "notFound") throw new ConvexError({ tag: "PasskeyNotFound", message: PASSKEY_NOT_FOUND })
    if (material.status === "noKey") throw new ConvexError({ tag: "KeyNotInitialized", message: PASSKEY_KEY_NOT_INITIALIZED })
    const privateKeyPkcs8 = await openOrganizationKey(
      process.env["CONNECTION_KEY"],
      { sealed: material.sealedPrivateKey, keyVersion: material.keyVersion },
      passkeyKeyBinding(organization),
    )
    const signature = await signPasskeyBytes(privateKeyPkcs8, new Uint8Array(signedBytes))
    return { credentialId: material.credentialId, publicKeySpki: material.publicKeySpki, signature: toArrayBuffer(signature) }
  }

  const signSshWithMaterial = async (
    material: { readonly publicKey: string; readonly sealedPrivateKey: string; readonly keyVersion: number } | null,
    data: ArrayBuffer,
  ): Promise<{ readonly publicKey: string; readonly signature: ArrayBuffer }> => {
    if (material === null) throw new ConvexError({ tag: "KeyNotInitialized", message: SSH_KEY_NOT_INITIALIZED })
    const privateKeyPkcs8 = await openOrganizationKey(
      process.env["CONNECTION_KEY"],
      { sealed: material.sealedPrivateKey, keyVersion: material.keyVersion },
      sshKeyBinding(organization),
    )
    const signature = await signSshBytes(privateKeyPkcs8, new Uint8Array(data))
    return { publicKey: material.publicKey, signature: toArrayBuffer(signature) }
  }

  const references = {
    initialize: internalRef("initialize") as FunctionReference<
      "action",
      "internal",
      Record<string, never>,
      {
        readonly passkeyPublicKeySpki: string
        readonly sshPublicKey: string
        readonly created: { readonly passkeyKey: boolean; readonly sshKey: boolean }
      }
    >,
    lookupPasskeyInternal: internalRef("lookupPasskeyInternal") as FunctionReference<
      "query",
      "internal",
      { readonly rpId: string },
      PublicPasskey | null
    >,
    signPasskeyInternal: internalRef("signPasskeyInternal") as FunctionReference<
      "action",
      "internal",
      { readonly rpId: string; readonly credentialId?: string; readonly signedBytes: ArrayBuffer },
      { readonly credentialId: string; readonly publicKeySpki: string; readonly signature: ArrayBuffer }
    >,
    signSshInternal: internalRef("signSshInternal") as FunctionReference<
      "action",
      "internal",
      { readonly data: ArrayBuffer },
      { readonly publicKey: string; readonly signature: ArrayBuffer }
    >,
  }

  return {
    /** Internal function references on `module` for deploy hooks and mounted connectors. */
    references,

    /**
     * Idempotent organization key initialization, safe to run on every deploy: creates the organization's single P-256
     * passkey root key and Ed25519 SSH key if missing, sealed under `CONNECTION_KEY`, and never rotates existing keys.
     */
    initialize: internalActionGeneric({
      args: {},
      returns: v.object({
        passkeyPublicKeySpki: v.string(),
        sshPublicKey: v.string(),
        created: v.object({ passkeyKey: v.boolean(), sshKey: v.boolean() }),
      }),
      handler: async (ctx) => {
        const state = (await ctx.runQuery(internalRef("_keyState"), {})) as {
          readonly passkeyKey: { readonly publicKeySpki: string } | null
          readonly sshKey: { readonly publicKey: string } | null
        }
        const passkey = state.passkeyKey !== null
          ? { publicKeySpki: state.passkeyKey.publicKeySpki, created: false }
          : await ensurePasskeyRootKey(ctx)
        const ssh = state.sshKey !== null
          ? { publicKey: state.sshKey.publicKey, created: false }
          : await ensureSshKey(ctx)
        return {
          passkeyPublicKeySpki: passkey.publicKeySpki,
          sshPublicKey: ssh.publicKey,
          created: { passkeyKey: passkey.created, sshKey: ssh.created },
        }
      },
    }),

    /**
     * General, site-agnostic passkey registration for an organization owner. Idempotent per `rpId`: returns the
     * existing credential if already registered, or creates one backed by the organization's single P-256 root key
     * (generating the root key first if `initialize` has not run yet). No signing is performed (`fmt: "none"`).
     */
    createPasskey: actionGeneric({
      args: {
        rpId: v.string(),
        origin: v.optional(v.string()),
        challenge: v.optional(v.union(v.string(), v.bytes())),
      },
      returns: publicPasskeyValidator,
      handler: async (ctx, args): Promise<PublicPasskey> => {
        await requireKeyPerson(ctx, { organization, ownerOnly: true })
        refuseInvalidRpId(args.rpId)
        if (args.origin !== undefined) refuseInvalidOrigin(args.origin, args.rpId)
        if (args.challenge !== undefined) refuseInvalidChallenge(args.challenge)

        const state = (await ctx.runQuery(internalRef("_keyState"), { rpId: args.rpId })) as {
          readonly passkeyKey: { readonly publicKeySpki: string } | null
          readonly passkey: PublicPasskey | null
        }
        if (state.passkey !== null) return state.passkey
        if (state.passkeyKey === null) await ensurePasskeyRootKey(ctx)

        return await ctx.runMutation(internalRef("_storePasskeyCredential"), {
          rpId: args.rpId,
          credentialId: generateCredentialId(),
          ...(args.origin === undefined ? {} : { origin: args.origin }),
        })
      },
    }),

    /**
     * Public passkey metadata for `rpId` (or null when none is registered), so the daemon or extension can match
     * `allowCredentials` on `credentials.get`. Accessible to signed-in org members/owners, or a scoped `work` worker
     * authorized for `rpId`.
     */
    lookupPasskey: queryGeneric({
      args: { rpId: v.string() },
      returns: v.union(v.null(), publicPasskeyValidator),
      handler: async (ctx: any, args): Promise<PublicPasskey | null> => {
        const caller = await requirePasskeyCaller(ctx, {
          organization,
          rpId: args.rpId,
          allowMember: true,
          ...(input.workerPasskeyRpIds === undefined ? {} : { workerPasskeyRpIds: input.workerPasskeyRpIds }),
        })
        if (caller.kind === "worker" && caller.isCompute) {
          const live = await isLiveComputeLaunch(ctx.db, organization, caller.worker.device, caller.worker.workflows)
          if (!live) throw new ConvexError({ tag: "KeyAccessRefused", message: "This compute worker is no longer active." })
        }
        refuseInvalidRpId(args.rpId)
        const row = await ctx.db
          .query("organizationPasskeys")
          .withIndex("by_organization_rp", (q: any) => q.eq("organization", organization).eq("rpId", args.rpId))
          .unique()
        return row === null ? null : publishedPasskey(row)
      },
    }),

    /**
     * Lists every registered passkey for this organization (public metadata only, sorted by `rpId`). Accessible to
     * signed-in organization owners and members.
     */
    listPasskeys: queryGeneric({
      args: {},
      returns: v.array(publicPasskeyValidator),
      handler: async (ctx: any): Promise<Array<PublicPasskey>> => {
        await requireKeyPerson(ctx, { organization, ownerOnly: false })
        const rows = (await ctx.db
          .query("organizationPasskeys")
          .withIndex("by_organization_rp", (q: any) => q.eq("organization", organization))
          .collect()) as ReadonlyArray<PublicPasskey>
        return [...rows].map(publishedPasskey).sort((a, b) => a.rpId.localeCompare(b.rpId))
      },
    }),

    /**
     * Signs WebAuthn assertion bytes (`authenticatorData || sha256(clientDataJSON)`) with the organization's sealed
     * P-256 root key, verifying `credentialId` belongs to this organization and `rpId`. Returns raw ECDSA `r||s`.
     * Accessible to organization owners and to `work` workers scoped to `rpId` via `workerPasskeyRpIds`.
     */
    signPasskeyAssertion: actionGeneric({
      args: { rpId: v.string(), credentialId: v.string(), signedBytes: v.bytes() },
      returns: v.object({ signature: v.bytes() }),
      handler: async (ctx, args): Promise<{ signature: ArrayBuffer }> => {
        const caller = await requirePasskeyCaller(ctx, {
          organization,
          rpId: args.rpId,
          allowMember: false,
          ...(input.workerPasskeyRpIds === undefined ? {} : { workerPasskeyRpIds: input.workerPasskeyRpIds }),
        })
        refuseInvalidRpId(args.rpId)
        refuseInvalidCredentialId(args.credentialId)
        refuseInvalidSignedBytes(args.signedBytes)

        const material = (await ctx.runQuery(internalRef("_passkeyForSigning"), {
          rpId: args.rpId,
          credentialId: args.credentialId,
          ...(caller.kind === "worker" && caller.isCompute
            ? { computeWorker: { device: caller.worker.device, workflows: [...caller.worker.workflows] } }
            : {}),
        })) as PasskeySigningMaterial
        const { signature } = await signPasskeyWithMaterial(material, args.signedBytes)
        return { signature }
      },
    }),

    /** The organization's OpenSSH public key (`ssh-ed25519 ... jive.sh`), or null before initialization. */
    sshPublicKey: queryGeneric({
      args: {},
      returns: v.union(v.null(), sshPublicKeyValidator),
      handler: async (ctx: any): Promise<{ publicKey: string } | null> => {
        await requireKeyPerson(ctx, { organization, ownerOnly: false })
        const row = await ctx.db
          .query("organizationSshKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        return row === null ? null : { publicKey: row.publicKey }
      },
    }),

    /**
     * Signs `data` with the organization's sealed Ed25519 SSH key and returns the RFC 8709 wire signature
     * (`string "ssh-ed25519" || string <64 bytes>`). Restricted to organization owners.
     */
    signWithSshKey: actionGeneric({
      args: { data: v.bytes() },
      returns: v.object({ signature: v.bytes() }),
      handler: async (ctx, args): Promise<{ signature: ArrayBuffer }> => {
        await requireKeyPerson(ctx, { organization, ownerOnly: true })
        refuseInvalidSshData(args.data)
        const material = (await ctx.runQuery(internalRef("_sshForSigning"), {})) as {
          readonly publicKey: string
          readonly sealedPrivateKey: string
          readonly keyVersion: number
        } | null
        const { signature } = await signSshWithMaterial(material, args.data)
        return { signature }
      },
    }),

    /** Internal passkey lookup for org-server code and mounted connectors (no HTTP loopback). */
    lookupPasskeyInternal: internalQueryGeneric({
      args: { rpId: v.string() },
      returns: v.union(v.null(), publicPasskeyValidator),
      handler: async (ctx: any, args): Promise<PublicPasskey | null> => {
        refuseInvalidRpId(args.rpId)
        const row = await ctx.db
          .query("organizationPasskeys")
          .withIndex("by_organization_rp", (q: any) => q.eq("organization", organization).eq("rpId", args.rpId))
          .unique()
        return row === null ? null : publishedPasskey(row)
      },
    }),

    /**
     * Internal passkey assertion signing for org-server actions and connectors mounted inside the org Convex
     * deployment (for example `jive-connector-npm` via a Convex function handle), replacing any HTTP loopback.
     * Verifies `credentialId` (when given) belongs to this organization and `rpId`.
     */
    signPasskeyInternal: internalActionGeneric({
      args: { rpId: v.string(), credentialId: v.optional(v.string()), signedBytes: v.bytes() },
      returns: v.object({ credentialId: v.string(), publicKeySpki: v.string(), signature: v.bytes() }),
      handler: async (ctx, args) => {
        refuseInvalidRpId(args.rpId)
        if (args.credentialId !== undefined) refuseInvalidCredentialId(args.credentialId)
        refuseInvalidSignedBytes(args.signedBytes)
        const material = (await ctx.runQuery(internalRef("_passkeyForSigning"), {
          rpId: args.rpId,
          ...(args.credentialId === undefined ? {} : { credentialId: args.credentialId }),
        })) as PasskeySigningMaterial
        return await signPasskeyWithMaterial(material, args.signedBytes)
      },
    }),

    /** Internal SSH signing for org-server actions (no HTTP loopback). */
    signSshInternal: internalActionGeneric({
      args: { data: v.bytes() },
      returns: v.object({ publicKey: v.string(), signature: v.bytes() }),
      handler: async (ctx, args) => {
        refuseInvalidSshData(args.data)
        const material = (await ctx.runQuery(internalRef("_sshForSigning"), {})) as {
          readonly publicKey: string
          readonly sealedPrivateKey: string
          readonly keyVersion: number
        } | null
        return await signSshWithMaterial(material, args.data)
      },
    }),

    // Internal storage helpers called only by actions in this module. Never public, never return plaintext private keys.

    _keyState: internalQueryGeneric({
      args: { rpId: v.optional(v.string()) },
      returns: v.object({
        passkeyKey: v.union(v.null(), v.object({ publicKeySpki: v.string() })),
        sshKey: v.union(v.null(), sshPublicKeyValidator),
        passkey: v.union(v.null(), publicPasskeyValidator),
      }),
      handler: async (ctx: any, args) => {
        const passkeyKey = await ctx.db
          .query("organizationPasskeyKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        const sshKey = await ctx.db
          .query("organizationSshKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        const passkey = args.rpId === undefined
          ? null
          : await ctx.db
              .query("organizationPasskeys")
              .withIndex("by_organization_rp", (q: any) => q.eq("organization", organization).eq("rpId", args.rpId))
              .unique()
        return {
          passkeyKey: passkeyKey === null ? null : { publicKeySpki: passkeyKey.publicKeySpki },
          sshKey: sshKey === null ? null : { publicKey: sshKey.publicKey },
          passkey: passkey === null ? null : publishedPasskey(passkey),
        }
      },
    }),

    _storePasskeyKey: internalMutationGeneric({
      args: { publicKeySpki: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() },
      returns: v.object({ publicKeySpki: v.string(), created: v.boolean() }),
      handler: async (ctx: any, args) => {
        const existing = await ctx.db
          .query("organizationPasskeyKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        if (existing !== null) return { publicKeySpki: existing.publicKeySpki, created: false }
        await ctx.db.insert("organizationPasskeyKeys", { organization, ...args, createdAt: Date.now() })
        return { publicKeySpki: args.publicKeySpki, created: true }
      },
    }),

    _storePasskeyCredential: internalMutationGeneric({
      args: { rpId: v.string(), credentialId: v.string(), origin: v.optional(v.string()) },
      returns: publicPasskeyValidator,
      handler: async (ctx: any, args): Promise<PublicPasskey> => {
        const existing = await ctx.db
          .query("organizationPasskeys")
          .withIndex("by_organization_rp", (q: any) => q.eq("organization", organization).eq("rpId", args.rpId))
          .unique()
        if (existing !== null) return publishedPasskey(existing)
        const rootKey = await ctx.db
          .query("organizationPasskeyKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        if (rootKey === null) throw new ConvexError({ tag: "KeyNotInitialized", message: PASSKEY_KEY_NOT_INITIALIZED })
        await ctx.db.insert("organizationPasskeys", {
          organization,
          rpId: args.rpId,
          credentialId: args.credentialId,
          publicKeySpki: rootKey.publicKeySpki,
          ...(args.origin === undefined ? {} : { origin: args.origin }),
          createdAt: Date.now(),
        })
        return { credentialId: args.credentialId, publicKeySpki: rootKey.publicKeySpki, rpId: args.rpId }
      },
    }),

    _passkeyForSigning: internalQueryGeneric({
      args: {
        rpId: v.string(),
        credentialId: v.optional(v.string()),
        computeWorker: v.optional(v.object({ device: v.string(), workflows: v.array(v.string()) })),
      },
      handler: async (ctx: any, args): Promise<PasskeySigningMaterial> => {
        if (args.computeWorker !== undefined) {
          const live = await isLiveComputeLaunch(ctx.db, organization, args.computeWorker.device, args.computeWorker.workflows)
          if (!live) return { status: "workerRefused" }
        }
        const credential = args.credentialId !== undefined
          ? await ctx.db
              .query("organizationPasskeys")
              .withIndex("by_organization_credential", (q: any) =>
                q.eq("organization", organization).eq("credentialId", args.credentialId),
              )
              .unique()
          : await ctx.db
              .query("organizationPasskeys")
              .withIndex("by_organization_rp", (q: any) => q.eq("organization", organization).eq("rpId", args.rpId))
              .unique()
        if (credential === null || credential.rpId !== args.rpId) return { status: "notFound" }
        const rootKey = await ctx.db
          .query("organizationPasskeyKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        if (rootKey === null) return { status: "noKey" }
        return {
          status: "ready",
          credentialId: credential.credentialId,
          publicKeySpki: credential.publicKeySpki,
          sealedPrivateKey: rootKey.sealedPrivateKey,
          keyVersion: rootKey.keyVersion,
        }
      },
    }),

    _storeSshKey: internalMutationGeneric({
      args: { publicKey: v.string(), sealedPrivateKey: v.string(), keyVersion: v.number() },
      returns: v.object({ publicKey: v.string(), created: v.boolean() }),
      handler: async (ctx: any, args) => {
        const existing = await ctx.db
          .query("organizationSshKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        if (existing !== null) return { publicKey: existing.publicKey, created: false }
        await ctx.db.insert("organizationSshKeys", { organization, ...args, createdAt: Date.now() })
        return { publicKey: args.publicKey, created: true }
      },
    }),

    _sshForSigning: internalQueryGeneric({
      args: {},
      handler: async (ctx: any) => {
        const row = await ctx.db
          .query("organizationSshKeys")
          .withIndex("by_organization", (q: any) => q.eq("organization", organization))
          .unique()
        return row === null
          ? null
          : { publicKey: row.publicKey, sealedPrivateKey: row.sealedPrivateKey, keyVersion: row.keyVersion }
      },
    }),
  }
}

/**
 * Direct org-server helper for signing a passkey assertion inside an action (such as an org action wiring a mounted
 * connector like `jive-connector-npm`), invoking `keys:signPasskeyInternal` in-process with no HTTP loopback.
 */
export const signOrganizationPasskey = async (
  ctx: { readonly runAction: (reference: any, args: any) => Promise<any> },
  input: {
    readonly module?: string
    readonly rpId: string
    readonly credentialId?: string
    readonly signedBytes: ArrayBuffer
  },
): Promise<{ readonly credentialId: string; readonly publicKeySpki: string; readonly signature: ArrayBuffer }> =>
  await ctx.runAction(makeFunctionReference<"action">(`${input.module ?? DEFAULT_KEYS_MODULE}:signPasskeyInternal`), {
    rpId: input.rpId,
    ...(input.credentialId === undefined ? {} : { credentialId: input.credentialId }),
    signedBytes: input.signedBytes,
  })

/**
 * Direct org-server helper for signing SSH data inside an action, invoking `keys:signSshInternal` in-process with no
 * HTTP loopback.
 */
export const signOrganizationSsh = async (
  ctx: { readonly runAction: (reference: any, args: any) => Promise<any> },
  input: { readonly module?: string; readonly data: ArrayBuffer },
): Promise<{ readonly publicKey: string; readonly signature: ArrayBuffer }> =>
  await ctx.runAction(makeFunctionReference<"action">(`${input.module ?? DEFAULT_KEYS_MODULE}:signSshInternal`), {
    data: input.data,
  })
