import {
  createFunctionHandle,
  internalActionGeneric,
  makeFunctionReference,
  mutationGeneric,
  type FunctionReference,
} from "convex/server"
import { v, type Infer } from "convex/values"
import { pipelineIdentitiesOf } from "../ci-gate/claims"
import { DEFAULT_KEYS_MODULE, type PublicPasskey } from "../keys/index"
import { callerOfCall } from "./caller"
import { ConnectorInventory, type InstalledConnector } from "./inventory"

/** Relying party ID for npm WebAuthn security keys (`jive-connector-npm`). */
export const NPM_PASSKEY_RP_ID = "www.npmjs.com"

/**
 * v1 connect-flow passkey setup metadata surfaced on npm connection entries in `connectors:groups`.
 * Mirrors the per-connection status reported by `jive-connector-npm`'s `passkeyReference:setupStatuses`.
 */
export const passkeySetupValidator = v.object({
  rpId: v.string(),
  tfaSetupUrl: v.union(v.string(), v.null()),
  instructions: v.string(),
  signerConfigured: v.boolean(),
  verified: v.boolean(),
  verifiedAt: v.union(v.number(), v.null()),
})
export type PasskeySetup = Infer<typeof passkeySetupValidator>

export const configurePasskeySignersResultValidator = v.object({
  configured: v.array(v.string()),
  skipped: v.array(v.string()),
})
export type ConfigurePasskeySignersResult = Infer<typeof configurePasskeySignersResultValidator>

export const markPasskeyVerifiedResultValidator = v.union(
  v.object({
    status: v.literal("verified"),
    connectionId: v.string(),
    account: v.string(),
    passkeyId: v.string(),
    verifiedAt: v.number(),
  }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
export type MarkPasskeyVerifiedResult = Infer<typeof markPasskeyVerifiedResultValidator>

interface PasskeyReferenceComponent {
  readonly passkeyReference?: {
    readonly configureSigner?: FunctionReference<
      "mutation",
      "public",
      { organization: string; signerHandle: string | null; passkeyId?: string },
      null
    >
    readonly setupStatuses?: FunctionReference<"query", "public", { organization: string }, ReadonlyArray<unknown>>
    readonly markVerified?: FunctionReference<
      "mutation",
      "public",
      { organization: string; connection: string; passkeyId: string },
      unknown
    >
  }
}

interface RawSetupStatusEntry {
  readonly connection: string
  readonly rpId: string
  readonly tfaSetupUrl: string | null
  readonly instructions: string
  readonly signerConfigured: boolean
  readonly verified: boolean
  readonly verifiedAt: number | null
}

const isPasskeySetupEntry = (value: unknown): value is RawSetupStatusEntry => {
  if (value === null || typeof value !== "object") return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry["connection"] === "string" &&
    typeof entry["rpId"] === "string" &&
    (entry["tfaSetupUrl"] === null || typeof entry["tfaSetupUrl"] === "string") &&
    typeof entry["instructions"] === "string" &&
    typeof entry["signerConfigured"] === "boolean" &&
    typeof entry["verified"] === "boolean" &&
    (entry["verifiedAt"] === null || typeof entry["verifiedAt"] === "number")
  )
}

const isVerifiedComponentReply = (
  value: unknown,
): value is { readonly status: "verified"; readonly account: string; readonly passkeyId: string; readonly verifiedAt: number } => {
  if (value === null || typeof value !== "object") return false
  const reply = value as Record<string, unknown>
  return (
    reply["status"] === "verified" &&
    typeof reply["account"] === "string" &&
    typeof reply["passkeyId"] === "string" &&
    typeof reply["verifiedAt"] === "number"
  )
}

const isRefusedComponentReply = (value: unknown): value is { readonly status: "refused"; readonly reason: string } => {
  if (value === null || typeof value !== "object") return false
  const reply = value as Record<string, unknown>
  return reply["status"] === "refused" && typeof reply["reason"] === "string"
}

const refused = (reason: string): MarkPasskeyVerifiedResult => ({ status: "refused", reason })

/**
 * Reads v1 passkey setup metadata from an installed npm connector (`passkeyReference:setupStatuses`), keyed by the
 * component's connection id. Fails soft (empty map) when the connector is not npm or runs an older version without
 * `passkeyReference:setupStatuses`.
 */
export const readNpmPasskeySetupStatuses = async (
  ctx: { readonly runQuery: (reference: any, args: any) => Promise<any> },
  input: { readonly organization: string; readonly connector: InstalledConnector; readonly component: unknown },
): Promise<ReadonlyMap<string, PasskeySetup>> => {
  const byConnection = new Map<string, PasskeySetup>()
  if (input.connector.identity.system !== "npm") return byConnection
  const setupStatuses = (input.component as PasskeyReferenceComponent | undefined)?.passkeyReference?.setupStatuses
  if (setupStatuses === undefined) return byConnection
  try {
    const statuses = await ctx.runQuery(setupStatuses, { organization: input.organization })
    if (!Array.isArray(statuses)) return byConnection
    for (const entry of statuses) {
      if (isPasskeySetupEntry(entry)) {
        byConnection.set(entry.connection, {
          rpId: entry.rpId,
          tfaSetupUrl: entry.tfaSetupUrl,
          instructions: entry.instructions,
          signerConfigured: entry.signerConfigured,
          verified: entry.verified,
          verifiedAt: entry.verifiedAt,
        })
      }
    }
  } catch {
    // Fail-soft on older pinned jive-connector-npm versions that lack passkeyReference:setupStatuses.
  }
  return byConnection
}

/**
 * Organization connector functions wiring `keyFunctions` to mounted `jive-connector-npm` components:
 * - `configurePasskeySigners` (internal action, run during deploy after `keys:initialize`): creates an internal
 *   Convex function handle to `keys:signPasskeyInternal` and registers it on every installed npm connector.
 * - `markPasskeyVerified` (public mutation, owners only): records that the organization's `www.npmjs.com` passkey
 *   has been enrolled/verified on a connected npm account.
 */
export const passkeyConnectorFunctions = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly keysModule?: string
}) => {
  const { organization } = input
  const keysModule = input.keysModule ?? DEFAULT_KEYS_MODULE
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const inventory = new ConnectorInventory(input)

  return {
    /**
     * Registers an internal Convex function handle for `keys:signPasskeyInternal` on every installed npm connector
     * (`passkeyReference:configureSigner`). Fails soft per mount when an older pinned npm connector does not expose
     * `passkeyReference:configureSigner` yet.
     */
    configurePasskeySigners: internalActionGeneric({
      args: {},
      returns: configurePasskeySignersResultValidator,
      handler: async (ctx): Promise<ConfigurePasskeySignersResult> => {
        const npmConnectors = input.installed.filter(({ identity }) => identity.system === "npm")
        if (npmConnectors.length === 0) return { configured: [], skipped: [] }
        const signerHandle = await createFunctionHandle(
          makeFunctionReference<"action">(`${keysModule}:signPasskeyInternal`),
        )
        const configured: Array<string> = []
        const skipped: Array<string> = []
        for (const connector of npmConnectors) {
          const configureSigner = (input.components[connector.mount] as PasskeyReferenceComponent | undefined)
            ?.passkeyReference?.configureSigner
          if (configureSigner === undefined) {
            skipped.push(connector.mount)
            continue
          }
          try {
            await ctx.runMutation(configureSigner, { organization, signerHandle })
            configured.push(connector.mount)
          } catch {
            // Fail-soft on older pinned jive-connector-npm deployments lacking passkeyReference:configureSigner.
            skipped.push(connector.mount)
          }
        }
        return { configured, skipped }
      },
    }),

    /**
     * Marks the organization's `www.npmjs.com` passkey as verified on one of this organization's npm connections.
     * Restricted to organization owners; refuses if no `www.npmjs.com` passkey exists in `keys` yet.
     */
    markPasskeyVerified: mutationGeneric({
      args: { connectionId: v.string() },
      returns: markPasskeyVerifiedResultValidator,
      handler: async (ctx, { connectionId }): Promise<MarkPasskeyVerifiedResult> => {
        const who = await callerOfCall(ctx, { organization, pipelineIdentities })
        if (who.status !== "allowed") return refused(who.reason)
        if (who.caller.kind !== "person" || who.caller.role !== "owner") {
          return refused("Only an owner of this organization may mark a passkey verified.")
        }
        const existing = await inventory.connection(ctx, connectionId)
        const address = existing === null ? null : inventory.addressOf(connectionId)
        if (address === null) return refused("That account is not connected.")
        if (address.connector.identity.system !== "npm") {
          return refused("Passkey verification is only supported for npm connections.")
        }
        let key: PublicPasskey | null
        try {
          key = (await ctx.runQuery(
            makeFunctionReference<"query">(`${keysModule}:lookupPasskeyInternal`),
            { rpId: NPM_PASSKEY_RP_ID },
          )) as PublicPasskey | null
        } catch {
          return refused("This organization has not enabled passkey storage yet.")
        }
        if (key === null || typeof key.credentialId !== "string" || key.credentialId.length === 0) {
          return refused(`This organization has no passkey for ${NPM_PASSKEY_RP_ID} yet.`)
        }
        const markVerified = (input.components[address.connector.mount] as PasskeyReferenceComponent | undefined)
          ?.passkeyReference?.markVerified
        if (markVerified === undefined) {
          return refused("This npm connector version does not support passkey verification.")
        }
        let result: unknown
        try {
          result = await ctx.runMutation(markVerified, {
            organization,
            connection: address.componentConnection,
            passkeyId: key.credentialId,
          })
        } catch {
          return refused("This npm connector version does not support passkey verification.")
        }
        if (isVerifiedComponentReply(result)) {
          return {
            status: "verified",
            connectionId,
            account: result.account,
            passkeyId: result.passkeyId,
            verifiedAt: result.verifiedAt,
          }
        }
        if (isRefusedComponentReply(result)) return refused(result.reason)
        return refused("Could not verify the passkey for that npm connection.")
      },
    }),
  }
}
