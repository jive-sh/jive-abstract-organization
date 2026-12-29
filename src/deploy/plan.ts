import { Effect, Option, Record, Schema, SchemaIssue, pipe } from "effect";
import { BuildPlan, DeployPlan, UnifiedDeployPlan, type CicdConfig, type PipelineContext, type PlanOrdering, type RunsOn } from "jive-abstract-library";
import type { OrganizationManifest, PackageJson } from "./manifest";

export const BUILD_TARGET_ENV_VAR_NAME = "JIVE_BUILD_TARGET";
export const BASE_BUILD_TARGET = "base";
export const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";
export const PIPELINE_CONTEXT_ENV_VAR_NAME = "JIVE_PIPELINE_CONTEXT";

export const DEFAULT_RUNNER = "ubuntu-latest";
export const DEFAULT_DEPLOY_VERB = "Deploy to";
export const DEFAULT_DEPLOY_ENVIRONMENT = "Production";
export const MAIN_BRANCH = "main";

export const LEGACY_GET_CONFIG_MISSING_CICD_MESSAGE =
  "jive.cicd is missing from package.json — get-config is only for packages using legacy jive.cicd config; migrated packages use jive:cicd:build:plan instead";

const CicdProvider = Schema.Literals(["Github", "Gitlab"]);
const Repository = Schema.Struct({
  owner: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
});
const CicdEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("PULL_REQUEST"),
    id: Schema.NonEmptyString,
    destinationBranch: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("COMMIT"),
  }),
  Schema.Struct({
    type: Schema.Literal("DIRECT_WORKFLOW_RUN"),
  }),
]);

const PipelineContextSchema = Schema.Struct({
  provider: CicdProvider,
  repository: Repository,
  sourceBranch: Schema.NonEmptyString,
  sourceCommitSha: Schema.NonEmptyString,
  event: CicdEvent,
});

const formatSchemaError = SchemaIssue.makeFormatterDefault();

function dedupeSecrets(secrets: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const secret of secrets) {
    if (seen.has(secret)) continue;
    seen.add(secret);
    result.push(secret);
  }
  return result;
}

/** Validates `JIVE_BUILD_TARGET` for `build` and `audit`: unset, empty, and `"base"` are accepted; unknown targets fail loudly. */
export function validateBuildTarget(maybeTarget: Option.Option<string>): Effect.Effect<void, Error> {
  if (Option.isNone(maybeTarget)) return Effect.void;
  const target = maybeTarget.value.trim();
  if (target === "" || target === BASE_BUILD_TARGET) return Effect.void;
  return Effect.fail(new Error(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${target}". Expected "${BASE_BUILD_TARGET}".`));
}

/** Decodes an optional `JIVE_PIPELINE_CONTEXT` JSON string, failing cleanly when set to invalid JSON or an unexpected shape. */
export function decodeOptionalPipelineContext(maybeText: Option.Option<string>, command: string): Effect.Effect<Option.Option<PipelineContext>, Error> {
  const maybeNonEmpty = pipe(
    maybeText,
    Option.map((value) => value.trim()),
    Option.filter((value) => value !== ""),
  );
  if (Option.isNone(maybeNonEmpty)) return Effect.succeed(Option.none());
  return pipe(
    Schema.decodeUnknownEffect(Schema.fromJsonString(PipelineContextSchema), { onExcessProperty: "ignore" })(maybeNonEmpty.value),
    Effect.map((decoded): Option.Option<PipelineContext> => Option.some(decoded)),
    Effect.mapError((error) => new Error(`${PIPELINE_CONTEXT_ENV_VAR_NAME} for ${command} is malformed:\n${formatSchemaError(error.issue)}`)),
  );
}

/** Decodes a required `JIVE_PIPELINE_CONTEXT` JSON string for unified `deploy-plan`. */
export function decodePipelineContext(maybeText: Option.Option<string>, command: string): Effect.Effect<PipelineContext, Error> {
  return Effect.gen(function* () {
    const maybeContext = yield* decodeOptionalPipelineContext(maybeText, command);
    if (Option.isNone(maybeContext)) {
      return yield* Effect.fail(
        new Error(`${PIPELINE_CONTEXT_ENV_VAR_NAME} is not set — unified ${command} requires JIVE_PIPELINE_CONTEXT from Jive's pipeline`),
      );
    }
    return maybeContext.value;
  });
}

export function deployRunnerFor(maybeCicd: Option.Option<CicdConfig>): RunsOn {
  return Option.match(maybeCicd, {
    onNone: () => DEFAULT_RUNNER,
    onSome: (cicd) => cicd.runsOn,
  });
}

export function runsOnPullRequestsFor(maybeCicd: Option.Option<CicdConfig>): boolean {
  return Option.match(maybeCicd, {
    onNone: () => true,
    onSome: (cicd) => cicd.runsOnPullRequests,
  });
}

export function deployVerbFor(maybeCicd: Option.Option<CicdConfig>): string {
  return Option.match(maybeCicd, {
    onNone: () => DEFAULT_DEPLOY_VERB,
    onSome: (cicd) => cicd.deploy.verb,
  });
}

export function deployOrderingFor(maybeCicd: Option.Option<CicdConfig>): PlanOrdering {
  return Option.match(maybeCicd, {
    onNone: () => "sequential" as const,
    onSome: (cicd) => (cicd.deploy.sequentially ? "sequential" : "parallel"),
  });
}

/**
 * Selects the ordered list of deploy environments for `context`.
 *
 * When legacy `jive.cicd` is present, honors `jive.cicd.deploy.branches` and `jive.cicd.deploy.previews`.
 * When `jive.cicd` is omitted, deploys `"Production"` on `main` (`COMMIT` or `DIRECT_WORKFLOW_RUN`) and skips
 * pull requests and non-`main` branches.
 */
export function selectDeployEnvironments(maybeCicd: Option.Option<CicdConfig>, context: PipelineContext): ReadonlyArray<string> {
  if (Option.isSome(maybeCicd)) {
    const { branches, previews } = maybeCicd.value.deploy;
    if (context.event.type === "PULL_REQUEST") {
      return previews ? ["Preview"] : [];
    }
    const maybeBranchTargets = Record.get(branches, context.sourceBranch);
    if (Option.isSome(maybeBranchTargets)) {
      return maybeBranchTargets.value;
    }
    if (context.event.type === "DIRECT_WORKFLOW_RUN" && previews) {
      return ["Preview"];
    }
    return [];
  }

  if (context.sourceBranch === MAIN_BRANCH && (context.event.type === "COMMIT" || context.event.type === "DIRECT_WORKFLOW_RUN")) {
    return [DEFAULT_DEPLOY_ENVIRONMENT];
  }
  return [];
}

/**
 * The secrets a `deploy` task needs: every variable declared in `jive.organization.connect`, plus any
 * transitional `jive.cicd.requiredSecrets` when `jive.cicd` is still present. Build, audit, and assemble
 * (`deploy-plan`) require zero secrets because `deploy-plan` authenticates to `@jive-sh/server` via OIDC.
 */
export function requiredSecretsForDeployTask(manifest: OrganizationManifest): ReadonlyArray<string> {
  const cicdSecrets = Option.match(manifest.jive.cicd, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (cicd) => Option.getOrElse(Option.fromUndefinedOr(cicd.requiredSecrets), () => []),
  });
  const connectSecrets = manifest.jive.organization.connect.map(({ variable }) => variable);
  return dedupeSecrets([...cicdSecrets, ...connectSecrets]);
}

/**
 * Computes the plan-driven CI/CD `BuildPlan` for an organization package.
 * Build, audit, and assemble receive zero secrets; deploy-only secrets are declared per task in `UnifiedDeployPlan`.
 */
export function computeBuildPlan(input: { readonly packageJson: PackageJson; readonly maybeContext: Option.Option<PipelineContext> }): BuildPlan {
  const { packageJson, maybeContext } = input;
  const isPullRequest = Option.exists(maybeContext, (context) => context.event.type === "PULL_REQUEST");
  if (isPullRequest && !runsOnPullRequestsFor(packageJson.jive.cicd)) {
    return { tasks: [], ordering: "parallel" };
  }
  const runsOn = deployRunnerFor(packageJson.jive.cicd);
  return {
    tasks: [{ id: BASE_BUILD_TARGET, runsOn, requiredSecrets: [] }],
    ordering: "parallel",
    assemble: {
      runsOn,
      requiredSecrets: [],
    },
  };
}

export const encodeBuildPlan = (plan: BuildPlan): Effect.Effect<typeof BuildPlan.Encoded, Error> =>
  pipe(
    Schema.encodeUnknownEffect(BuildPlan, { onExcessProperty: "error" })(plan),
    Effect.mapError((error) => new Error(`build-plan produced an invalid build plan: ${formatSchemaError(error.issue)}`)),
  );

export const encodeDeployPlan = (plan: DeployPlan): Effect.Effect<typeof DeployPlan.Encoded, Error> =>
  pipe(
    Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })(plan),
    Effect.mapError((error) => new Error(`deploy-plan produced an invalid deploy plan: ${formatSchemaError(error.issue)}`)),
  );

export const encodeUnifiedDeployPlan = (plan: UnifiedDeployPlan): Effect.Effect<typeof UnifiedDeployPlan.Encoded, Error> =>
  pipe(
    Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(plan),
    Effect.mapError((error) => new Error(`deploy-plan produced an invalid unified deploy plan: ${formatSchemaError(error.issue)}`)),
  );
