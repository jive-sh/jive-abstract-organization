/**
 * What an organization's Convex app imports (`jive-abstract-organization/app/index.js`): installing its connectors and
 * workflows, the functions over them, resource binding, the CI gate and worker access. Kept apart from the package's
 * main entry, which holds the CLI's deploy code and `jive create`'s hook, neither of which Convex can bundle.
 */
export { organizationAuthConfig, organizationAuthConfigWithKeys, publishedKeys, type TrustedKeys } from "./auth-config";
export {
  callerOf,
  personCallerFromSession,
  resolveCaller,
  resolvePersonCaller,
  type Caller,
  type CallerAnswer,
  type PersonCaller,
  type PersonCallerAnswer,
} from "./callers";
export {
  DEFAULT_SESSION_SYNC_MODULE,
  ORG_MASTER_LABEL,
  ORG_SESSION_LABEL_PREFIX,
  ORG_SESSION_TOKEN_PREFIX,
  SESSION_SYNC_PATH,
  SESSION_SYNC_SECRET_VARIABLE,
  SESSION_SYNC_SIGNATURE_HEADER,
  SESSION_SYNC_SIGNATURE_WINDOW_MS,
  SESSION_SYNC_TIMESTAMP_HEADER,
  STALE_SYNC_CUTOFF_MS,
  bearerTokenFromRequest,
  deriveOrgMaster,
  deriveOrgSessionToken,
  deriveOrgSessionTokenHash,
  installSessionSyncHttp,
  resolveBearerSyncedSession,
  resolveSyncedSession,
  resolveSyncedSessionHashInDb,
  sessionSyncEventValidator,
  sessionSyncFunctions,
  sessionSyncHttp,
  sessionSyncTables,
  sha256Hex,
  signSessionSyncPush,
  syncedSessionPayloadValidator,
  verifySessionSyncPush,
  type SessionSyncActionReader,
  type SessionSyncAuthCtx,
  type SessionSyncDbReader,
  type SessionSyncEvent,
  type SessionSyncModel,
  type SyncedSession,
  type SyncedSessionPayload,
  type SyncedSessionResolution,
} from "./session-sync/index";
export {
  commentTables,
  workflowCommentFunctions,
  WORKFLOW_COMMENTS_SERVICE,
  type CommentAuthor,
  type CommentTaskFields,
  type Reactor,
  type WorkflowCommentsInput,
  type WorkflowVersion,
} from "./comments/index";
export {
  ciJobHolder,
  GITHUB_OWNER_ID_VARIABLE,
  GITHUB_OWNER_LOGIN_VARIABLE,
  JOB_TOKEN_MAX_AGE_MS,
  SHARED_PIPELINE_WORKFLOW_REF,
  jobHolder,
  pipelineCiJobOf,
  pipelineIdentitiesOf,
  pipelineJobOf,
  type CiGateAnswer,
  type GateAnswer,
  type PipelineCiJob,
  type PipelineIdentity,
  type PipelineJob,
} from "./ci-gate/claims";
export { CI_CALLER_PATH, namedHttpBase, organizationHttpBase } from "./ci-gate/http";
export { CI_HTTP_DEFAULTS, ciPipelineOperation, installCiHttp, type CiHttpInput } from "./ci-gate/http";
export { computeFunctions } from "./compute/functions";
export { computeLauncherFunctions } from "./compute/integration";
export { computeLauncherTables } from "@jive-sh/workflow-platform";
export { machineLaunchUses, workflowHolder } from "./compute/launcher-tables";
export { COMPUTE_PROVIDER, workerReportPath } from "./compute/worker-report";
export {
  DEPENDENCY_DEFAULTS,
  dependencyFunctions,
  dependencyTables,
  DEPENDENCIES_HOLDER,
  type DependencyInput,
  SOURCE_OWNER_ID_VARIABLE,
  SOURCE_REPOSITORY_ID_VARIABLE,
  SOURCE_REPOSITORY_VARIABLE,
} from "./dependencies/index";
export { lockCallback } from "./dependencies/lock-callback";
export { PREPARATION_CALLBACK } from "./dependencies/lock-preparation";
export { CONNECTOR_DEFAULTS, connectorFunctions, type ConnectorSettings } from "./connectors/functions";
export {
  CI_DISCOVER_PATH,
  CI_ON_PATH,
  connectorCliTables,
  DEFAULT_CONNECTORS_MODULE,
  DEFAULT_DEPENDENCIES_MODULE,
  providerSchemaValidator,
  serializedOperationValidator,
  serializedResourceArgumentValidator,
  serializedResourceTypeValidator,
  serializedSetupValidator,
  type ConnectorCliDataModel,
  type ConnectorProviderSchema,
  type SerializedOperation,
  type SerializedResourceArgument,
  type SerializedResourceType,
  type SerializedSetup,
} from "./connectors/cli-tables";
export {
  deploySetupConfigValidator,
  deploySetupConnectionValidator,
  deploySetupFunctions,
  deploySetupItemResultValidator,
  deploySetupLinkedResourceValidator,
  deploySetupReportValidator,
  deploySetupResourceValidator,
  type DeploySetupConfigInput,
  type DeploySetupConnection,
  type DeploySetupItemResult,
  type DeploySetupLinkedResourceInput,
  type DeploySetupReport,
  type DeploySetupResourceInput,
} from "./connectors/setup";
export {
  discoveredConnectionValidator,
  discoveredConnectorValidator,
  providerDefaultValidator,
  type DiscoveredConnection,
  type DiscoveredConnector,
  type ProviderDefault,
} from "./connectors/catalog";
export {
  declaredResourceValidator,
  discoveredBindingValidator,
  discoverResultValidator,
  type DeclaredResource,
  type DiscoveredBinding,
  type DiscoverResult,
} from "./connectors/cli";
export { connectResultValidator, type ConnectResult } from "./connectors/connect";
export { type InstallConnectorOutcome } from "./connectors/missing-connector";
export { onResultValidator, resolvedConnectionValidator, type OnResult, type ResolvedConnection } from "./connectors/on";
export { connectionMoveTables } from "./connectors/connection-moves";
export { connectorGroupsValidator, signInResultValidator } from "./connectors/sign-in";
export {
  completeSetupStepResultValidator,
  configurePasskeySignersResultValidator,
  passkeySetupValidator,
  type CompleteSetupStepResult,
  type ConfigurePasskeySignersResult,
  type PasskeySetup,
} from "./connectors/passkey";
export { connectorAppEnv, installConnectors, type ConnectorAppEnv, type ConnectorEnvManifest, type ConnectorMount } from "./connectors/install";
export { ConnectorInventory, connectionValidator, type Connection, type InstalledConnector } from "./connectors/inventory";
export { encodedTaskFields } from "./workflows/task-fields";
export { workflowFunctions } from "./workflows/functions";
export { type InstalledWorkflow, type OrganizationWorkflow } from "./workflows/installed";
export { installWorkflows } from "./workflows/install";
export { readSpendingLimit, recordSpendingReading, spendingLimitTables } from "./workflows/spending-limit";
export { workflowAdmissionTables } from "./workflows/admission";
export { type ResourceUseRecords } from "./workflows/resource-uses";
export { resourceTables, resourceUseValidator, type ResourceUse } from "./workflows/resources";
export {
  WORKER_ACCESS_DEFAULTS,
  allowsWorkflow,
  organizationAudience,
  workerOf,
  workerTables,
  workerFunctions,
  workerHttp,
  type FeedbackSettings,
  type Worker,
  type WorkerAccessInput,
  type WorkerHttpReferences,
  type WorkerPurpose,
  type WorkflowReferences,
} from "./worker-access/index";
export {
  computeDevice,
  newWorkerSigningKey,
  ORGANIZATION_WORKER_JWKS_PATH,
  organizationWorkerAudience,
  organizationWorkerJwks,
  signWorkerToken,
  WORKER_SIGNING_KEY_VARIABLE,
  workerJwksOf,
} from "./worker-access/organization-tokens";
export { repositoryAccountFunctions, repositoryAccountTables } from "./connectors/repository-accounts";
export { ORGANIZATION_REQUIRED_RESOURCES, type OrganizationRequiredResource } from "./required-resources";
export { proposalFunctions, proposalTables } from "./workflows/proposals";
export { workflowViewFunctions } from "./workflows/view";
export {
  commentedPublicKey,
  DEFAULT_KEYS_MODULE,
  keyFunctions,
  keyFunctionsWith,
  keyTables,
  publicPasskeyValidator,
  signOrganizationPasskey,
  signOrganizationSsh,
  SSH_KEY_COMMENT,
  sshPublicKeyValidator,
  type KeyFunctionsInput,
  type PublicPasskey,
  type WorkerPasskeyRpIds,
} from "./keys/index";
export {
  ADMIN_TEAM,
  DEFAULT_ADMIN_TEAM,
  DEFAULT_TEAMS_MODULE,
  ORG_CAPABILITIES,
  ORGANIZATION_DEFAULTS,
  RESOURCE_METADATA_DEFAULTS,
  TEAM_AUTH_DEFAULTS,
  TEAM_DEFAULTS,
  authorizePersonCapability,
  connector,
  createOrganization,
  createTeamPolicy,
  defineTeam,
  flattenResourceTarget,
  hasOrgCapability,
  hasPasskeyPermission,
  isMissingGrantRefusal,
  isOrgCapability,
  isOrganizationDefinition,
  lookupAccountTeams,
  orgPermissions,
  passkeyPermissionValidator,
  resolvePersonTeams,
  resourceGrantPermissionValidator,
  resourceGroup,
  resourceProvider,
  teamAuth,
  teamFunctions,
  teamHolder,
  teamHoldersForConnector,
  teamMembershipEntryValidator,
  teamSummaryValidator,
  teamTables,
  validateOrganizationDefinition,
  type AccountTeamsLookup,
  type BoundConnectorResources,
  type CreateOrganizationInput,
  type DefineTeamInput,
  type IdParserLike,
  type OrgCapability,
  type OrgCapabilityPermission,
  type OrganizationConnector,
  type OrganizationDefinition,
  type OrganizationResource,
  type OrganizationResourceGroup,
  type OrganizationResourceProvider,
  type PasskeyPermission,
  type PermissionEntry,
  type PermissionOf,
  type PersonIdentity,
  type ProviderLike,
  type ProviderPermissions,
  type ResourceGrantPermission,
  type ResourceMetadata,
  type ResourceTarget,
  type ResourceTypeNameOf,
  type TeamActionReader,
  type TeamAuthCtx,
  type TeamAuthSettings,
  type TeamDbReader,
  type TeamDefinition,
  type TeamFunctionsInput,
  type TeamModel,
  type TeamPermission,
  type TeamPolicy,
} from "./teams/index";
