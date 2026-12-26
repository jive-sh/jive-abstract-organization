import { keyFunctions } from "../../app/index";
import { organization } from "./installed";

export const { initialize, createPasskey, lookupPasskeyInternal, _keyState, _storePasskeyKey, _storePasskeyCredential, _passkeyForSigning, _storeSshKey } =
  keyFunctions({ organization });
