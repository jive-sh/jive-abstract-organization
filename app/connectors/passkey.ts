import {
  actionGeneric,
  createFunctionHandle,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  type FunctionReference,
} from "convex/server"
import { ConvexError, v, type Infer } from "convex/values"
import { Option } from "effect"
import type { setupStepState } from "jive-abstract-connector"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import { DEFAULT_KEYS_MODULE, signOrganizationPasskey, type PublicPasskey } from "../keys/index"
import { callerOfCall } from "./caller"
import { DEFAULT_CONNECTORS_MODULE } from "./cli-tables"
import { ConnectorInventory, type InstalledConnector } from "./inventory"

/**
 * How the organization's connectors use its passkey, for any connector and any site. A connector's identity declares the
 * sites it may ask a signature for (`passkeySites`), and this server holds it to them:
 *
 * 1. Each deploy (`configurePasskeySigners`) gives every connector that declares a site a handle to `signPasskey` and a
 *    new random key of its own. This server keeps only the key's hash, beside the connector's mount.
 * 2. `signPasskey` finds the mount by that key, reads what the connector installed there declares now, and signs only
 *    for one of those sites. The bytes signed must name the same site (`signOrganizationPasskey`).
 *
 * So a connector gets no signature for a site it didn't declare, whatever its code asks. It can't pass for another
 * connector either: it never sees another's key, and a handle says nothing of who runs it.
 */

type SetupStepState = Infer<typeof setupStepState>

/** One account's passkey step as apps before 0.76.0 read it. */
export const passkeySetupValidator = v.object({
  rpId: v.string(),
  tfaSetupUrl: v.union(v.string(), v.null()),
  instructions: v.string(),
  signerConfigured: v.boolean(),
  verified: v.boolean(),
  verifiedAt: v.union(v.number(), v.null()),
})
export type PasskeySetup = Infer<typeof passkeySetupValidator>

export const passkeySetupOf = (setup: ReadonlyArray<SetupStepState>): Option.Option<PasskeySetup> =>
  Option.map(Option.fromUndefinedOr(setup[0]), ({ rpId, url, instructions, signerConfigured, completedAt }) => ({
    rpId,
    tfaSetupUrl: url ?? null,
    instructions,
    signerConfigured,
    verified: completedAt !== undefined,
    verifiedAt: completedAt ?? null,
  }))

export const configurePasskeySignersResultValidator = v.object({
  configured: v.array(v.string()),
  skipped: v.array(v.string()),
})
export type ConfigurePasskeySignersResult = Infer<typeof configurePasskeySignersResultValidator>

export const completeSetupStepResultValidator = v.union(
  v.object({ status: v.literal("completed") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
export type CompleteSetupStepResult = Infer<typeof completeSetupStepResultValidator>

/** What this server calls on a connector component for its setup (`ConnectorConnectionApi` in jive-abstract-connector). */
interface SetupConnection {
  readonly forOrganization: FunctionReference<"query", "public", { organization: string }, ReadonlyArray<{ readonly connection: string; readonly setup?: ReadonlyArray<SetupStepState> }>>
  readonly configurePasskeySigner: FunctionReference<"mutation", "public", { organization: string; signer: string; key: string }, null>
  readonly completeSetupStep: FunctionReference<
    "action", "public", { connection: string; organization: string; step: string },
    { readonly status: "completed" } | { readonly status: "missing" } | { readonly status: "refused"; readonly reason: string }
  >
}

const refused = (reason: string): { readonly status: "refused"; readonly reason: string } => ({ status: "refused", reason })
const NOT_CONNECTED = refused("That account is not connected.")

/** The sites a connector may ask signatures for: none for one built before identities declared them. */
const passkeySitesOf = ({ identity }: InstalledConnector): ReadonlyArray<string> => {
  const declared: unknown = identity.passkeySites
  return Array.isArray(declared) ? identity.passkeySites : []
}

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
const hashOf = async (key: string): Promise<string> =>
  base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))))

const passkeySiteRefused = (message: string) => new ConvexError({ tag: "PasskeySiteRefused", message })

export const passkeyConnectorFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly keysModule?: string
  readonly module?: string
}) => {
  const { organization } = input
  const keysModule = input.keysModule ?? DEFAULT_KEYS_MODULE
  const ownFunction = <Type extends "query" | "mutation" | "action">(name: string) =>
    makeFunctionReference<Type>(`${input.module ?? DEFAULT_CONNECTORS_MODULE}:${name}`) as unknown as FunctionReference<Type, "internal", any, any>
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const inventory = new ConnectorInventory(input)
  const connectionOf = (mount: string) => (input.components[mount] as { readonly connection: SetupConnection }).connection

  return {
    /**
     * Gives each installed connector that declares a passkey site its signer, with a new key, and forgets the keys of
     * connectors that declare none any more. Run on every deploy, after `keys:initialize`.
     */
    configurePasskeySigners: internalActionGeneric({
      args: {},
      returns: configurePasskeySignersResultValidator,
      handler: async (ctx): Promise<ConfigurePasskeySignersResult> => {
        const signing = input.installed.filter((connector) => passkeySitesOf(connector).length > 0)
        // Made in an action, since a mutation's random values are seeded.
        const signers = await Promise.all(signing.map(async ({ mount }) => {
          const key = base64Url(crypto.getRandomValues(new Uint8Array(32)))
          return { mount, key, keyHash: await hashOf(key) }
        }))
        return await ctx.runMutation(ownFunction<"mutation">("_storePasskeySigners"), { signers })
      },
    }),

    /** Stores each signer's key hash in the same transaction that gives the connector the key. */
    _storePasskeySigners: internalMutationGeneric({
      args: { signers: v.array(v.object({ mount: v.string(), key: v.string(), keyHash: v.string() })) },
      returns: configurePasskeySignersResultValidator,
      handler: async (ctx: any, { signers }): Promise<ConfigurePasskeySignersResult> => {
        const earlier = await ctx.db.query("connectorPasskeySigners").withIndex("by_organization_key", (q: any) => q.eq("organization", organization)).collect()
        for (const row of earlier) await ctx.db.delete(row._id)
        const configured: Array<string> = []
        const skipped: Array<string> = []
        if (signers.length === 0) return { configured, skipped }
        const signer = await createFunctionHandle(ownFunction<"action">("signPasskey"))
        for (const { mount, key, keyHash } of signers) {
          try {
            await ctx.runMutation(connectionOf(mount).configurePasskeySigner, { organization, signer, key })
          } catch {
            // The connector takes no signer, so nothing may sign with this key. Its accounts say the signer is missing.
            skipped.push(mount)
            continue
          }
          await ctx.db.insert("connectorPasskeySigners", { organization, mount, keyHash })
          configured.push(mount)
        }
        return { configured, skipped }
      },
    }),

    _passkeySignerMount: internalQueryGeneric({
      args: { keyHash: v.string() },
      returns: v.union(v.string(), v.null()),
      handler: async (ctx: any, { keyHash }): Promise<string | null> =>
        (await ctx.db.query("connectorPasskeySigners")
          .withIndex("by_organization_key", (q: any) => q.eq("organization", organization).eq("keyHash", keyHash)).unique())?.mount ?? null,
    }),

    /**
     * Signs a WebAuthn assertion with the organization's passkey for the connector `key` belongs to, and only for a site
     * that connector's identity declares. Connectors reach it by the handle `configurePasskeySigners` gave them.
     */
    signPasskey: internalActionGeneric({
      args: { key: v.string(), rpId: v.string(), credentialId: v.optional(v.string()), signedBytes: v.bytes() },
      returns: v.object({ credentialId: v.string(), signature: v.bytes() }),
      handler: async (ctx, { key, rpId, credentialId, signedBytes }): Promise<{ credentialId: string; signature: ArrayBuffer }> => {
        const mount: string | null = await ctx.runQuery(ownFunction<"query">("_passkeySignerMount"), { keyHash: await hashOf(key) })
        const connector = input.installed.find((one) => one.mount === mount)
        if (connector === undefined) throw passkeySiteRefused("No installed connector has that passkey signer.")
        if (!passkeySitesOf(connector).includes(rpId)) {
          throw passkeySiteRefused(`${connector.identity.name} doesn't declare ${rpId} as a site it uses the organization's passkey on.`)
        }
        const signed = await signOrganizationPasskey(ctx, {
          organization, module: keysModule, rpId, signedBytes, ...(credentialId === undefined ? {} : { credentialId }),
        })
        return { credentialId: signed.credentialId, signature: signed.signature }
      },
    }),

    /**
     * An owner's "I've done it" on one setup step of one of the organization's accounts. The connector asks its own
     * system for proof before it records the step; the owner's word alone completes nothing.
     */
    completeSetupStep: actionGeneric({
      args: { connectionId: v.string(), step: v.string() },
      returns: completeSetupStepResultValidator,
      handler: async (ctx, { connectionId, step }): Promise<CompleteSetupStepResult> => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") {
          return refused("Only an owner of this organization may complete an account's setup.")
        }
        const address = inventory.addressOf(connectionId)
        if (address === null) return NOT_CONNECTED
        const connection = connectionOf(address.connector.mount)
        const accounts = await ctx.runQuery(connection.forOrganization, { organization })
        const account = accounts.find((one) => one.connection === address.componentConnection)
        if (account === undefined) return NOT_CONNECTED
        const wanted = account.setup?.find((one) => one.step === step)
        if (wanted === undefined) return refused("That account has no such setup step.")
        const passkey: PublicPasskey | null = await ctx.runQuery(
          makeFunctionReference<"query">(`${keysModule}:lookupPasskeyInternal`) as unknown as FunctionReference<"query", "internal", { rpId: string }, PublicPasskey | null>,
          { rpId: wanted.rpId },
        )
        if (passkey === null) return refused(`This organization has no passkey for ${wanted.rpId} yet.`)
        const answer = await ctx.runAction(connection.completeSetupStep, { connection: address.componentConnection, organization, step })
        return answer.status === "missing" ? NOT_CONNECTED : answer
      },
    }),

    /**
     * What apps before 0.76.0 call instead of `completeSetupStep`. It took the owner's word, and a mutation can't ask the
     * connector's system for proof, so it completes nothing and says where to do it.
     */
    markPasskeyVerified: mutationGeneric({
      args: { connectionId: v.string() },
      returns: v.object({ status: v.literal("refused"), reason: v.string() }),
      handler: async (): Promise<{ readonly status: "refused"; readonly reason: string }> => refused("Update Jive to finish this account's setup."),
    }),
  }
}
