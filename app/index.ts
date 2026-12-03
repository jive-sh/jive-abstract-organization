/**
 * What an organization's Convex app imports (`jive-abstract-organization/app/index.js`): installing its connectors and
 * workflows, the functions over them, resource binding, the CI gate and worker access. Kept apart from the package's
 * main entry, which holds the CLI's deploy code and `jive create`'s hook, neither of which Convex can bundle.
 */
export { organizationAuthConfig, JIVE_JWKS_URL } from "./auth-config"
export { callerOf, type Caller, type CallerAnswer } from "./callers"
export {
  GITHUB_ACTIONS_ISSUER, GITHUB_OWNER_ID_VARIABLE, GITHUB_OWNER_LOGIN_VARIABLE, JOB_TOKEN_MAX_AGE_MS, SHARED_PIPELINE_WORKFLOW_REF, jobHolder, pipelineJobOf,
  type GateAnswer, type PipelineJob,
} from "./ci-gate/claims"
export { CI_CALLER_PATH, organizationHttpBase } from "./ci-gate/http"
export { installCiHttp } from "./ci-gate/http"
export { computeFunctions } from "./compute/functions"
export { COMPUTE_PROVIDER, workerReportPath } from "./compute/worker-report"
export { dependencyFunctions, dependencyTables, DEPENDENCIES_HOLDER, SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE } from "./dependencies/index"
export { lockCallback } from "./dependencies/lock-callback"
export { PREPARATION_CALLBACK } from "./dependencies/lock-preparation"
export { connectorFunctions } from "./connectors/functions"
export { connectorGroupsValidator, signInResultValidator } from "./connectors/sign-in"
export { pipelineArchiveTables, PAGES_UPLOAD_PATH } from "./pipeline-sites/archives"
export { LARGEST_ARCHIVE_BYTES, pipelineSiteFunctions } from "./pipeline-sites/functions"
export { connectorAppEnv, installConnectors, type ConnectorMount } from "./connectors/install"
export { ConnectorInventory, connectionValidator, type Connection, type InstalledConnector } from "./connectors/inventory"
export { encodedTaskFields } from "./workflows/task-fields"
export { type InstalledWorkflow, workflowFunctions } from "./workflows/functions"
export { installWorkflows } from "./workflows/install"
export { resourceTables } from "./workflows/resources"
export {
  WORKER_ISSUER, organizationAccessAudience, organizationAudience, workerOf, workerTables, workerFunctions, workerHttp,
  type Worker, type WorkerAccessInput, type WorkerHttpReferences, type WorkerPurpose, type WorkflowReferences,
} from "./worker-access/index"
export { repositoryAccountFunctions, repositoryAccountTables } from "./connectors/repository-accounts"
