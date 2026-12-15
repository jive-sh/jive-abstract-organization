import { Effect } from "effect"
import { open, seal, type SealedCredential } from "jive-abstract-connector"
import { publicKeyLine, sshBlob } from "./wire"

export interface SealedSshKey extends SealedCredential {
  readonly publicKey: string
}

// Connector credentials use a different authenticated context even on this same deployment.
const binding = (input: { readonly organizationId: string; readonly publicKey: string }) =>
  JSON.stringify({ purpose: "organization-ssh", organizationId: input.organizationId, publicKey: input.publicKey })

const unavailable = () => new Error("Organization SSH key unavailable.")

export class OrganizationSshKey {
  constructor(private readonly input: { readonly organizationId: string; readonly connectionKey: string | undefined }) {}

  *generate(): Effect.fn.Return<SealedSshKey, Error> {
    const { organizationId, connectionKey } = this.input
    return yield* Effect.tryPromise({
      try: async () => {
        const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
        if (!("privateKey" in pair)) throw unavailable()
        const publicKey = publicKeyLine(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))
        const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))
        try {
          const encrypted = await seal(connectionKey, btoa(String.fromCharCode(...pkcs8)), binding({ organizationId, publicKey }))
          if (typeof encrypted === "string") throw unavailable()
          return { publicKey, ...encrypted }
        } finally {
          pkcs8.fill(0)
        }
      },
      catch: unavailable,
    })
  }

  *sign(input: { readonly key: SealedSshKey; readonly data: ArrayBuffer }): Effect.fn.Return<ArrayBuffer, Error> {
    const { organizationId, connectionKey } = this.input
    return yield* Effect.tryPromise({
      try: async () => {
        const opened = await open(connectionKey, input.key, binding({ organizationId, publicKey: input.key.publicKey }))
        if (typeof opened === "string") throw unavailable()
        const pkcs8 = Uint8Array.from(atob(opened.plaintext), (character) => character.charCodeAt(0))
        try {
          const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"])
          const signature = await crypto.subtle.sign({ name: "Ed25519" }, key, input.data)
          return sshBlob(new Uint8Array(signature)).buffer
        } finally {
          pkcs8.fill(0)
        }
      },
      catch: unavailable,
    })
  }
}
