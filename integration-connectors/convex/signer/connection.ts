import { passkeyConnector } from "../../../test/passkey-connectors";
import { signerIdentity } from "./identity";

const { connection } = passkeyConnector({ identity: signerIdentity, proves: () => true });

export const {
  status,
  types,
  schema,
  forOrganization,
  connect,
  disconnect,
  forget,
  store,
  sealedOf,
  configurePasskeySigner,
  passkeySignerOf,
  completeSetupStep,
  startSetupStep,
  pollSetupStep,
  recordSetupStep,
  expireSignIn,
} = connection;
