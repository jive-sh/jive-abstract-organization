import { componentsGeneric } from "convex/server";
import { CONNECTOR_DEFAULTS, connectorFunctions } from "../../app/index";
import { connectors, organization } from "./installed";

export const {
  connections,
  serverEnvironment,
  readback,
  call,
  issue,
  caller,
  allow,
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
} = connectorFunctions({ ...CONNECTOR_DEFAULTS, organization, installed: connectors, components: componentsGeneric() });
