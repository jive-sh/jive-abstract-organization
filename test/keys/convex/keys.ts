import { keyFunctionsWith } from "../../../app/keys/functions";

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
} = keyFunctionsWith({
  organization: "acme",
  module: "keys",
  workerPasskeyRpIds: {
    publishing: ["www.npmjs.com"],
  },
});
