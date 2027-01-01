import { BunServices } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Option, pipe } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildOrganization } from "../src/build/build-organization";
import { generateConvexApp, type BuildOrganizationSpec } from "../src/build/generate-convex";
import { organizationWorkflowsProblems } from "../src/build/organization-workflows";
import {
  ORGANIZATION_COMPUTE_DEFAULTS,
  ORGANIZATION_DEPENDENCIES_DEFAULTS,
  ORGANIZATION_EXTENSIONS_DEFAULTS,
  ORGANIZATION_FEEDBACK_DEFAULTS,
  ORGANIZATION_WORKERS_DEFAULTS,
} from "../src/shared/organization-declaration";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "org-codegen-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const baseSpec = (): BuildOrganizationSpec => ({
  name: "acme",
  connectors: [
    {
      mount: "backendHostConvex",
      packageName: "jive-connector-convex",
      maybeIdentityExport: Option.some("convexIdentity"),
      identityJson: "{}",
      requestedResources: true,
      modelGroups: false,
      movesFromJson: "[]",
      componentEnv: {},
    },
    {
      mount: "github",
      packageName: "jive-connector-github",
      maybeIdentityExport: Option.some("githubIdentity"),
      identityJson: "{}",
      requestedResources: true,
      modelGroups: false,
      movesFromJson: "[]",
      componentEnv: { REQUIRE_ACCOUNT_ACTIVATION: "true" },
    },
  ],
  workflowNames: [],
  workflowPackages: [],
  workflowReviews: {},
  maybeWorkflowsModule: Option.none(),
  snapshot: {
    name: "acme",
    workflowNames: [],
    resources: [
      {
        provider: "git-host",
        resourceType: "organization",
        module: "organizations",
        connectorMount: "github",
        id: "acme",
        immutableId: "12345",
        hasImmutableId: true,
        name: "acmeOrg",
        hasName: true,
        availablePermissions: ["read", "administer"],
      },
    ],
    teams: [
      {
        name: "admin",
        description: "Full administrative access to the organization.",
        hasDescription: true,
        capabilities: ["*"],
        passkeys: [],
        resourceGrants: [],
      },
    ],
    repositoryGrants: [],
    workflowGrants: [],
    twoFactorRules: [],
  },
  maybeWorkers: Option.none(),
  maybeCompute: Option.none(),
  maybeRepositoryAccounts: Option.none(),
  maybeDependencies: Option.none(),
  maybeComments: Option.none(),
  proposals: false,
  maybeExtensions: Option.none(),
});

const fileMap = (spec: BuildOrganizationSpec): ReadonlyMap<string, string> => new Map(generateConvexApp(spec).map((file) => [file.path, file.contents]));
const contentOf = (files: ReadonlyMap<string, string>, filePath: string): string => Option.getOrThrow(Option.fromUndefinedOr(files.get(filePath)));

describe("generateConvexApp", () => {
  test("emits convex.json and all core platform modules from a minimal Alchemy-style spec", () => {
    const files = fileMap(baseSpec());
    expect(contentOf(files, "convex.json")).toBe('{\n  "functions": "convex"\n}\n');
    expect(contentOf(files, "convex/auth.config.ts")).toContain("export default { providers: [] };");
    expect(contentOf(files, "convex/organization.ts")).toContain('export const organization: string = "acme";');
    expect(contentOf(files, "convex/convex.config.ts")).toContain('import backendHostConvex from "jive-connector-convex/convex.config.js";');
    expect(contentOf(files, "convex/convex.config.ts")).toContain(
      "backendHostConvex: { component: backendHostConvex, manifest: backendHostConvexManifest, env: {} },",
    );
    expect(contentOf(files, "convex/convex.config.ts")).toContain(
      'github: { component: github, manifest: githubManifest, env: {"REQUIRE_ACCOUNT_ACTIVATION":"true"} },',
    );
    expect(contentOf(files, "convex/connectors.ts")).toContain("pendingGitHostHandoffTarget");
    expect(contentOf(files, "convex/connectors.ts")).toContain("importPendingHandoff");
    expect(contentOf(files, "convex/connectors.ts")).toContain("pendingConvexSelfConnectionTarget");
    expect(contentOf(files, "convex/connectors.ts")).toContain("connectConvexSelf");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  readback,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  reconcileDeclaredResources,");
    expect(contentOf(files, "convex/connectors.ts")).not.toContain("reconcileObservability");
    expect(contentOf(files, "convex/ciDeploy.ts")).toContain("hasObservability: false");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  startSetupStep,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  pollSetupStep,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  previewDisconnect,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  executeDisconnect,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  resolveGitAuthor,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  configureOAuthClient,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  oauthClientStatus,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  removeOAuthClient,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  _disconnectState,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  resolveRepositoryReadConnection,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  readRepositorySubmodules,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("  _repositoryReadState,");
    expect(contentOf(files, "convex/connectors.ts")).toContain("declaredResources: organizationDefinition.resources");
    expect(contentOf(files, "convex/connectors.ts")).toContain("...organizationAuthz(organizationDefinition.authzPolicy)");
    expect(contentOf(files, "convex/connectors.ts")).toContain("...twoFactorAuth(organizationDefinition.twoFactorPolicy)");
    expect(contentOf(files, "convex/teams.ts")).toContain("bootstrapAdmin");
    expect(contentOf(files, "convex/teams.ts")).not.toContain("syncResourceGrants");
    expect(contentOf(files, "convex/twoFactor.ts")).toContain("twoFactorFunctions({");
    expect(contentOf(files, "convex/twoFactor.ts")).toContain("listPending");
    expect(contentOf(files, "convex/twoFactor.ts")).toContain("_prepareApprove");
    expect(contentOf(files, "convex/twoFactor.ts")).toContain("_expireChallenge");
    expect(contentOf(files, "convex/twoFactor.ts")).toContain("_commitApprove");
    expect(contentOf(files, "convex/schema.ts")).toContain("...twoFactorTables,");
    expect(contentOf(files, "convex/sessionSync.ts")).toContain("sessionSyncFunctions({ organization })");
    expect(contentOf(files, "convex/ciDeployNode.ts")).toContain('"use node";');
    expect(contentOf(files, "convex/ciDeployNode.ts")).toContain('import { ciDeployPushFunctions } from "jive-abstract-organization/app/ci-deploy/node.js";');
    expect(contentOf(files, "convex/ciDeployNode.ts")).toContain("export const { push } = ciDeployPushFunctions();");
    expect(contentOf(files, "convex/ciDeploy.ts")).toContain(
      'import { ciDeployFunctions, expectedWorkflowsOf } from "jive-abstract-organization/app/index.js";',
    );
    expect(contentOf(files, "convex/ciDeploy.ts")).toContain("export const { finalize } = ciDeployFunctions({");
    expect(contentOf(files, "convex/ciDeploy.ts")).toContain("maybeComputeLauncher: Option.none(),");
    expect(contentOf(files, "convex/workflows.ts")).toContain("deliverResourceEvent,");
    expect(contentOf(files, "convex/workflows.ts")).toContain("  taskStatus,\n");
    expect(contentOf(files, "convex/workflows.ts")).not.toContain("_platformCallResource");
    expect(contentOf(files, "convex/workflows.ts")).not.toContain("provisionResource");
    expect(contentOf(files, "convex/workflows.ts")).toContain("organizationAuthz(organizationDefinition.authzPolicy)");
    expect(contentOf(files, "convex/workflows.ts")).toContain("twoFactorAuth(organizationDefinition.twoFactorPolicy)");
    expect(contentOf(files, "convex/workflowView.ts")).toContain("  counts,\n");
    expect(contentOf(files, "convex/workflowView.ts")).toContain("  task,\n");
    expect(contentOf(files, "convex/workflowView.ts")).toContain("  tasks,\n");
    expect(contentOf(files, "convex/workflowView.ts")).toContain("  taskNotes,\n");
    expect(contentOf(files, "convex/workflowView.ts")).toContain("  createTask,\n");
    expect(contentOf(files, "convex/workflowView.ts")).toContain("  moveTaskTo,\n");
    expect(contentOf(files, "convex/http.ts")).toContain("ciDeployHttpOperations,");
    expect(contentOf(files, "convex/http.ts")).toContain("  operations: { ...functions.ci, ...ciDeployHttpOperations() },");
    expect(contentOf(files, "convex/http.ts")).toContain("installConnectorEventsHttp(http,");
    expect(contentOf(files, "convex/http.ts")).toContain('"workflows:deliverResourceEvent"');
    expect(contentOf(files, "convex/organizationDefinition.ts")).toContain("hydrateOrganizationDefinition");
    expect(contentOf(files, "convex/organizationDefinition.ts")).not.toContain("../../src/index");
    expect(files.has("convex/workers.ts")).toBe(false);
    expect(files.has("convex/compute.ts")).toBe(false);
    expect(files.has("convex/platform.ts")).toBe(false);
  });

  test("emits workers, platform, feedback retraction, and worker HTTP routes when maybeWorkers is set", () => {
    const files = fileMap({
      ...baseSpec(),
      workflowNames: ["skillRefinement"],
      workflowPackages: [{ packageName: "jive-agentic-workflow-skill-refinement", workflowNames: ["skillRefinement"] }],
      workflowReviews: {
        skillRefinement: { step: "judge", revision: "draftAgain", approval: "winner", rejection: "noWinner", failure: "failed" },
      },
      maybeWorkers: Option.some({
        ...ORGANIZATION_WORKERS_DEFAULTS,
        workWorkflows: ["skillRefinement"],
        intakeWorkflows: ["skillRefinement"],
        workerModelResources: { skillRefinement: ["model"] },
        requirePackageVersionFor: ["skillRefinement"],
        maybeFeedback: Option.some({
          ...ORGANIZATION_FEEDBACK_DEFAULTS,
          workflow: "skillRefinement",
          maybeRetraction: Option.some({
            endState: "retracted",
            keepWhenEndedAs: ["installed"],
            changesThatStay: { install: "commits stay" },
          }),
        }),
      }),
    });
    expect(files.has("convex/platform.ts")).toBe(true);
    expect(contentOf(files, "convex/installedWorkflows.ts")).toContain('import { workflows as wf_0 } from "jive-agentic-workflow-skill-refinement/workflows";');
    expect(contentOf(files, "convex/installedWorkflows.ts")).toContain("maybeReview: Option.some");
    expect(contentOf(files, "convex/installedWorkflows.ts")).toContain('"step": "judge"');
    expect(contentOf(files, "convex/workers.ts")).toContain("export const withdrawTask = internalMutation(");
    expect(contentOf(files, "convex/workers.ts")).toContain('endState: v.literal("retracted")');
    // A waiting machine watches its steps live and keeps its model report, through the workflow functions of the same names.
    expect(contentOf(files, "convex/workers.ts")).toContain('maybeTaskStatus: Option.some(makeFunctionReference<"query">("workflows:taskStatus")),');
    expect(contentOf(files, "convex/workers.ts")).toContain('maybeWaiting: Option.some(makeFunctionReference<"query">("workflows:waiting")),');
    expect(contentOf(files, "convex/workers.ts")).toContain('maybeReportModels: Option.some(makeFunctionReference<"mutation">("workflows:reportModels")),');
    expect(contentOf(files, "convex/workers.ts")).toContain("  waiting,\n  reportModels,\n");
    expect(contentOf(files, "convex/workers.ts")).toContain("  feedbackStatus,\n");
    expect(contentOf(files, "convex/workflows.ts")).toContain("  taskStatus,\n");
    expect(contentOf(files, "convex/workflows.ts")).toContain("  waiting,\n  reportModels,\n");
    expect(contentOf(files, "convex/http.ts")).toContain('path: "/worker/feedback/retract"');
    expect(contentOf(files, "convex/http.ts")).toContain('http.route({ path: "/worker/feedback", method: "GET", handler: workerRoutes.feedbackStatus });');
    expect(contentOf(files, "convex/schema.ts")).toContain("...workerTables,");
    expect(contentOf(files, "convex/schema.ts")).toContain("...computeLauncherTables,");
  });

  test("emits compute, repositoryAccounts, proposals, and extension hooks while honoring overrideModules", () => {
    const files = fileMap({
      ...baseSpec(),
      maybeCompute: Option.some({
        ...ORGANIZATION_COMPUTE_DEFAULTS,
        mount: "computeDigitalOcean",
        system: "digitalocean",
        launcher: true,
      }),
      maybeRepositoryAccounts: Option.some({ additionalAccountMounts: ["github"] }),
      proposals: true,
      maybeComments: Option.some({ maybeAnsweredBy: Option.none() }),
      maybeExtensions: Option.some({
        ...ORGANIZATION_EXTENSIONS_DEFAULTS,
        directory: "src/extensions",
        maybeExtraTablesModule: Option.some("./extraTables"),
        maybeExtraHttpModule: Option.some("./extraHttp"),
        overrideModules: ["computeLauncher"],
      }),
    });
    // compute:allow is removed (authorization lives in org code), so convex/compute.ts is no longer emitted.
    expect(files.has("convex/compute.ts")).toBe(false);
    expect(files.has("convex/computeLauncher.ts")).toBe(false);
    expect(contentOf(files, "convex/workflows.ts")).toContain("otherUses: [machineLaunchUses],");
    expect(files.has("convex/repositoryAccounts.ts")).toBe(true);
    expect(files.has("convex/proposals.ts")).toBe(true);
    expect(contentOf(files, "convex/proposals.ts")).toContain("export const { list, get, put, remove } = proposalFunctions");
    expect(contentOf(files, "convex/tsconfig.json")).toContain('"allowImportingTsExtensions": true');
    expect(contentOf(files, "convex/schema.ts")).toContain('import { extraTables } from "./extraTables";');
    expect(contentOf(files, "convex/schema.ts")).toContain("...extraTables,");
    expect(contentOf(files, "convex/schema.ts")).toContain("...repositoryAccountTables,");
    expect(contentOf(files, "convex/schema.ts")).toContain("...commentTables,");
    expect(contentOf(files, "convex/schema.ts")).toContain("...proposalTables,");
    expect(contentOf(files, "convex/http.ts")).toContain('import { installExtraHttp } from "./extraHttp";');
    expect(contentOf(files, "convex/http.ts")).toContain("installExtraHttp(http);");
    expect(contentOf(files, "convex/http.ts")).toContain(
      'const compute = computeFunctions({\n  mount: "computeDigitalOcean",\n  system: "digitalocean",\n  components,\n});',
    );
    expect(contentOf(files, "convex/http.ts")).toContain("compute.workerReportPath");
    expect(contentOf(files, "convex/http.ts")).toContain("...organizationAuthz(organizationDefinition.authzPolicy),");
    expect(contentOf(files, "convex/http.ts")).toContain("  operations: { ...functions.ci, ...ciDeployHttpOperations() },");
    expect(contentOf(files, "convex/http.ts")).not.toContain("compute.ci");
    expect(contentOf(files, "convex/ciDeploy.ts")).toContain('mount: "computeDigitalOcean",');
    expect(contentOf(files, "convex/ciDeploy.ts")).toContain('module: "computeLauncher",');
  });

  test("honors overrideModules for ciDeploy and ciDeployNode", () => {
    const files = fileMap({
      ...baseSpec(),
      maybeExtensions: Option.some({
        ...ORGANIZATION_EXTENSIONS_DEFAULTS,
        directory: "src/extensions",
        overrideModules: ["ciDeploy", "ciDeployNode"],
      }),
    });
    expect(files.has("convex/ciDeploy.ts")).toBe(false);
    expect(files.has("convex/ciDeployNode.ts")).toBe(false);
    expect(files.has("convex/http.ts")).toBe(true);
  });

  test("emits a launcher that also exports renew, waiting, and readback", () => {
    const files = fileMap({
      ...baseSpec(),
      maybeCompute: Option.some({ ...ORGANIZATION_COMPUTE_DEFAULTS, mount: "computeDigitalOcean", system: "digitalocean", launcher: true }),
    });
    expect(contentOf(files, "convex/computeLauncher.ts")).toContain(
      "export const { prepare, wake, launch, worker, claim, settle, launched, renew, waiting, readback } = computeLauncherFunctions({",
    );
  });

  test("omits computeLauncher when compute does not enable a launcher", () => {
    const files = fileMap({
      ...baseSpec(),
      maybeCompute: Option.some({ ...ORGANIZATION_COMPUTE_DEFAULTS, mount: "computeDigitalOcean", system: "digitalocean", launcher: false }),
    });
    expect(files.has("convex/compute.ts")).toBe(false);
    expect(files.has("convex/computeLauncher.ts")).toBe(false);
    expect(contentOf(files, "convex/http.ts")).toContain("compute.workerReportPath");
  });

  test("wires findPublicSourceHead into convex/dependencies.ts only when verifyPublicSourceHead is enabled", () => {
    const defaultFiles = fileMap(baseSpec());
    expect(contentOf(defaultFiles, "convex/dependencies.ts")).toContain(
      'import { DEPENDENCY_DEFAULTS, dependencyFunctions, teamAuth } from "jive-abstract-organization/app/index.js";',
    );
    expect(contentOf(defaultFiles, "convex/dependencies.ts")).not.toContain("findPublicSourceHead");
    expect(contentOf(defaultFiles, "convex/dependencies.ts")).toContain("maybeSourceHead: Option.none(),");

    const disabledFiles = fileMap({
      ...baseSpec(),
      maybeDependencies: Option.some({
        ...ORGANIZATION_DEPENDENCIES_DEFAULTS,
        checkWriteAccess: true,
        trackedLockAdd: true,
      }),
    });
    expect(contentOf(disabledFiles, "convex/dependencies.ts")).toContain(
      'import { DEPENDENCY_DEFAULTS, dependencyFunctions, teamAuth } from "jive-abstract-organization/app/index.js";',
    );
    expect(contentOf(disabledFiles, "convex/dependencies.ts")).not.toContain("findPublicSourceHead");
    expect(contentOf(disabledFiles, "convex/dependencies.ts")).toContain("maybeSourceHead: Option.none(),");

    const enabledFiles = fileMap({
      ...baseSpec(),
      maybeDependencies: Option.some({
        ...ORGANIZATION_DEPENDENCIES_DEFAULTS,
        checkWriteAccess: true,
        trackedLockAdd: true,
        verifyPublicSourceHead: true,
        maybeInstallBlocked: Option.some("Lockfile preparation is disabled."),
      }),
    });
    expect(contentOf(enabledFiles, "convex/dependencies.ts")).toContain(
      'import { DEPENDENCY_DEFAULTS, dependencyFunctions, findPublicSourceHead, teamAuth } from "jive-abstract-organization/app/index.js";',
    );
    expect(contentOf(enabledFiles, "convex/dependencies.ts")).toContain("maybeSourceHead: Option.some(findPublicSourceHead),");
    expect(contentOf(enabledFiles, "convex/dependencies.ts")).toContain("checkWriteAccess: true,");
    expect(contentOf(enabledFiles, "convex/dependencies.ts")).toContain("trackedLockAdd: true,");
    expect(contentOf(enabledFiles, "convex/dependencies.ts")).toContain('maybeInstallBlocked: Option.some("Lockfile preparation is disabled."),');
  });

  const workersSpec = (): BuildOrganizationSpec => ({
    ...baseSpec(),
    maybeWorkers: Option.some({ ...ORGANIZATION_WORKERS_DEFAULTS, workWorkflows: ["commentAnswering"], intakeWorkflows: [] }),
  });

  test("emits comments, workflowComments and the workers' comment calls when comments are declared", () => {
    const files = fileMap({ ...workersSpec(), maybeComments: Option.some({ maybeAnsweredBy: Option.some("commentAnswering") }) });
    // The members' and the answering runs' calls are made over the comment tables every stored comment is in.
    expect(contentOf(files, "convex/schema.ts")).toContain("...commentTables,");
    const comments = contentOf(files, "convex/comments.ts");
    // Who may read, write, react to and edit comments is the organization's team policy, as every other member call's is.
    expect(comments).toContain("export const comments = workflowCommentFunctions(");
    expect(comments).toContain("  teamAuth(organizationDefinition.policy),\n);");
    expect(comments).toContain('    maybeAnsweredBy: Option.some("commentAnswering"),');
    expect(comments).toContain("    linkOf: jiveAppCommentLink,");
    expect(comments).toContain(
      '    workflows: { createTask: makeFunctionReference<"mutation">("workflows:createTask"), workflow: makeFunctionReference<"query">("workflows:workflow") },',
    );
    // The app calls `workflowComments:list`, `add`, `react` and `edit`; a worker calls `workers:commentGet` and the rest.
    expect(contentOf(files, "convex/workflowComments.ts")).toContain('import { comments } from "./comments";');
    expect(contentOf(files, "convex/workflowComments.ts")).toContain("export const { list, add, react, edit } = comments;");
    expect(contentOf(files, "convex/workers.ts")).toContain('import { comments } from "./comments";');
    expect(contentOf(files, "convex/workers.ts")).toContain("export const { commentGet, commentReact, commentReply, commentEdit } = comments;");
  });

  test("makes no comment task when no installed workflow answers comments", () => {
    const files = fileMap({ ...workersSpec(), maybeComments: Option.some({ maybeAnsweredBy: Option.none() }) });
    expect(contentOf(files, "convex/comments.ts")).toContain("    maybeAnsweredBy: Option.none(),");
  });

  test("emits no comment module, comment call or comment table when comments aren't declared", () => {
    const files = fileMap(workersSpec());
    expect(files.has("convex/comments.ts")).toBe(false);
    expect(files.has("convex/workflowComments.ts")).toBe(false);
    expect(contentOf(files, "convex/workers.ts")).not.toContain("import { comments }");
    expect(contentOf(files, "convex/workers.ts")).not.toContain("commentGet");
    expect(contentOf(files, "convex/workers.ts")).toContain('maybeTaskStatus: Option.some(makeFunctionReference<"query">("workflows:taskStatus")),');
    expect(contentOf(files, "convex/workers.ts")).toContain("  feedbackStatus,\n");
    expect(contentOf(files, "convex/workflows.ts")).toContain("  taskStatus,\n");
    expect(contentOf(files, "convex/http.ts")).toContain('http.route({ path: "/worker/feedback", method: "GET", handler: workerRoutes.feedbackStatus });');
    expect(contentOf(files, "convex/schema.ts")).not.toContain("commentTables");
  });

  test("leaves workers, comments and workflowComments to an organization that overrides them, and keeps the comment tables", () => {
    const files = fileMap({
      ...workersSpec(),
      maybeComments: Option.some({ maybeAnsweredBy: Option.some("commentAnswering") }),
      maybeExtensions: Option.some({
        ...ORGANIZATION_EXTENSIONS_DEFAULTS,
        directory: "src/extensions",
        overrideModules: ["workers", "comments", "workflowComments"],
      }),
    });
    expect(files.has("convex/workers.ts")).toBe(false);
    expect(files.has("convex/comments.ts")).toBe(false);
    expect(files.has("convex/workflowComments.ts")).toBe(false);
    expect(contentOf(files, "convex/schema.ts")).toContain("...commentTables,");
  });

  test("writes the workers' comment calls only into a generated workers module", () => {
    const files = fileMap({
      ...workersSpec(),
      maybeComments: Option.some({ maybeAnsweredBy: Option.some("commentAnswering") }),
      maybeExtensions: Option.some({ ...ORGANIZATION_EXTENSIONS_DEFAULTS, directory: "src/extensions", overrideModules: ["workers"] }),
    });
    expect(files.has("convex/workers.ts")).toBe(false);
    expect(files.has("convex/comments.ts")).toBe(true);
    expect(files.has("convex/workflowComments.ts")).toBe(true);
  });
});

describe("installedWorkflows", () => {
  const header = "// Generated by `jive-organization cicd build` from `src/index.ts`. Do not edit by hand.\n";
  const typeImport = 'import type { OrganizationWorkflow } from "jive-abstract-organization/app/index.js";';
  const computeCheckNames = ["computeCheck", "computeMountCheck"];
  const withPackages: BuildOrganizationSpec = {
    ...baseSpec(),
    workflowNames: computeCheckNames,
    workflowPackages: [{ packageName: "jive-agentic-workflow-compute-check", workflowNames: computeCheckNames }],
  };

  test("an organization without src/workflows.ts and no workflows gets the empty list it got before", () => {
    const expected = [header, typeImport, "", "export const workflows: ReadonlyArray<OrganizationWorkflow> = [];", ""].join("\n");
    expect(contentOf(fileMap(baseSpec()), "convex/installedWorkflows.ts")).toBe(expected);
  });

  test("an organization without src/workflows.ts gets the list rebuilt from package names, as before", () => {
    const expected = [
      header,
      typeImport,
      'import { workflows as wf_0 } from "jive-agentic-workflow-compute-check/workflows";',
      "",
      'const selected_0: ReadonlySet<string> = new Set(["computeCheck","computeMountCheck"]);',
      "",
      "export const workflows: ReadonlyArray<OrganizationWorkflow> = [",
      "  ...wf_0.filter((workflow) => selected_0.has(workflow.name)),",
      "];",
      "",
    ].join("\n");
    expect(contentOf(fileMap(withPackages), "convex/installedWorkflows.ts")).toBe(expected);
  });

  test("an organization with src/workflows.ts gets that list, and every other generated file is unchanged", () => {
    const without = fileMap(withPackages);
    const withModule = fileMap({ ...withPackages, maybeWorkflowsModule: Option.some("../../src/workflows") });
    const expected = [
      header,
      typeImport,
      'import { workflows as organizationWorkflows } from "../../src/workflows";',
      "",
      "export const workflows: ReadonlyArray<OrganizationWorkflow> = organizationWorkflows;",
      "",
    ].join("\n");
    expect(contentOf(withModule, "convex/installedWorkflows.ts")).toBe(expected);
    expect([...withModule.keys()]).toEqual([...without.keys()]);
    for (const [path, contents] of without) {
      if (path !== "convex/installedWorkflows.ts") expect(contentOf(withModule, path)).toBe(contents);
    }
  });
});

describe("organizationWorkflowsProblems", () => {
  const root = "/work/acme";
  const listing = (names: ReadonlyArray<string>) => ({ names: { present: true as const, value: names }, nodeOnlyImports: [], bundleErrors: [] });

  test("accepts the same workflows in the same order", () => {
    const problems = organizationWorkflowsProblems({ root, declaredNames: ["a", "b"], inspected: listing(["a", "b"]) });
    expect(problems).toEqual([]);
  });

  test.each([
    { case: "another order", listed: ["b", "a"] },
    { case: "a missing workflow", listed: ["a"] },
    { case: "another workflow", listed: ["a", "c"] },
  ])("refuses $case, naming both lists", ({ listed }) => {
    const problems = organizationWorkflowsProblems({ root, declaredNames: ["a", "b"], inspected: listing(listed) });
    const expected = `src/workflows.ts exports the workflows [${listed.join(", ")}], but src/index.ts declares [a, b]: pass the list src/workflows.ts exports to createOrganization, in the same order.`;
    expect(problems).toEqual([expected]);
  });

  test("refuses a file without a `workflows` export", () => {
    const inspected = { names: { present: false as const }, nodeOnlyImports: [], bundleErrors: [] };
    const problems = organizationWorkflowsProblems({ root, declaredNames: [], inspected });
    expect(problems).toEqual(["src/workflows.ts must export `workflows`, the list src/index.ts passes to createOrganization."]);
  });

  test("names each Node-only import and the file making it, leaving out the bundle errors they cause", () => {
    const nodeOnlyImports = [{ importer: "/work/acme/node_modules/some-workflow/src/steps.ts", path: "node:child_process" }];
    const bundleErrors = ['No matching export in "node:child_process" for import "spawn"'];
    const problems = organizationWorkflowsProblems({ root, declaredNames: [], inspected: { ...listing([]), nodeOnlyImports, bundleErrors } });
    const expected = `src/workflows.ts pulls Node-only code into the Convex bundle: node_modules/some-workflow/src/steps.ts imports "node:child_process". Import each workflow from its package's Convex-safe \`/workflows\` entry.`;
    expect(problems).toEqual([expected]);
  });

  test("reports bundle errors when no Node-only import explains them", () => {
    const bundleErrors = ['Could not resolve: "missing-package"'];
    const problems = organizationWorkflowsProblems({ root, declaredNames: [], inspected: { ...listing([]), bundleErrors } });
    expect(problems).toEqual(['src/workflows.ts does not bundle for Convex:\nCould not resolve: "missing-package"']);
  });
});

describe("buildOrganization", () => {
  const baseEnv = () => ({
    PATH: Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => ""),
    HOME: Option.getOrElse(Option.fromUndefinedOr(process.env["HOME"]), () => ""),
  });

  const build = (root: string, maybeExpectedName: Option.Option<string>) =>
    pipe(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return yield* buildOrganization({ spawner, root, env: baseEnv(), maybeExpectedName });
      }),
      Effect.provide(BunServices.layer),
    );

  /** A copy of the published template, with this checkout standing in for its installed abstract. */
  const templateApp = async (): Promise<string> => {
    const checkout = resolve(import.meta.dir, "..");
    const appDir = mkdtempSync(join(scratch, "declarative-"));
    await Bun.write(join(appDir, "package.json"), await Bun.file(join(checkout, "src/template/package.json")).text());
    await Bun.write(join(appDir, "src/index.ts"), await Bun.file(join(checkout, "src/template/src/index.ts")).text());
    mkdirSync(join(appDir, "node_modules"));
    for (const name of readdirSync(join(checkout, "node_modules")).filter((each) => each !== "jive-abstract-organization")) {
      symlinkSync(join(checkout, "node_modules", name), join(appDir, "node_modules", name));
    }
    const abstract = join(appDir, "node_modules", "jive-abstract-organization");
    mkdirSync(abstract, { recursive: true });
    for (const entry of ["app", "src", "tsconfig.package.json"]) symlinkSync(join(checkout, entry), join(abstract, entry));
    await Bun.write(
      join(abstract, "package.json"),
      JSON.stringify({
        name: "jive-abstract-organization",
        version: "0.88.0",
        type: "module",
        exports: { ".": "./src/index.ts", "./app/*": "./app/*", "./tsconfig.package.json": "./tsconfig.package.json" },
      }),
    );
    return appDir;
  };

  test("returns generated=false for legacy organizations without src/index.ts", async () => {
    const legacy = mkdtempSync(join(scratch, "legacy-"));
    const result = await Effect.runPromise(build(legacy, Option.some("legacy-org")));
    expect(result).toEqual({
      generated: false,
      hasObservability: false,
      outputDirectory: legacy,
      fileCount: 0,
      connectors: [],
      workflows: [],
      maybeComputeLauncher: Option.none(),
    });
  });

  test("carries observability specs through extraction into the deployed definition and enables both deploy paths", async () => {
    const appDir = await templateApp();
    const declaration = {
      dashboards: [{ namespace: "production", name: "Requests", widgets: [] }],
      monitors: [
        {
          namespace: "production",
          name: "Errors",
          query: { kind: "log", search: "failed" },
          message: "Check logs",
          threshold: 5,
          operator: "gt",
          windowSeconds: 300,
        },
      ],
    };
    const entrypoint = [
      'import { Option } from "effect";',
      'import { CONNECTOR_SPEC_DEFAULTS, ORGANIZATION_DEFAULTS, connector, createOrganization } from "jive-abstract-organization";',
      'import { convexIdentity } from "jive-connector-convex";',
      'const backendHostConvex = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "backendHostConvex", identity: convexIdentity });',
      "export default createOrganization({",
      "  ...ORGANIZATION_DEFAULTS,",
      '  name: "example-jive-organization",',
      "  connectors: [backendHostConvex],",
      `  maybeObservability: Option.some(${JSON.stringify(declaration)}),`,
      "});",
      "",
    ].join("\n");
    await Bun.write(join(appDir, "src/index.ts"), entrypoint);
    const built = await Effect.runPromise(build(appDir, Option.some("example-jive-organization")));
    expect(built.hasObservability).toBe(true);
    const generated = (file: string) => Bun.file(join(appDir, "dist/convex", file)).text();
    expect(await generated("organizationDefinition.ts")).toContain('"observability"');
    expect(await generated("organizationDefinition.ts")).toContain('"Check logs"');
    expect(await generated("connectors.ts")).toContain("export const reconcileObservability = observabilityReconciler(");
    expect(await generated("connectors.ts")).toContain("maybeObservability: organizationDefinition.maybeObservability");
    expect(await generated("ciDeploy.ts")).toContain("hasObservability: true");
    expect(await generated("schema.ts")).not.toContain("observability");
    expect(await Bun.file(join(appDir, "dist/convex/crons.ts")).exists()).toBe(false);
  });

  test("builds the published template's src/index.ts into dist/convex/", async () => {
    const appDir = await templateApp();
    const built = await Effect.runPromise(build(appDir, Option.some("example-jive-organization")));
    expect(built.generated).toBe(true);
    expect(built.fileCount).toBeGreaterThanOrEqual(15);
    expect(await Bun.file(join(appDir, "dist/convex.json")).text()).toContain('"functions": "convex"');
    expect(await Bun.file(join(appDir, "dist/package.json")).text()).toContain('"example-jive-organization"');
    expect(await Bun.file(join(appDir, "dist/convex/convex.config.ts")).text()).toContain("backendHostConvex");
    expect(await Bun.file(join(appDir, "dist/convex/convex.config.ts")).text()).toContain("github");
    expect(await Bun.file(join(appDir, "dist/convex/installedWorkflows.ts")).text()).not.toContain("src/workflows");
    // The deploy resolves a named resource's <connector>.<connection id> against these.
    expect(built.connectors.map(({ system }) => system)).toContain("github");
    expect(built.workflows).toEqual([]);
    expect(built.maybeComputeLauncher).toEqual(Option.none());
    // The template declares no comments.
    expect(await Bun.file(join(appDir, "dist/convex/comments.ts")).exists()).toBe(false);
  });

  /**
   * The template's organization declaring comments and installing `workflows` from the comment tests' definitions. Those
   * come from no package, so it overrides `installedWorkflows`, whose module is empty.
   */
  const commentsApp = async (workflows: string): Promise<string> => {
    const appDir = await templateApp();
    const definitions = join(resolve(import.meta.dir, ".."), "test/comments/definitions.ts");
    const entrypoint = [
      'import { Option } from "effect";',
      'import { CONNECTOR_SPEC_DEFAULTS, ORGANIZATION_DEFAULTS, ORGANIZATION_EXTENSIONS_DEFAULTS, connector, createOrganization } from "jive-abstract-organization";',
      'import { convexIdentity } from "jive-connector-convex";',
      `import { commentAnswering, reviewing } from ${JSON.stringify(definitions)};`,
      "",
      'const backendHostConvex = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "backendHostConvex", identity: convexIdentity });',
      "",
      "export default createOrganization({",
      "  ...ORGANIZATION_DEFAULTS,",
      '  name: "example-jive-organization",',
      "  connectors: [backendHostConvex],",
      `  workflows: [${workflows}],`,
      "  comments: true,",
      '  maybeExtensions: Option.some({ ...ORGANIZATION_EXTENSIONS_DEFAULTS, directory: "src/extensions", overrideModules: ["installedWorkflows"] }),',
      "});",
      "",
    ].join("\n");
    await Bun.write(join(appDir, "src/index.ts"), entrypoint);
    await Bun.write(join(appDir, "src/extensions/installedWorkflows.ts"), "export const workflows = [];\n");
    return appDir;
  };

  test("answers comments with the installed workflow whose step lists WorkflowComments", async () => {
    const appDir = await commentsApp("commentAnswering");
    await Effect.runPromise(build(appDir, Option.some("example-jive-organization")));
    const comments = await Bun.file(join(appDir, "dist/convex/comments.ts")).text();
    expect(comments).toContain('    maybeAnsweredBy: Option.some("commentAnswering"),');
    expect(await Bun.file(join(appDir, "dist/convex/workflowComments.ts")).text()).toContain("export const { list, add, react, edit } = comments;");
  });

  test("keeps an organization's own comments.ts over the generated one", async () => {
    const appDir = await commentsApp("commentAnswering");
    const own = "// The organization's own comments.\nexport const comments = {};\n";
    await Bun.write(join(appDir, "src/extensions/comments.ts"), own);
    await Effect.runPromise(build(appDir, Option.some("example-jive-organization")));
    expect(await Bun.file(join(appDir, "dist/convex/comments.ts")).text()).toBe(own);
    expect(await Bun.file(join(appDir, "dist/convex/workflowComments.ts")).exists()).toBe(true);
  });

  test("refuses comments that two installed workflows would answer, naming both", async () => {
    const appDir = await commentsApp("commentAnswering, reviewing");
    const failure = await Effect.runPromise(Effect.flip(build(appDir, Option.some("example-jive-organization"))));
    expect(failure.message).toContain('"commentAnswering", "reviewing" each have a step whose access lists the WorkflowComments service');
    expect(failure.message).toContain("Remove the service from every workflow but the one that answers comments.");
  });

  test("threads verifyPublicSourceHead from src/index.ts into dist/convex/dependencies.ts", async () => {
    const checkout = resolve(import.meta.dir, "..");
    const appDir = mkdtempSync(join(scratch, "public-source-head-"));
    await Bun.write(join(appDir, "package.json"), await Bun.file(join(checkout, "src/template/package.json")).text());
    await Bun.write(
      join(appDir, "src/index.ts"),
      [
        'import { Option } from "effect";',
        "import {",
        "  CONNECTOR_SPEC_DEFAULTS,",
        "  ORGANIZATION_DEFAULTS,",
        "  ORGANIZATION_DEPENDENCIES_DEFAULTS,",
        "  connector,",
        "  createOrganization,",
        '} from "jive-abstract-organization";',
        'import { convexIdentity } from "jive-connector-convex";',
        'import { githubIdentity } from "jive-connector-github";',
        "",
        'const backendHostConvex = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "backendHostConvex", identity: convexIdentity });',
        'const github = connector({ ...CONNECTOR_SPEC_DEFAULTS, mount: "github", identity: githubIdentity });',
        "",
        "export default createOrganization({",
        "  ...ORGANIZATION_DEFAULTS,",
        '  name: "example-jive-organization",',
        "  connectors: [backendHostConvex, github],",
        "  maybeDependencies: Option.some({ ...ORGANIZATION_DEPENDENCIES_DEFAULTS, verifyPublicSourceHead: true }),",
        "});",
        "",
      ].join("\n"),
    );
    mkdirSync(join(appDir, "node_modules"));
    for (const name of readdirSync(join(checkout, "node_modules")).filter((each) => each !== "jive-abstract-organization")) {
      symlinkSync(join(checkout, "node_modules", name), join(appDir, "node_modules", name));
    }
    const abstract = join(appDir, "node_modules", "jive-abstract-organization");
    mkdirSync(abstract, { recursive: true });
    for (const entry of ["app", "src", "tsconfig.package.json"]) symlinkSync(join(checkout, entry), join(abstract, entry));
    await Bun.write(
      join(abstract, "package.json"),
      JSON.stringify({
        name: "jive-abstract-organization",
        version: "0.88.0",
        type: "module",
        exports: { ".": "./src/index.ts", "./app/*": "./app/*", "./tsconfig.package.json": "./tsconfig.package.json" },
      }),
    );

    const built = await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return yield* buildOrganization({
            spawner,
            root: appDir,
            env: baseEnv(),
            maybeExpectedName: Option.some("example-jive-organization"),
          });
        }),
        Effect.provide(BunServices.layer),
      ),
    );
    expect(built.generated).toBe(true);
    const dependenciesFile = await Bun.file(join(appDir, "dist/convex/dependencies.ts")).text();
    expect(dependenciesFile).toContain(
      'import { DEPENDENCY_DEFAULTS, dependencyFunctions, findPublicSourceHead, teamAuth } from "jive-abstract-organization/app/index.js";',
    );
    expect(dependenciesFile).toContain("maybeSourceHead: Option.some(findPublicSourceHead),");
  });

  test("a shared volume the manifest declares with setup changes no generated Convex file, which src/index.ts alone decides", async () => {
    const plain = await templateApp();
    const declaring = await templateApp();
    const volume = {
      name: "mirrors",
      provider: "compute",
      resourceType: "filesystem",
      id: "builders/mirrors",
      connector: "digitalocean.c1",
      setup: { args: { sizeGib: 100, region: "nyc3" } },
    };
    const named = '"name": "example-jive-organization"';
    const template = await Bun.file(join(declaring, "package.json")).text();
    expect(template).toContain(named);
    await Bun.write(join(declaring, "package.json"), template.replace(named, `${named}, "namedResources": ${JSON.stringify([volume])}`));
    for (const appDir of [plain, declaring]) expect((await Effect.runPromise(build(appDir, Option.some("example-jive-organization")))).generated).toBe(true);
    const generated = (appDir: string): ReadonlyMap<string, string> =>
      new Map(
        readdirSync(join(appDir, "dist/convex"), { recursive: true, encoding: "utf8" })
          .filter((file) => statSync(join(appDir, "dist/convex", file)).isFile())
          .map((file) => [file, readFileSync(join(appDir, "dist/convex", file), "utf8")]),
      );
    expect(generated(plain).size).toBeGreaterThanOrEqual(15);
    expect(generated(declaring)).toEqual(generated(plain));
  });

  test("imports the workflows an organization keeps in src/workflows.ts", async () => {
    const appDir = await templateApp();
    await Bun.write(join(appDir, "src/workflows.ts"), "export const workflows = [];\n");
    const built = await Effect.runPromise(build(appDir, Option.some("example-jive-organization")));
    expect(built.generated).toBe(true);
    expect(await Bun.file(join(appDir, "dist/convex/installedWorkflows.ts")).text()).toContain(
      'import { workflows as organizationWorkflows } from "../../src/workflows";',
    );
  });

  test("fails, naming the import, when src/workflows.ts pulls Node-only code into the Convex bundle", async () => {
    const appDir = await templateApp();
    await Bun.write(join(appDir, "src/steps.ts"), 'import { readFileSync } from "node:fs";\nexport const read = () => readFileSync("x");\n');
    await Bun.write(join(appDir, "src/workflows.ts"), 'import { read } from "./steps";\nexport const workflows = [];\nexport const unused = read;\n');
    const failure = await Effect.runPromise(Effect.flip(build(appDir, Option.some("example-jive-organization"))));
    expect(failure.message).toContain('src/workflows.ts pulls Node-only code into the Convex bundle: src/steps.ts imports "node:fs".');
  });

  test("fails, naming both lists, when src/workflows.ts lists other workflows than src/index.ts declares", async () => {
    const appDir = await templateApp();
    await Bun.write(join(appDir, "src/workflows.ts"), 'export const workflows = [{ name: "notDeclared" }];\n');
    const failure = await Effect.runPromise(Effect.flip(build(appDir, Option.some("example-jive-organization"))));
    expect(failure.message).toContain("src/workflows.ts exports the workflows [notDeclared], but src/index.ts declares []");
  });
});
