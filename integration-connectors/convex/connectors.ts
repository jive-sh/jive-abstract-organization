import { componentsGeneric } from "convex/server";
import { CONNECTOR_DEFAULTS, connectorFunctions, organizationAuthz } from "../../app/index";
import { connectors, organization } from "./installed";
import { authzPolicy } from "./teams";

export const {
  connections,
  serverEnvironment,
  readback,
  call,
  issue,
  discover,
  on,
  connectFromVariable,
  pendingConvexSelfConnectionTarget,
  connectConvexSelf,
  sealForImport,
  groups,
  startSignIn,
  pollSignIn,
  configurePasskeySigners,
  signPasskey,
  completeSetupStep,
  startSetupStep,
  pollSetupStep,
  _storePasskeySigners,
  _passkeySignerMount,
} = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  ...organizationAuthz(authzPolicy),
  organization,
  installed: connectors,
  components: componentsGeneric(),
});
