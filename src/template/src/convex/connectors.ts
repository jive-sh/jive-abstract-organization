import { componentsGeneric } from "convex/server";
import { CONNECTOR_DEFAULTS, connectorFunctions, teamAuth } from "jive-abstract-organization/app/index.js";
import { requiredRepositoryFunctions } from "jive-abstract-organization/app/connectors/required-repositories.js";
import { connectors, organization } from "./installed";
import { organizationDefinition } from "./organizationDefinition";

/**
 * The functions over the organization's connectors. `connections` (the organization's own inventory),
 * `serverEnvironment`, `configurePasskeySigners`, `signPasskey`, `runDeploySetup`, `removeResource`, `connectFromVariable`
 * and `sealForImport` are internal. `call`, `issue` and `allow` are public, for a job the CI gate lets in (`auth.config.ts`) or a person Jive
 * signed a token for, and each connector checks the caller's grant before it acts; `caller` says who the server takes
 * the caller for, which the deploy checks with its own job's token. `groups`, `startSignIn`, `pollSignIn` and
 * `completeSetupStep` are the app's Connectors flow, for the organization's people. `discover`, `connect`,
 * `pollConnect`, `disconnect`, `on`, `setProviderDefault`, `clearProviderDefault`, `setBinding` and `removeBinding`
 * (plus the internal `_cliState` and alias/pending helpers) back the generic CLI v2 `jive org <org> connect|disconnect|on`
 * surface.
 */
export const {
  connections,
  serverEnvironment,
  configurePasskeySigners,
  signPasskey,
  runDeploySetup,
  removeResource,
  call,
  issue,
  allow,
  caller,
  connectFromVariable,
  sealForImport,
  pendingGitHostHandoffTarget,
  importPendingHandoff,
  groups,
  startSignIn,
  pollSignIn,
  completeSetupStep,
  markPasskeyVerified,
  discover,
  connect,
  pollConnect,
  disconnect,
  on,
  setProviderDefault,
  clearProviderDefault,
  setBinding,
  removeBinding,
  _storePasskeySigners,
  _passkeySignerMount,
  _cliState,
  _recordConnectionAlias,
  _deleteConnectionAlias,
  _recordPendingConnect,
  _readPendingConnect,
  _clearPendingConnect,
} = connectorFunctions({
  ...CONNECTOR_DEFAULTS,
  ...teamAuth(organizationDefinition.policy),
  organization,
  installed: connectors,
  declaredResources: organizationDefinition.resources,
  workflows: organizationDefinition.workflows,
  components: componentsGeneric(),
});

/** Repository choices for an owner setting up the organization's infrastructure repository. */
export const { repositoryChoices, verifyRepositoryChoice } = requiredRepositoryFunctions(
  {
    organization,
    installed: connectors,
    components: componentsGeneric(),
  },
  teamAuth(organizationDefinition.policy),
);
