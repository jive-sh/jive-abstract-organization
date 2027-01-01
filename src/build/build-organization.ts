import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Option, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { runCommand } from "../deploy/command";
import type { InstalledConnectorName } from "../deploy/named-resources";
import type {
  OrganizationComputeConfig,
  OrganizationDependenciesConfig,
  OrganizationExtensionsConfig,
  OrganizationFeedbackConfig,
  OrganizationFeedbackRetraction,
  OrganizationRepositoryAccountsConfig,
  OrganizationWorkersConfig,
  SerializedDeclaredResource,
  SerializedOrganizationSnapshot,
  SerializedRepositoryGrantRule,
  SerializedResourceGrant,
  SerializedTeamDefinition,
  SerializedTwoFactorRule,
  SerializedWorkflowGrantRule,
} from "../shared/organization-declaration";
import { embeddedScript } from "../shared/embedded-script";
import { validateOrganizationDefinition } from "../shared/organization-definition";
import { isOrgCapability, type OrgCapability } from "../shared/organization-permissions";
import {
  generateConvexApp,
  type BuildComments,
  type BuildConnectorSpec,
  type BuildOrganizationSpec,
  type BuildWorkflowPackageSpec,
  type BuildWorkflowReview,
} from "./generate-convex";
import * as extractDefinition from "./extract-definition" with { type: "text" };
import { checkOrganizationWorkflows, hasOrganizationWorkflowsModule, ORGANIZATION_WORKFLOWS_IMPORT } from "./organization-workflows";

/** Standard Alchemy-style entrypoint of an organization package. */
export const ORGANIZATION_ENTRYPOINT_PATH = "src/index.ts";

/** Directory where `jive-organization cicd build` emits the generated Convex app (`dist/convex.json` + `dist/convex/`). */
export const GENERATED_DIST_DIRECTORY = "dist";

/** extract-definition.ts, which writes the organization definition `src/index.ts` exports as JSON. */
const EXTRACT_SCRIPT = embeddedScript(extractDefinition);

const OptStrSchema = Schema.Struct({ present: Schema.Boolean, value: Schema.String });
const RetractionOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    endState: Schema.String,
    keepWhenEndedAs: Schema.Array(Schema.String),
    changesThatStay: Schema.Record(Schema.String, Schema.String),
  }),
]);
const FeedbackOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    workflow: Schema.String,
    textFile: Schema.String,
    earlierTriesFile: Schema.String,
    retraction: RetractionOptSchema,
  }),
]);
const WorkersOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    workWorkflows: Schema.Array(Schema.String),
    intakeWorkflows: Schema.Array(Schema.String),
    workerModelResources: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    requirePackageVersionFor: Schema.Array(Schema.String),
    workerScopedPool: OptStrSchema,
    feedback: FeedbackOptSchema,
  }),
]);
const ComputeOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    mount: Schema.String,
    system: Schema.String,
    workerScopedPool: OptStrSchema,
    launcher: Schema.Boolean,
  }),
]);
const RepoAccountsOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({ present: Schema.Literal(true), additionalAccountMounts: Schema.Array(Schema.String) }),
]);
const DependenciesOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    checkWriteAccess: Schema.Boolean,
    trackedLockAdd: Schema.Boolean,
    verifyPublicSourceHead: Schema.Boolean,
    installBlocked: OptStrSchema,
  }),
]);
const ExtensionsOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    directory: Schema.String,
    extraTablesModule: OptStrSchema,
    extraHttpModule: OptStrSchema,
    overrideModules: Schema.Array(Schema.String),
  }),
]);

const ExtractedConnectorSchema = Schema.Struct({
  mount: Schema.String,
  packageName: Schema.String,
  identity: Schema.Unknown,
  requestedResources: Schema.Boolean,
  modelGroups: Schema.Boolean,
  movesFrom: Schema.Unknown,
  componentEnv: Schema.Record(Schema.String, Schema.String),
});

const ExtractedResourceSchema = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
  module: Schema.String,
  connectorMount: Schema.String,
  id: Schema.String,
  immutableId: Schema.String,
  hasImmutableId: Schema.Boolean,
  name: Schema.String,
  hasName: Schema.Boolean,
  availablePermissions: Schema.Array(Schema.String),
});

const ExtractedGrantSchema = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
  module: Schema.String,
  connectorMount: Schema.String,
  instance: Schema.String,
  immutableId: Schema.String,
  hasImmutableId: Schema.Boolean,
  resourceName: Schema.String,
  hasResourceName: Schema.Boolean,
  permissions: Schema.Array(Schema.String),
});

const ExtractedTeamSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  hasDescription: Schema.Boolean,
  capabilities: Schema.Array(Schema.String),
  passkeys: Schema.Array(Schema.Struct({ kind: Schema.Literal("passkey"), rpId: Schema.String, action: Schema.Literals(["read", "sign"]) })),
  resourceGrants: Schema.Array(ExtractedGrantSchema),
});

const ExtractedRepositoryGrantSchema = Schema.Struct({
  repositoryId: Schema.String,
  repository: Schema.String,
  hasRepository: Schema.Boolean,
  scope: Schema.Literals(["deploy", "ci"]),
  environment: Schema.String,
  hasEnvironment: Schema.Boolean,
  resourceGrants: Schema.Array(ExtractedGrantSchema),
});

const ExtractedWorkflowGrantSchema = Schema.Struct({
  workflow: Schema.String,
  resourceGrants: Schema.Array(ExtractedGrantSchema),
});

const ExtractedTwoFactorRuleSchema = Schema.Struct({
  provider: Schema.String,
  resourceType: Schema.String,
  module: Schema.String,
  connectorMount: Schema.String,
  instance: Schema.String,
  immutableId: Schema.String,
  hasImmutableId: Schema.Boolean,
  resourceName: Schema.String,
  hasResourceName: Schema.Boolean,
  permissions: Schema.Array(Schema.String),
  functions: Schema.Array(Schema.String),
  hasFunctions: Schema.Boolean,
  human: Schema.Boolean,
  agent: Schema.Boolean,
  description: Schema.String,
  hasDescription: Schema.Boolean,
});

const WorkflowReviewOptSchema = Schema.Union([
  Schema.Struct({ present: Schema.Literal(false) }),
  Schema.Struct({
    present: Schema.Literal(true),
    step: Schema.String,
    revision: Schema.String,
    approval: Schema.String,
    rejection: Schema.String,
    failure: Schema.String,
  }),
]);

const ExtractOutputSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal("missing") }),
  Schema.Struct({
    status: Schema.Literal("loaded"),
    raw: Schema.Unknown,
    extracted: Schema.Struct({
      name: Schema.String,
      connectors: Schema.Array(ExtractedConnectorSchema),
      workflowNames: Schema.Array(Schema.String),
      workflowEntries: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          packageName: Schema.String,
          packageVersion: Schema.String,
          answersComments: Schema.Boolean,
          review: WorkflowReviewOptSchema,
        }),
      ),
      resources: Schema.Array(ExtractedResourceSchema),
      teams: Schema.Array(ExtractedTeamSchema),
      repositoryGrants: Schema.Array(ExtractedRepositoryGrantSchema),
      workflowGrants: Schema.Array(ExtractedWorkflowGrantSchema),
      twoFactorRules: Schema.Array(ExtractedTwoFactorRuleSchema),
      workers: WorkersOptSchema,
      compute: ComputeOptSchema,
      repositoryAccounts: RepoAccountsOptSchema,
      dependencies: DependenciesOptSchema,
      comments: Schema.Boolean,
      proposals: Schema.Boolean,
      extensions: ExtensionsOptSchema,
    }),
  }),
]);
const decodeExtractOutput = Schema.decodeUnknownResult(Schema.fromJsonString(ExtractOutputSchema));

const ConnectorPackageManifest = Schema.Struct({
  jive: Schema.Struct({
    connector: Schema.Struct({
      identity: Schema.NonEmptyString,
    }),
  }),
});
const decodeConnectorManifest = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectorPackageManifest));

const resolveConnectorIdentityExport = (root: string, packageName: string): Option.Option<string> => {
  const pkgPath = join(root, "node_modules", ...packageName.split("/"), "package.json");
  if (!existsSync(pkgPath)) return Option.none();
  const maybeParsed = decodeConnectorManifest(readFileSync(pkgPath, "utf8"));
  return Option.map(maybeParsed, (manifest) => manifest.jive.connector.identity);
};

const toOptStr = (input: { readonly present: boolean; readonly value: string }): Option.Option<string> =>
  input.present ? Option.some(input.value) : Option.none();

const copyDirectoryFiles = (sourceDir: string, destDir: string, writtenRelativePaths: Set<string>): void => {
  if (!existsSync(sourceDir)) {
    throw new Error(`Configured extensions directory ${JSON.stringify(sourceDir)} does not exist.`);
  }
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      const rel = relative(sourceDir, full).split("\\").join("/");
      if (statSync(full).isDirectory()) {
        if (entry === "_generated" || entry === "node_modules") continue;
        walk(full);
      } else {
        const target = join(destDir, rel);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(full, "utf8"));
        writtenRelativePaths.add(`convex/${rel}`);
      }
    }
  };
  walk(sourceDir);
};

const removeStaleGeneratedFiles = (convexDir: string, keepRelativePaths: ReadonlySet<string>): void => {
  if (!existsSync(convexDir)) return;
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (entry === "_generated") continue;
      const full = join(current, entry);
      const rel = `convex/${relative(convexDir, full).split("\\").join("/")}`;
      if (statSync(full).isDirectory()) {
        walk(full);
        if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
      } else if (!keepRelativePaths.has(rel)) {
        rmSync(full, { force: true });
      }
    }
  };
  walk(convexDir);
};

/** One workflow an organization installs, with the package name and version its definition declares. */
export interface InstalledWorkflowSpec {
  readonly name: string;
  readonly maybePackage: Option.Option<{ readonly name: string; readonly version: string }>;
}

/** The compute launcher an organization installs when `maybeCompute.launcher` is true, read back after deploy activation. */
export interface InstalledComputeLauncherSpec {
  readonly organization: string;
  readonly mount: string;
  readonly module: string;
  readonly maybeWorkerScopedPool: Option.Option<string>;
}

export interface BuiltOrganization {
  readonly generated: boolean;
  readonly outputDirectory: string;
  readonly fileCount: number;
  /** The connectors `src/index.ts` installs, by mount and the system each connects to: none for a legacy organization. */
  readonly connectors: ReadonlyArray<InstalledConnectorName>;
  /** The workflows `src/index.ts` installs, with each definition's pinned package provenance: none for a legacy organization. */
  readonly workflows: ReadonlyArray<InstalledWorkflowSpec>;
  /** The compute launcher `src/index.ts` installs when `maybeCompute.launcher` is true; none when absent or legacy. */
  readonly maybeComputeLauncher: Option.Option<InstalledComputeLauncherSpec>;
}

/** The system a connector's identity names, which a named resource's `<connector>.<connection id>` names it by. */
const ConnectorSystem = Schema.Struct({ system: Schema.String });

/** Whether the organization repository uses the declarative `src/index.ts` entrypoint (generating `dist/convex/`). */
export const hasDeclarativeEntrypoint = (root: string): boolean => existsSync(resolve(root, ORGANIZATION_ENTRYPOINT_PATH));

/** Resolves the directory containing `convex.json` for `convex` CLI commands (`dist/` when generated, `root` for legacy). */
export const resolveConvexDirectory = (root: string): string => {
  const generatedConfig = resolve(root, GENERATED_DIST_DIRECTORY, "convex.json");
  const rootConfig = resolve(root, "convex.json");
  if (existsSync(generatedConfig) && !existsSync(rootConfig)) {
    return resolve(root, GENERATED_DIST_DIRECTORY);
  }
  return root;
};

/**
 * Evaluates an organization's declarative `src/index.ts`, validates its `OrganizationDefinition`, and generates the
 * complete Convex application into `dist/convex.json` and `dist/convex/*.ts`.
 *
 * Returns `{ generated: false }` when `src/index.ts` is absent (legacy `src/convex/` organizations).
 */
export const buildOrganization = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maybeExpectedName: Option.Option<string>;
}): Effect.Effect<BuiltOrganization, Error> =>
  Effect.gen(function* () {
    const entrypoint = resolve(input.root, ORGANIZATION_ENTRYPOINT_PATH);
    const distDir = resolve(input.root, GENERATED_DIST_DIRECTORY);
    if (!existsSync(entrypoint)) {
      return { generated: false, outputDirectory: input.root, fileCount: 0, connectors: [], workflows: [], maybeComputeLauncher: Option.none() };
    }
    const url = pathToFileURL(entrypoint).href;
    const result = yield* runCommand({
      spawner: input.spawner,
      command: "bun",
      args: ["-e", EXTRACT_SCRIPT, url],
      cwd: input.root,
      env: input.env,
      stdoutMayBeShown: false,
      maybeStdin: Option.none(),
    }).pipe(Effect.mapError((cause) => new Error(`Could not load ${ORGANIZATION_ENTRYPOINT_PATH}: ${cause.message}`)));
    const decoded = decodeExtractOutput(result.stdout.trim());
    if (Result.isFailure(decoded)) {
      return yield* Effect.fail(new Error(`Could not read build output from ${ORGANIZATION_ENTRYPOINT_PATH}: ${String(decoded.failure)}`));
    }
    if (decoded.success.status === "missing") {
      return yield* Effect.fail(
        new Error(`${ORGANIZATION_ENTRYPOINT_PATH} must export default or \`organizationDefinition\` created with \`createOrganization(...)\`.`),
      );
    }
    const problems = validateOrganizationDefinition(decoded.success.raw, input.maybeExpectedName);
    if (problems.length > 0) {
      return yield* Effect.fail(new Error(`Invalid organization definition in ${ORGANIZATION_ENTRYPOINT_PATH}: ${problems.join("; ")}`));
    }
    const { extracted } = decoded.success;
    const connectors: Array<BuildConnectorSpec> = [];
    for (const conn of extracted.connectors) {
      if (conn.packageName.trim().length === 0) {
        return yield* Effect.fail(
          new Error(`Connector mount ${JSON.stringify(conn.mount)} has no package name: set \`maybePackage\` or provide \`identity.system\`.`),
        );
      }
      connectors.push({
        mount: conn.mount,
        packageName: conn.packageName,
        maybeIdentityExport: resolveConnectorIdentityExport(input.root, conn.packageName),
        identityJson: JSON.stringify(conn.identity),
        requestedResources: conn.requestedResources,
        modelGroups: conn.modelGroups,
        movesFromJson: JSON.stringify(conn.movesFrom),
        componentEnv: conn.componentEnv,
      });
    }

    const maybeWorkflowsModule = hasOrganizationWorkflowsModule(input.root) ? Option.some(ORGANIZATION_WORKFLOWS_IMPORT) : Option.none<string>();
    if (Option.isSome(maybeWorkflowsModule)) {
      yield* checkOrganizationWorkflows({
        spawner: input.spawner,
        root: input.root,
        env: input.env,
        declaredNames: extracted.workflowEntries.map((entry) => entry.name),
      });
    }
    // Either list imports the definitions themselves, so none needs package metadata to be found again by name.
    const definitionsImportedDirectly =
      Option.isSome(maybeWorkflowsModule) || (extracted.extensions.present && extracted.extensions.overrideModules.includes("installedWorkflows"));
    const byWorkflowPkg = new Map<string, Array<string>>();
    const workflowReviews: Record<string, BuildWorkflowReview> = {};
    for (const entry of extracted.workflowEntries) {
      if (entry.review.present) {
        workflowReviews[entry.name] = {
          step: entry.review.step,
          revision: entry.review.revision,
          approval: entry.review.approval,
          rejection: entry.review.rejection,
          failure: entry.review.failure,
        };
      }
      if (entry.packageName.trim().length === 0) {
        if (definitionsImportedDirectly) continue;
        return yield* Effect.fail(
          new Error(
            `Workflow ${JSON.stringify(entry.name)} in ${ORGANIZATION_ENTRYPOINT_PATH} has no package metadata; import workflows from an installed \`jive-agentic-workflow-*\` package.`,
          ),
        );
      }
      const maybeList = Option.fromUndefinedOr(byWorkflowPkg.get(entry.packageName));
      if (Option.isNone(maybeList)) byWorkflowPkg.set(entry.packageName, [entry.name]);
      else maybeList.value.push(entry.name);
    }
    const workflowPackages: ReadonlyArray<BuildWorkflowPackageSpec> = [...byWorkflowPkg.entries()].map(([packageName, workflowNames]) => ({
      packageName,
      workflowNames,
    }));

    const resources: ReadonlyArray<SerializedDeclaredResource> = extracted.resources.map((r) => ({ ...r }));
    const teams: Array<SerializedTeamDefinition> = [];
    for (const team of extracted.teams) {
      const capabilities: Array<OrgCapability> = [];
      for (const cap of team.capabilities) {
        if (!isOrgCapability(cap)) {
          return yield* Effect.fail(new Error(`Unknown capability ${JSON.stringify(cap)} on team ${JSON.stringify(team.name)}.`));
        }
        capabilities.push(cap);
      }
      const resourceGrants: ReadonlyArray<SerializedResourceGrant> = team.resourceGrants.map((g) => ({ ...g }));
      teams.push({
        name: team.name,
        description: team.description,
        hasDescription: team.hasDescription,
        capabilities,
        passkeys: team.passkeys,
        resourceGrants,
      });
    }

    const repositoryGrants: ReadonlyArray<SerializedRepositoryGrantRule> = extracted.repositoryGrants.map((rule) => ({
      ...rule,
      resourceGrants: rule.resourceGrants.map((g) => ({ ...g })),
    }));
    const workflowGrants: ReadonlyArray<SerializedWorkflowGrantRule> = extracted.workflowGrants.map((rule) => ({
      ...rule,
      resourceGrants: rule.resourceGrants.map((g) => ({ ...g })),
    }));
    const twoFactorRules: ReadonlyArray<SerializedTwoFactorRule> = extracted.twoFactorRules.map((rule) => ({ ...rule }));

    const snapshot: SerializedOrganizationSnapshot = {
      name: extracted.name,
      workflowNames: extracted.workflowNames,
      resources,
      teams,
      repositoryGrants,
      workflowGrants,
      twoFactorRules,
    };

    const maybeWorkers: Option.Option<OrganizationWorkersConfig> = extracted.workers.present
      ? Option.some({
          workWorkflows: extracted.workers.workWorkflows,
          intakeWorkflows: extracted.workers.intakeWorkflows,
          workerModelResources: extracted.workers.workerModelResources,
          requirePackageVersionFor: extracted.workers.requirePackageVersionFor,
          maybeWorkerScopedPool: toOptStr(extracted.workers.workerScopedPool),
          maybeFeedback: extracted.workers.feedback.present
            ? Option.some<OrganizationFeedbackConfig>({
                workflow: extracted.workers.feedback.workflow,
                textFile: extracted.workers.feedback.textFile,
                earlierTriesFile: extracted.workers.feedback.earlierTriesFile,
                maybeRetraction: extracted.workers.feedback.retraction.present
                  ? Option.some<OrganizationFeedbackRetraction>({
                      endState: extracted.workers.feedback.retraction.endState,
                      keepWhenEndedAs: extracted.workers.feedback.retraction.keepWhenEndedAs,
                      changesThatStay: extracted.workers.feedback.retraction.changesThatStay,
                    })
                  : Option.none(),
              })
            : Option.none(),
        })
      : Option.none();

    const maybeCompute: Option.Option<OrganizationComputeConfig> = extracted.compute.present
      ? Option.some({
          mount: extracted.compute.mount,
          system: extracted.compute.system,
          maybeWorkerScopedPool: toOptStr(extracted.compute.workerScopedPool),
          launcher: extracted.compute.launcher,
        })
      : Option.none();

    const maybeRepositoryAccounts: Option.Option<OrganizationRepositoryAccountsConfig> = extracted.repositoryAccounts.present
      ? Option.some({ additionalAccountMounts: extracted.repositoryAccounts.additionalAccountMounts })
      : Option.none();

    const maybeDependencies: Option.Option<OrganizationDependenciesConfig> = extracted.dependencies.present
      ? Option.some({
          checkWriteAccess: extracted.dependencies.checkWriteAccess,
          trackedLockAdd: extracted.dependencies.trackedLockAdd,
          verifyPublicSourceHead: extracted.dependencies.verifyPublicSourceHead,
          maybeInstallBlocked: toOptStr(extracted.dependencies.installBlocked),
        })
      : Option.none();

    const maybeExtensions: Option.Option<OrganizationExtensionsConfig> = extracted.extensions.present
      ? Option.some({
          directory: extracted.extensions.directory,
          maybeExtraTablesModule: toOptStr(extracted.extensions.extraTablesModule),
          maybeExtraHttpModule: toOptStr(extracted.extensions.extraHttpModule),
          overrideModules: extracted.extensions.overrideModules,
        })
      : Option.none();

    const commentAnswerers = extracted.workflowEntries.filter((entry) => entry.answersComments).map((entry) => entry.name);
    if (extracted.comments && commentAnswerers.length > 1) {
      return yield* Effect.fail(
        new Error(
          `\`comments: true\` in ${ORGANIZATION_ENTRYPOINT_PATH} needs at most one workflow to answer comments, but ${commentAnswerers.map((name) => JSON.stringify(name)).join(", ")} each have a step whose access lists the WorkflowComments service. Remove the service from every workflow but the one that answers comments.`,
        ),
      );
    }
    const maybeComments: Option.Option<BuildComments> = extracted.comments
      ? Option.some({ maybeAnsweredBy: Option.fromUndefinedOr(commentAnswerers[0]) })
      : Option.none();

    const spec: BuildOrganizationSpec = {
      name: extracted.name,
      connectors,
      workflowNames: extracted.workflowNames,
      workflowPackages,
      workflowReviews,
      maybeWorkflowsModule,
      snapshot,
      maybeWorkers,
      maybeCompute,
      maybeRepositoryAccounts,
      maybeDependencies,
      maybeComments,
      proposals: extracted.proposals,
      maybeExtensions,
    };

    const generatedFiles = yield* Effect.try({
      try: () => generateConvexApp(spec),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const writtenPaths = new Set<string>();
    yield* Effect.try({
      try: () => {
        for (const file of generatedFiles) {
          const target = join(distDir, file.path);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, file.contents);
          writtenPaths.add(file.path);
        }
        const rootManifest = resolve(input.root, "package.json");
        if (existsSync(rootManifest)) {
          writeFileSync(join(distDir, "package.json"), readFileSync(rootManifest, "utf8"));
          writtenPaths.add("package.json");
        }
        if (Option.isSome(maybeExtensions)) {
          const sourceDir = resolve(input.root, maybeExtensions.value.directory);
          copyDirectoryFiles(sourceDir, join(distDir, "convex"), writtenPaths);
        }
        removeStaleGeneratedFiles(join(distDir, "convex"), writtenPaths);
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const installed = extracted.connectors.flatMap(({ mount, identity }) =>
      Option.match(Schema.decodeUnknownOption(ConnectorSystem)(identity), { onNone: () => [], onSome: ({ system }) => [{ mount, system }] }),
    );
    const workflows: ReadonlyArray<InstalledWorkflowSpec> = extracted.workflowEntries.map((entry) => ({
      name: entry.name,
      maybePackage:
        entry.packageName.trim() !== "" && entry.packageVersion.trim() !== ""
          ? Option.some({ name: entry.packageName, version: entry.packageVersion })
          : Option.none(),
    }));
    const maybeComputeLauncher: Option.Option<InstalledComputeLauncherSpec> = Option.flatMap(maybeCompute, (compute) =>
      compute.launcher
        ? Option.some({
            organization: extracted.name,
            mount: compute.mount,
            module: "computeLauncher",
            maybeWorkerScopedPool: compute.maybeWorkerScopedPool,
          })
        : Option.none(),
    );
    return { generated: true, outputDirectory: distDir, fileCount: writtenPaths.size, connectors: installed, workflows, maybeComputeLauncher };
  });
