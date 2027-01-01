/**
 * V8-safe exports for keyless organization-server deploy endpoints (`/ci/deploy/upload-url`, `/ci/deploy/push`,
 * `/ci/deploy/finalize`) and server-side finalization.
 *
 * IMPORTANT: `./node` uses `node:zlib` (`"use node"`) and MUST NEVER be imported or re-exported from here or from
 * `app/index.ts`. Only generated `convex/ciDeployNode.ts` imports `jive-abstract-organization/app/ci-deploy/node.js`.
 */
export {
  CI_DEPLOY_FINALIZE_PATH,
  CI_DEPLOY_KEY_NOT_CONFIGURED_REASON,
  CI_DEPLOY_PUSH_PATH,
  CI_DEPLOY_UPLOAD_URL_PATH,
  CONNECTION_KEY_VARIABLE,
  CiDeployConnectEntrySchema,
  CiDeployFinalizeArgsSchema,
  CiDeployFinalizeHttpArgsSchema,
  CiDeployFinalizeResultSchema,
  CiDeployKeyNotConfiguredRefusalSchema,
  CiDeployPendingGitHostHandoffSchema,
  CiDeployPushArgsSchema,
  CiDeployPushResultSchema,
  CiDeployPushSuccessSchema,
  FinishPushDiffSchema,
  ORGANIZATION_DEPLOY_KEY_VARIABLE,
  PROTECTED_DEPLOY_ENV_VARS,
  WaitForSchemaStatusSchema,
  ciDeployFinalizeArgsFields,
  ciDeployFinalizeResultValidator,
  ciDeployPushResultValidator,
  hasConfiguredOrganizationDeployKey,
  resolveLoopbackCloudOrigin,
  sanitizeDeployError,
  type CiDeployConnectEntry,
  type CiDeployFinalizeArgs,
  type CiDeployFinalizeHttpArgs,
  type CiDeployFinalizeResult,
  type CiDeployKeyNotConfiguredRefusal,
  type CiDeployPendingGitHostHandoff,
  type CiDeployPushArgs,
  type CiDeployPushResult,
  type CiDeployPushSuccess,
  type FinishPushDiff,
  type WaitForSchemaStatus,
} from "./protocol";
export {
  CI_DEPLOY_FUNCTIONS_DEFAULTS,
  ciDeployFunctions,
  expectedWorkflowsOf,
  updateLoopbackEnvironmentVariables,
  type CiDeployFunctionsInput,
  type CiDeployFunctionsOptions,
  type EnvironmentVariableChange,
  type UpdateLoopbackEnvironmentVariablesInput,
} from "./finalize";
export { CI_DEPLOY_HTTP_DEFAULTS, ciDeployHttpOperations, type CiDeployHttpOptions } from "./http";
