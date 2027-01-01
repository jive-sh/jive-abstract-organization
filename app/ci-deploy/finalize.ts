import type { OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { internalActionGeneric, makeFunctionReference, type ActionBuilder, type DefaultFunctionArgs, type GenericDataModel } from "convex/server";
import { Array, Option, Predicate, Record, Result, Schema } from "effect";
import { CONVEX_SELF_MOUNT, DEPLOYMENT_KEY_METHOD, safeConvexRefusal } from "../../src/shared/convex-self";
import {
  BindingImmutableIdsStructSchema,
  BoundResource,
  DeploySetupReportStructSchema,
  DeploySetupResource,
  WorkflowBindings,
  bindingsByWorkflow,
  pinToSetUpResources,
  type DeploySetupItemResult,
} from "../../src/shared/deploy-setup";
import { GITHUB_OWNER_LOGIN_VARIABLE, ORGANIZATION_DEPLOY_KEY_VARIABLE } from "../../src/shared/organization-ci";
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows";
import {
  ComputeLauncherReadbackReportSchema,
  ConnectorReadbackEntry,
  RegisteredWorkflowSummary,
  WorkflowBudgetEntry,
  verifyComputeLauncherReadbackReport,
  verifyConnectorReadbackReport,
  verifyWorkflowBudgetsReport,
  verifyWorkflowReadbackAnswer,
  type ExpectedComputeLauncher,
  type ExpectedConnector,
  type ExpectedWorkflow,
} from "../../src/shared/readback";
import { SIGNATURE_WARNINGS } from "../../src/shared/repository-signatures";
import { SESSION_SYNC_SECRET_VARIABLE } from "../../src/shared/session-sync";
import { SOURCE_REPOSITORY_VARIABLE } from "../../src/shared/source-repository";
import {
  CONNECTION_KEY_VARIABLE,
  CiDeployFinalizeArgsSchema,
  PROTECTED_DEPLOY_ENV_VARS,
  ciDeployFinalizeArgsFields,
  ciDeployFinalizeResultValidator,
  resolveLoopbackCloudOrigin,
  sanitizeDeployError,
} from "./protocol";

const internalAction: ActionBuilder<GenericDataModel, "internal"> = internalActionGeneric;

const REPOSITORY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

const decodeServerEnvironment = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ name: Schema.NonEmptyString, value: Schema.NonEmptyString })));
const decodeConnected = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }),
    Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  ]),
);
const decodePendingGitHostTarget = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("alreadyConnected") }),
    Schema.Struct({ status: Schema.Literal("noGitHostConnector") }),
    Schema.Struct({
      status: Schema.Literal("ready"),
      connectors: Schema.Array(Schema.Struct({ mount: Schema.NonEmptyString, system: Schema.NonEmptyString })),
    }),
  ]),
);
const decodeImportPendingHandoffResult = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("imported"), connectionId: Schema.NonEmptyString }),
    Schema.Struct({ status: Schema.Literal("alreadyConnected") }),
    Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  ]),
);
const decodeConvexSelfTarget = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("ready"), mount: Schema.Literal(CONVEX_SELF_MOUNT) }),
    Schema.Struct({ status: Schema.Literals(["notInstalled", "unsupported", "alreadyConnected"]) }),
  ]),
);
const decodeConvexSelfResult = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }),
    Schema.Struct({ status: Schema.Literal("alreadyConnected") }),
    Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
  ]),
);
const decodeDeploySetupReport = Schema.decodeUnknownOption(DeploySetupReportStructSchema);
const decodeSignatureReport = Schema.decodeUnknownOption(
  Schema.Struct({
    applied: Schema.Number,
    alreadyEnabled: Schema.Number,
    skipped: Schema.Number,
    warnings: Schema.Array(
      Schema.Struct({
        repository: Schema.String,
        reason: Schema.Literals(Object.values(SIGNATURE_WARNINGS)),
      }),
    ),
  }),
);
const decodeBindingImmutableIds = Schema.decodeUnknownOption(BindingImmutableIdsStructSchema);
const decodeConnectorReadback = Schema.decodeUnknownOption(Schema.Array(ConnectorReadbackEntry));
const decodeWorkflowReadback = Schema.decodeUnknownOption(Schema.OptionFromNullOr(RegisteredWorkflowSummary));
const decodeWorkflowBudgets = Schema.decodeUnknownOption(Schema.Array(WorkflowBudgetEntry));
const decodeComputeLauncherReadback = Schema.decodeUnknownOption(ComputeLauncherReadbackReportSchema);
const decodeFinalizeArgs = Schema.decodeUnknownOption(CiDeployFinalizeArgsSchema);
const decodePinnedPackage = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.NonEmptyString, version: Schema.NonEmptyString }));

const encodeExpiry = Schema.encodeSync(Schema.Struct({ expiresAt: Schema.OptionFromNullOr(Schema.Number) }));
const encodeDeploySetup = Schema.encodeSync(Schema.Struct({ resources: Schema.Array(DeploySetupResource) }));
const encodeWorkflowBindings = Schema.encodeSync(WorkflowBindings);
const encodeBindingsToPin = Schema.encodeSync(
  Schema.Struct({
    bindings: Schema.Array(
      Schema.Struct({
        workflow: Schema.String,
        resource: Schema.String,
        connection: Schema.String,
        instance: Schema.String,
        immutableId: Schema.OptionFromOptionalKey(Schema.String),
      }),
    ),
  }),
);

/** Extracts expected workflow readback entries (with pinned package name/version if declared) from installed workflows. */
export const expectedWorkflowsOf = (workflows: ReadonlyArray<Pick<OrganizationWorkflow, "name">>): ReadonlyArray<ExpectedWorkflow> =>
  workflows.map((workflow) => {
    const rawPackage = Predicate.hasProperty(workflow, "package") ? workflow.package : Option.none();
    const maybePackage = Option.isOption(rawPackage) ? Option.flatMap(rawPackage, (value) => decodePinnedPackage(value)) : decodePinnedPackage(rawPackage);
    return { name: workflow.name, maybePackage };
  });

/** One environment variable assignment sent to `/api/update_environment_variables`. */
export interface EnvironmentVariableChange {
  readonly name: string;
  readonly value: string;
}

export interface UpdateLoopbackEnvironmentVariablesInput {
  readonly cloudOrigin: string;
  readonly deployKey: string;
  readonly changes: ReadonlyArray<EnvironmentVariableChange>;
  readonly fetchFn: typeof fetch;
}

/**
 * Updates deployment environment variables through the loopback Convex Admin API, refusing any attempt to overwrite
 * protected trust-boundary variables (`ORGANIZATION_DEPLOY_KEY`, `ORGANIZATION_SOURCE_REPOSITORY_ID`,
 * `ORGANIZATION_GITHUB_OWNER_ID`) before making any network request.
 */
export const updateLoopbackEnvironmentVariables = async (input: UpdateLoopbackEnvironmentVariablesInput): Promise<ReadonlyArray<string>> => {
  const { cloudOrigin, deployKey, changes, fetchFn } = input;
  for (const change of changes) {
    if (PROTECTED_DEPLOY_ENV_VARS.has(change.name)) {
      throw new Error(`Refusing to modify protected deployment environment variable ${change.name}.`);
    }
  }
  if (changes.length === 0) return [];
  const maybeKey = Option.some(deployKey);
  const responseOutcome = await fetchFn(`${cloudOrigin}/api/update_environment_variables`, {
    method: "POST",
    headers: {
      "Authorization": `Convex ${deployKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ changes: changes.map(({ name, value }) => ({ name, value })) }),
    redirect: "error",
  }).then(
    (res) => Result.succeed(res),
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      return Result.fail(`Updating deployment environment variables failed: ${sanitizeDeployError(detail, maybeKey)}`);
    },
  );
  if (Result.isFailure(responseOutcome)) {
    throw new Error(responseOutcome.failure);
  }
  const response = responseOutcome.success;
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    const suffix = bodyText.trim().length > 0 ? `: ${bodyText.trim().slice(0, 1024)}` : "";
    throw new Error(sanitizeDeployError(`Updating deployment environment variables failed with HTTP ${response.status}${suffix}`, maybeKey));
  }
  return changes.map(({ name }) => name);
};

const generateConnectionKeyV8 = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `1:${btoa(String.fromCharCode(...bytes))}`;
};

const readEnvString = (name: string): Option.Option<string> => Option.fromUndefinedOr(process.env[name]);
const readNonEmptyEnv = (name: string): Option.Option<string> => Option.filter(readEnvString(name), (value) => value.trim().length > 0);

export interface CiDeployFunctionsInput {
  readonly organization: string;
  readonly connectors: ReadonlyArray<ExpectedConnector>;
  readonly workflows: ReadonlyArray<ExpectedWorkflow>;
  readonly hasKeys: boolean;
  readonly hasTeams: boolean;
  readonly hasWorkflows: boolean;
  readonly hasObservability?: boolean;
  readonly maybeComputeLauncher: Option.Option<ExpectedComputeLauncher>;
}

export interface CiDeployFunctionsOptions {
  readonly fetchFn: typeof fetch;
}

export const CI_DEPLOY_FUNCTIONS_DEFAULTS: CiDeployFunctionsOptions = {
  fetchFn: fetch,
};

/**
 * V8 internal action factory for server-side post-push deploy finalization (`ciDeploy:finalize`):
 * - Phase A updates non-protected environment variables (`connectors:serverEnvironment`, write-once `CONNECTION_KEY`,
 *   write-once `JIVE_SESSION_SYNC_SECRET`, and OIDC-derived owner login/repository).
 * - Phase B runs connector sign-ins, keys, passkey signers, pending git-host handoff, server-side Convex self-connection,
 *   creator admin bootstrap, deploy resource setup, signature reconciliation, immutable-id pinning, compute launcher
 *   hold/activate around `bindResources` + `register`, and post-deploy readback.
 */
export const ciDeployFunctions = (input: CiDeployFunctionsInput, options: CiDeployFunctionsOptions = CI_DEPLOY_FUNCTIONS_DEFAULTS) => {
  const { organization, connectors, workflows, hasKeys, hasTeams, hasWorkflows, maybeComputeLauncher } = input;
  const { fetchFn } = options;

  const serverEnvironmentRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:serverEnvironment");
  const connectFromVariableRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:connectFromVariable");
  const keysInitializeRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("keys:initialize");
  const configurePasskeySignersRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:configurePasskeySigners");
  const pendingGitHostTargetRef = makeFunctionReference<"query", DefaultFunctionArgs, unknown>("connectors:pendingGitHostHandoffTarget");
  const importPendingHandoffRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:importPendingHandoff");
  const pendingConvexSelfTargetRef = makeFunctionReference<"query", DefaultFunctionArgs, unknown>("connectors:pendingConvexSelfConnectionTarget");
  const connectConvexSelfRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:connectConvexSelf");
  const bootstrapAdminRef = makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>("teams:bootstrapAdmin");
  const runDeploySetupRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:runDeploySetup");
  const reconcileDeclaredResourcesRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:reconcileDeclaredResources");
  const bindingImmutableIdsRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>(`${WORKFLOW_FUNCTIONS_MODULE}:bindingImmutableIds`);
  const bindResourcesRef = makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>(`${WORKFLOW_FUNCTIONS_MODULE}:bindResources`);
  const registerWorkflowsRef = makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>(`${WORKFLOW_FUNCTIONS_MODULE}:register`);
  const connectorsReadbackRef = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:readback");
  const workflowQueryRef = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`${WORKFLOW_FUNCTIONS_MODULE}:workflow`);
  const workflowBudgetsRef = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(`${WORKFLOW_FUNCTIONS_MODULE}:budgets`);

  return {
    finalize: internalAction({
      args: ciDeployFinalizeArgsFields,
      returns: ciDeployFinalizeResultValidator,
      handler: async (ctx, rawArgs) => {
        const maybeDeployKey = Option.map(readNonEmptyEnv(ORGANIZATION_DEPLOY_KEY_VARIABLE), (value) => value.trim());
        if (Option.isNone(maybeDeployKey)) {
          throw new Error(`${ORGANIZATION_DEPLOY_KEY_VARIABLE} is not configured on this server.`);
        }
        const deployKey = maybeDeployKey.value;
        const runFinalize = async () => {
          const cloudOriginResult = resolveLoopbackCloudOrigin(process.env);
          if (Result.isFailure(cloudOriginResult)) {
            throw new Error(cloudOriginResult.failure);
          }
          const cloudOrigin = cloudOriginResult.success;

          const maybeDecodedArgs = decodeFinalizeArgs(rawArgs);
          if (Option.isNone(maybeDecodedArgs)) {
            throw new Error("Invalid finalize arguments.");
          }
          const args = maybeDecodedArgs.value;
          if (!REPOSITORY_PATTERN.test(args.verifiedRepository)) {
            throw new Error("verifiedRepository must be a valid owner/name repository.");
          }

          // Phase A: environment updates before subsequent connector/key/workflow actions.
          const rawServerEnv = await ctx.runAction(serverEnvironmentRef, {});
          const maybeServerEnv = decodeServerEnvironment(rawServerEnv);
          if (Option.isNone(maybeServerEnv)) {
            throw new Error("connectors:serverEnvironment returned an unreadable response.");
          }
          const envChanges: Array<EnvironmentVariableChange> = maybeServerEnv.value.map(({ name, value }) => ({ name, value }));

          if (Option.isNone(readNonEmptyEnv(CONNECTION_KEY_VARIABLE))) {
            envChanges.push({ name: CONNECTION_KEY_VARIABLE, value: generateConnectionKeyV8() });
          }

          if (Option.isSome(args.sessionSyncSecret) && Option.isNone(readNonEmptyEnv(SESSION_SYNC_SECRET_VARIABLE))) {
            envChanges.push({ name: SESSION_SYNC_SECRET_VARIABLE, value: args.sessionSyncSecret.value });
          }

          const separator = args.verifiedRepository.indexOf("/");
          const ownerLogin = args.verifiedRepository.slice(0, separator);
          const normalizedRepo = args.verifiedRepository.toLowerCase();
          if (!Option.contains(readEnvString(GITHUB_OWNER_LOGIN_VARIABLE), ownerLogin)) {
            envChanges.push({ name: GITHUB_OWNER_LOGIN_VARIABLE, value: ownerLogin });
          }
          if (!Option.contains(readEnvString(SOURCE_REPOSITORY_VARIABLE), normalizedRepo)) {
            envChanges.push({ name: SOURCE_REPOSITORY_VARIABLE, value: normalizedRepo });
          }

          if (envChanges.length > 0) {
            await updateLoopbackEnvironmentVariables({ cloudOrigin, deployKey, changes: envChanges, fetchFn });
          }

          // Phase B: post-push setup on updated environment.
          const warnings: Array<string> = [];

          const connectEntries = Option.getOrElse(args.connect, () => []);
          for (const entry of connectEntries) {
            let answer: unknown;
            try {
              answer = await ctx.runAction(connectFromVariableRef, {
                mount: entry.mount,
                reach: [...entry.reach],
                value: entry.value,
              });
            } catch {
              throw new Error(`connecting ${entry.mount} failed`);
            }
            const maybeConnected = decodeConnected(answer);
            if (Option.isNone(maybeConnected)) {
              throw new Error(`connecting ${entry.mount} gave an answer this deploy can't read`);
            }
            if (maybeConnected.value.status !== "connected") {
              throw new Error(`${entry.mount} refused the sign-in`);
            }
          }

          if (hasKeys) {
            await ctx.runAction(keysInitializeRef, {});
          }

          await ctx.runAction(configurePasskeySignersRef, {});

          if (Option.isSome(args.pendingGitHostHandoff)) {
            const claimed = args.pendingGitHostHandoff.value;
            try {
              const rawTarget = await ctx.runQuery(pendingGitHostTargetRef, {});
              const maybeTarget = decodePendingGitHostTarget(rawTarget);
              if (Option.isSome(maybeTarget) && maybeTarget.value.status === "ready" && maybeTarget.value.connectors.length > 0) {
                const targetConnectors = maybeTarget.value.connectors;
                const maybeMatch = Option.orElse(
                  Option.flatMap(claimed.mount, (wantedMount) =>
                    Array.findFirst(targetConnectors, ({ mount, system }) => mount === wantedMount && system === claimed.system),
                  ),
                  () => Array.findFirst(targetConnectors, ({ system }) => system === claimed.system),
                );
                if (Option.isNone(maybeMatch)) {
                  warnings.push(`Skipped pending git-host handoff for system "${claimed.system}": no unconnected installed connector matches that system.`);
                } else {
                  const { mount } = maybeMatch.value;
                  const importArgs = {
                    mount,
                    system: claimed.system,
                    account: claimed.account,
                    ...Record.getSomes({
                      blob: claimed.blob,
                      sealed: claimed.sealed,
                      fromSystem: claimed.fromSystem,
                      owner: claimed.owner,
                    }),
                    ...Record.getSomes({ keyVersion: claimed.keyVersion }),
                    ...encodeExpiry({ expiresAt: claimed.expiresAt }),
                    refreshable: claimed.refreshable,
                    ...Record.getSomes({ reach: Option.filter(claimed.reach, (items) => items.length > 0) }),
                    ...Record.getSomes({ resources: Option.filter(claimed.resources, (items) => items.length > 0) }),
                  };
                  const rawImported = await ctx.runAction(importPendingHandoffRef, importArgs);
                  const maybeImported = decodeImportPendingHandoffResult(rawImported);
                  if (Option.isNone(maybeImported)) {
                    warnings.push(`Pending git-host handoff import into ${mount} did not complete; continuing deploy.`);
                  } else if (maybeImported.value.status === "refused") {
                    warnings.push(`Pending git-host handoff import into ${mount} was refused; continuing deploy.`);
                  }
                }
              }
            } catch {
              warnings.push("Pending git-host handoff import did not complete; continuing deploy.");
            }
          }

          // Server-side Convex self-connection: deploy key stays strictly inside this server.
          try {
            const rawSelfTarget = await ctx.runQuery(pendingConvexSelfTargetRef, {});
            const maybeSelfTarget = decodeConvexSelfTarget(rawSelfTarget);
            if (Option.isSome(maybeSelfTarget) && maybeSelfTarget.value.status === "ready") {
              const blob = JSON.stringify({ "server-url": cloudOrigin, "deploy-key": deployKey });
              const rawSelfResult = await ctx.runAction(connectConvexSelfRef, {
                method: DEPLOYMENT_KEY_METHOD,
                reach: [organization],
                requested: [{ provider: "backend-host", resourceType: "server" }],
                blob,
              });
              const maybeSelfResult = decodeConvexSelfResult(rawSelfResult);
              if (Option.isNone(maybeSelfResult)) {
                warnings.push("Could not connect the organization to its own Convex deployment (unexpected response shape). Continuing deploy.");
              } else if (maybeSelfResult.value.status === "refused") {
                const reason = sanitizeDeployError(safeConvexRefusal({ reason: maybeSelfResult.value.reason, blob }), Option.some(deployKey));
                warnings.push(`Could not connect the organization to its own Convex deployment (refused: ${reason}). Continuing deploy.`);
              }
            }
          } catch (error) {
            const detail = sanitizeDeployError(error instanceof Error ? error.message : String(error), Option.some(deployKey));
            warnings.push(`Could not connect the organization to its own Convex deployment (${detail}). Continuing deploy.`);
          }

          if (hasTeams && Option.isSome(args.creatorAccountId)) {
            const trimmedAccount = args.creatorAccountId.value.trim();
            if (trimmedAccount.length > 0) {
              await ctx.runMutation(bootstrapAdminRef, { account: trimmedAccount });
            }
          }

          const setupResources = Option.getOrElse(args.setupResources, () => []);
          let setUpResults: ReadonlyArray<DeploySetupItemResult> = [];
          if (setupResources.length > 0) {
            const encodedSetup = encodeDeploySetup({ resources: setupResources });
            const rawReport = await ctx.runAction(runDeploySetupRef, encodedSetup);
            const maybeReport = decodeDeploySetupReport(rawReport);
            if (Option.isNone(maybeReport)) {
              throw new Error("connectors:runDeploySetup returned an unreadable deploy setup report.");
            }
            const report = maybeReport.value;
            for (const item of report.results) {
              if (item.status === "inProgress") {
                warnings.push(
                  `Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") is in progress; retry after ${item.retryAfterSeconds}s.`,
                );
              } else if (item.status === "personNeeded") {
                warnings.push(
                  `Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") requires person action: ${item.reason} (${item.url})`,
                );
              } else if (item.status === "passkeyApproval") {
                warnings.push(
                  `Deploy setup for ${item.name} (${item.provider}.${item.resourceType} "${item.id}") requires passkey approval on ${item.rpId}: ${item.reason} (${item.url})`,
                );
              }
            }
            if (report.status === "refused") {
              const refusedDetails = report.results
                .filter((item) => item.status === "refused")
                .map((item) => `${item.name} (${item.provider}.${item.resourceType} "${item.id}"): ${item.reason}`)
                .join("; ");
              throw new Error(`Deploy resource setup refused: ${refusedDetails}`);
            }
            setUpResults = report.results;
          }

          const rawBindings = Option.getOrElse(args.bindings, () => []);
          const rawSetupBindings = Option.getOrElse(args.setupBindings, () => []);
          const pinnedFromSetup = pinToSetUpResources({
            bindings: rawBindings,
            setupBindings: rawSetupBindings,
            results: setUpResults,
          });
          if (Result.isFailure(pinnedFromSetup)) {
            throw new Error(pinnedFromSetup.failure);
          }

          try {
            const rawReconcile = await ctx.runAction(reconcileDeclaredResourcesRef, {});
            const maybeSignatureReport = decodeSignatureReport(rawReconcile);
            if (Option.isNone(maybeSignatureReport)) {
              warnings.push("Could not confirm signed commit requirements. Check the organization deployment and redeploy.");
            } else {
              for (const warning of maybeSignatureReport.value.warnings) {
                warnings.push(`${warning.repository}: ${warning.reason}`);
              }
            }
          } catch {
            warnings.push("Could not confirm signed commit requirements. Check the organization deployment and redeploy.");
          }

          if (input.hasObservability === true) {
            const reconcile = makeFunctionReference<"action", DefaultFunctionArgs, unknown>("connectors:reconcileObservability");
            if ((await ctx.runAction(reconcile, {})) !== true) throw new Error("The organization did not confirm observability reconciliation.");
          }

          let finalBindings: ReadonlyArray<BoundResource> = pinnedFromSetup.success;
          if (hasWorkflows && finalBindings.length > 0) {
            const encodedToPin = encodeBindingsToPin({
              bindings: finalBindings.map(({ workflow, resource, connection, instance, immutableId }) => ({
                workflow,
                resource,
                connection,
                instance,
                immutableId,
              })),
            });
            const rawImmutableIds = await ctx.runAction(bindingImmutableIdsRef, encodedToPin);
            const maybeAnswers = decodeBindingImmutableIds(rawImmutableIds);
            if (
              Option.isNone(maybeAnswers) ||
              maybeAnswers.value.length !== finalBindings.length ||
              !Array.zip(finalBindings, maybeAnswers.value).every(
                ([binding, answer]) => binding.workflow === answer.workflow && binding.resource === answer.resource,
              )
            ) {
              throw new Error(`${WORKFLOW_FUNCTIONS_MODULE}:bindingImmutableIds returned an answer this deploy can't read.`);
            }
            const paired = Array.zip(finalBindings, maybeAnswers.value);
            const refusals = paired.flatMap(([, answer]) => (answer.status === "refused" ? [`${answer.workflow}.${answer.resource}: ${answer.reason}`] : []));
            if (refusals.length > 0) {
              throw new Error(
                `The deploy binds and registers nothing, since it can't read the immutable id each of these bindings is pinned to: ${refusals.join("; ")}`,
              );
            }
            finalBindings = paired.map(([binding, answer]) =>
              answer.status === "read" ? { ...binding, immutableId: Option.some(answer.immutableId) } : binding,
            );
          }

          const runHeldSteps = async (): Promise<boolean> => {
            if (hasWorkflows) {
              for (const ofWorkflow of bindingsByWorkflow(finalBindings)) {
                await ctx.runMutation(bindResourcesRef, encodeWorkflowBindings(ofWorkflow));
              }
              await ctx.runMutation(registerWorkflowsRef, {});
            }
            return true;
          };

          if (Option.isSome(maybeComputeLauncher)) {
            const prepareRef = makeFunctionReference<"mutation", DefaultFunctionArgs, unknown>(`${maybeComputeLauncher.value.module}:prepare`);
            await ctx.runMutation(prepareRef, { organization });
            try {
              await runHeldSteps();
            } catch (error) {
              try {
                await ctx.runMutation(prepareRef, { organization, activate: true });
              } catch {
                // Best-effort re-activation; rethrow the original deploy failure.
              }
              throw error;
            }
            await ctx.runMutation(prepareRef, { organization, activate: true });
          } else {
            await runHeldSteps();
          }

          // Post-deploy readback.
          const problems: Array<string> = [];
          let verifiedConnectors = 0;
          let verifiedWorkflows = 0;
          let verifiedComputeLauncher = false;

          try {
            const rawReadback = await ctx.runAction(connectorsReadbackRef, {});
            const maybeEntries = decodeConnectorReadback(rawReadback);
            if (Option.isNone(maybeEntries)) {
              problems.push("connectors:readback returned an unreadable report");
            } else {
              problems.push(...verifyConnectorReadbackReport(maybeEntries.value, connectors));
              verifiedConnectors = Math.max(maybeEntries.value.length, connectors.length);
            }
          } catch {
            problems.push("connectors:readback did not answer");
          }

          if (workflows.length > 0) {
            for (const expectedWorkflow of workflows) {
              try {
                const rawWorkflow = await ctx.runQuery(workflowQueryRef, { workflow: expectedWorkflow.name });
                const maybeRegistered = decodeWorkflowReadback(rawWorkflow);
                if (Option.isNone(maybeRegistered)) {
                  problems.push(`workflow ${expectedWorkflow.name}: returned an unreadable registration`);
                  continue;
                }
                const maybeProblem = verifyWorkflowReadbackAnswer(expectedWorkflow, maybeRegistered.value);
                if (Option.isSome(maybeProblem)) {
                  problems.push(maybeProblem.value);
                  continue;
                }
                verifiedWorkflows += 1;
              } catch {
                problems.push(`workflow ${expectedWorkflow.name}: did not answer`);
              }
            }
          } else if (hasWorkflows) {
            try {
              const rawBudgets = await ctx.runQuery(workflowBudgetsRef, {});
              const maybeBudgets = decodeWorkflowBudgets(rawBudgets);
              if (Option.isNone(maybeBudgets)) {
                problems.push(`${WORKFLOW_FUNCTIONS_MODULE}:budgets returned an unreadable report`);
              } else {
                problems.push(...verifyWorkflowBudgetsReport(maybeBudgets.value));
                verifiedWorkflows = maybeBudgets.value.length;
              }
            } catch {
              problems.push(`${WORKFLOW_FUNCTIONS_MODULE}:budgets did not answer`);
            }
          }

          if (Option.isSome(maybeComputeLauncher)) {
            const expectedLauncher = maybeComputeLauncher.value;
            const queryName = `${expectedLauncher.module}:readback`;
            const launcherReadbackRef = makeFunctionReference<"query", DefaultFunctionArgs, unknown>(queryName);
            try {
              const rawLauncher = await ctx.runQuery(launcherReadbackRef, {});
              const maybeLauncherReport = decodeComputeLauncherReadback(rawLauncher);
              if (Option.isNone(maybeLauncherReport)) {
                problems.push(`${queryName} returned an unreadable report`);
              } else {
                const computeProblems = verifyComputeLauncherReadbackReport(maybeLauncherReport.value, expectedLauncher);
                problems.push(...computeProblems);
                if (computeProblems.length === 0) verifiedComputeLauncher = true;
              }
            } catch {
              problems.push(`${queryName} did not answer`);
            }
          }

          if (problems.length > 0) {
            throw new Error(`Post-deploy readback failed: ${problems.join("; ")}`);
          }

          return {
            status: "finalized" as const,
            warnings,
            readback: {
              connectors: verifiedConnectors,
              workflows: verifiedWorkflows,
              computeLauncher: verifiedComputeLauncher,
            },
          };
        };
        const outcome = await runFinalize().then(
          (res) => Result.succeed(res),
          (error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            return Result.fail(sanitizeDeployError(message, Option.some(deployKey)));
          },
        );
        if (Result.isFailure(outcome)) {
          throw new Error(outcome.failure);
        }
        return outcome.success;
      },
    }),
  };
};
