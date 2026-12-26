import { defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * The organization's key tables, spread into its Convex `schema.ts`:
 * - `organizationPasskeyKeys`: one P-256 root signing key per organization, reused for every passkey credential the
 *   organization registers. The PKCS#8 private key is AES-256-GCM sealed at rest under `CONNECTION_KEY` with an
 *   explicit context binding; it never leaves the organization's Convex server.
 * - `organizationPasskeys`: registered WebAuthn passkey credentials per relying party (`rpId`), each referencing the
 *   organization's single P-256 root key and storing only public metadata (`credentialId`, `publicKeySpki`, `rpId`).
 * - `connectorPasskeySigners`: which installed connector each passkey signing key belongs to. Only the key's hash is kept;
 *   the connector's own component holds the key (`app/connectors/passkey.ts`).
 * - `organizationSshKeys`: one Ed25519 SSH key per organization, with its PKCS#8 private key sealed under
 *   `CONNECTION_KEY` and its OpenSSH public key line carrying the `jive.sh` comment.
 */
export const keyTables = {
  organizationPasskeyKeys: defineTable({
    organization: v.string(),
    /** SPKI, base64. */
    publicKeySpki: v.string(),
    /** PKCS#8 base64, AES-256-GCM sealed under `CONNECTION_KEY` version `keyVersion`. */
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
  }).index("by_organization", ["organization"]),

  organizationPasskeys: defineTable({
    organization: v.string(),
    rpId: v.string(),
    /** 16 random bytes, base64url (no padding). */
    credentialId: v.string(),
    /** SPKI, base64, matching the organization's single P-256 root key. */
    publicKeySpki: v.string(),
    /** Optional WebAuthn origin recorded when the passkey was created. */
    origin: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_organization_rp", ["organization", "rpId"])
    .index("by_organization_credential", ["organization", "credentialId"]),

  connectorPasskeySigners: defineTable({
    organization: v.string(),
    mount: v.string(),
    /** SHA-256 of the connector's signing key, base64url. */
    keyHash: v.string(),
  }).index("by_organization_key", ["organization", "keyHash"]),

  organizationSshKeys: defineTable({
    organization: v.string(),
    /** OpenSSH `authorized_keys` line (`ssh-ed25519 <base64 blob> jive.sh`). */
    publicKey: v.string(),
    /** PKCS#8 base64, AES-256-GCM sealed under `CONNECTION_KEY` version `keyVersion`. */
    sealedPrivateKey: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
  }).index("by_organization", ["organization"]),
};

/** Public passkey metadata returned by creation, lookup and listing APIs; never carries key material. */
export const publicPasskeyValidator = v.object({
  credentialId: v.string(),
  publicKeySpki: v.string(),
  rpId: v.string(),
});

/** Public SSH key metadata returned by `sshPublicKey`; never carries key material. */
export const sshPublicKeyValidator = v.object({
  publicKey: v.string(),
});

export interface PublicPasskey {
  readonly credentialId: string;
  readonly publicKeySpki: string;
  readonly rpId: string;
}
