/**
 * What an organization's Convex app imports (`jive-abstract-organization/app/index.js`): installing its connectors and
 * workflows, the functions over them, resource binding, the CI gate and worker access. Kept apart from the package's
 * main entry, which holds the CLI's deploy code and `jive create`'s hook, neither of which Convex can bundle.
 */
export { organizationAuthConfig, JIVE_JWKS_URL } from "./auth-config"
export { callerOf, type Caller, type CallerAnswer } from "./callers"
export {
  commentTables, workflowCommentFunctions, WORKFLOW_COMMENTS_SERVICE,
  type CommentAuthor, type CommentTaskFields, type Reactor, type WorkflowCommentsInput, type WorkflowVersion,
} from "./comments/index"
export {
  GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, JOB_TOKEN_MAX_AGE_MS, SHARED_PIPELINE_WORKFLOW_REF, jobHolder, pipelineIdentitiesOf, pipelineJobOf,
  type GateAnswer, type PipelineIdentity, type PipelineJob,
} from "./ci-gate/claims"
export { CI_CALLER_PATH, organizationHttpBase } from "./ci-gate/http"
export { installCiHttp } from "./ci-gate/http"
export { computeFunctions } from "./compute/functions"
export { CHECK_HOLDER, type ComputeMachines, computeLauncherFunctions, DEFAULT_MACHINE_IMAGE, type MachineNetwork } from "./compute/launcher"
export { COMPUTE_WORKER_ENTRY, machineCommand, planResource, workerNameOf } from "./compute/launcher-plan"
export { computeLauncherTables, machineLaunchUses, workflowHolder } from "./compute/launcher-tables"
export { COMPUTE_PROVIDER, workerReportPath } from "./compute/worker-report"
export { gitSetupFunctions, type GitSetupInput } from "./git-setup/functions"
export { declaredRepositories, type DeclaredRepository } from "./git-setup/declarations"
export { dependencyFunctions, dependencyTables, DEPENDENCIES_HOLDER, SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "./dependencies/index"
export { lockCallback } from "./dependencies/lock-callback"
export { PREPARATION_CALLBACK } from "./dependencies/lock-preparation"
export { connectorFunctions } from "./connectors/functions"
export { namedResourceFunctions, type NamedResourceAuthority } from "./named-resources/functions"
export { resourceOperatorFunctions } from "./named-resources/operator"
export type { NamedResourceRegistration } from "./named-resources/directory"
export type { IdempotentProvision } from "./named-resources/operation"
export { connectionMoveTables } from "./connectors/connection-moves"
export { connectorGroupsValidator, signInResultValidator } from "./connectors/sign-in"
export { pipelineArchiveTables, PAGES_UPLOAD_PATH } from "./pipeline-sites/archives"
export { pipelinePublicationTables } from "./pipeline-sites/publications"
export { LARGEST_ARCHIVE_BYTES, pipelineSiteFunctions } from "./pipeline-sites/functions"
export { connectorAppEnv, installConnectors, type ConnectorMount } from "./connectors/install"
export { ConnectorInventory, connectionValidator, type Connection, type InstalledConnector } from "./connectors/inventory"
export { encodedTaskFields } from "./workflows/task-fields"
export { type InstalledWorkflow, workflowFunctions } from "./workflows/functions"
export { taskOperatorFunctions, taskOperatorTables, type TaskWritePolicy } from "./workflows/task-operator"
export { installWorkflows } from "./workflows/install"
export { readSpendingLimit, recordSpendingReading, spendingLimitTables } from "./workflows/spending-limit"
export { workflowAdmissionTables } from "./workflows/admission"
export { resourceTables, resourceUseValidator, type ResourceUse, type ResourceUseRecords } from "./workflows/resources"
export {
  WORKER_ISSUER, organizationAccessAudience, organizationAudience, workerOf, workerTables, workerFunctions, workerHttp,
  type Worker, type WorkerAccessInput, type WorkerHttpReferences, type WorkerPurpose, type WorkflowReferences,
} from "./worker-access/index"
export {
  computeDevice, newWorkerSigningKey, ORGANIZATION_WORKER_JWKS_PATH, organizationWorkerAudience, organizationWorkerJwks, signWorkerToken, WORKER_SIGNING_KEY_VARIABLE, workerJwksOf,
} from "./worker-access/organization-tokens"
export { managedWorkerIssuer, type ManagedWorkerAuthority, type ManagedWorkerAuthorization } from "./worker-access/managed-issuer"
export { managedWorkerTokenHttp } from "./worker-access/device-authority"
export { repositoryAccountFunctions, repositoryAccountTables } from "./connectors/repository-accounts"
export { ORGANIZATION_REQUIRED_RESOURCES, type OrganizationRequiredResource } from "./required-resources"
export { proposalFunctions, proposalTables } from "./workflows/proposals"
export { workflowViewFunctions } from "./workflows/view"
export { organizationSshFunctions, organizationSshTables } from "./ssh/functions"
export type { OrganizationSshAuthority, SignRequest as OrganizationSshSignRequest } from "./ssh/authority"
export { issuerMembership } from "./ssh/membership"
