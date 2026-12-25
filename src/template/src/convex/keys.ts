import { keyFunctions } from "jive-abstract-organization/app/index.js"
import { organization } from "./organization"

/**
 * The organization's passkey (P-256) and SSH (Ed25519) key storage and signing APIs. Private keys stay sealed under
 * this server's `CONNECTION_KEY` and never leave this Convex deployment. `initialize` runs idempotently during deploy.
 * `lookupPasskeyInternal`, `signPasskeyInternal` and `signSshInternal` let mounted connectors sign directly with no
 * HTTP loopback.
 */
export const {
  initialize,
  createPasskey,
  lookupPasskey,
  listPasskeys,
  signPasskeyAssertion,
  sshPublicKey,
  signWithSshKey,
  lookupPasskeyInternal,
  signPasskeyInternal,
  signSshInternal,
  _keyState,
  _storePasskeyKey,
  _storePasskeyCredential,
  _passkeyForSigning,
  _storeSshKey,
  _sshForSigning,
} = keyFunctions({ organization })
