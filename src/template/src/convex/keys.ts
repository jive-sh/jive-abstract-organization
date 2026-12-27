import { keyFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { organization } from "./organization";
import { organizationDefinition } from "./organizationDefinition";

/**
 * The organization's passkey (P-256) and SSH (Ed25519) key storage and signing APIs. Private keys stay sealed under
 * this server's `CONNECTION_KEY` and never leave this Convex deployment. `initialize` runs idempotently during deploy.
 * `lookupPasskeyInternal` and `signSshInternal` are for this server's own functions. A connector signs with the passkey
 * through `connectors:signPasskey`, only for the sites it declares.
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
  signSshInternal,
  _keyState,
  _storePasskeyKey,
  _storePasskeyCredential,
  _passkeyForSigning,
  _storeSshKey,
  _sshForSigning,
} = keyFunctions({ organization }, teamAuth(organizationDefinition.policy));
