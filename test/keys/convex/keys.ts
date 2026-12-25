import { keyFunctions } from "../../../app/keys/functions"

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
  module: "keys",
  workerPasskeyRpIds: {
    publishing: ["www.npmjs.com"],
  },
})
