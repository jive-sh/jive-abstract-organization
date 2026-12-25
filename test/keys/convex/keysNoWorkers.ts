import { keyFunctions } from "../../../app/keys/functions"

/** Keys module configured with no `workerPasskeyRpIds` (default fail-closed: zero worker access). */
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
} = keyFunctions({
  organization: "acme",
  module: "keysNoWorkers",
})
