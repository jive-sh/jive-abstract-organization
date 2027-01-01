import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, FileSystem, Option, pipe, Result, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { findConvexScanProblems, formatConvexScanFindings } from "jive-abstract-backend-convex";
import { AuditPhaseTrigger, loadPackageJsonIn, TEST_FILE, type AuditLintExtension, type AuditPhase } from "jive-abstract-library";
import { GENERATED_DIST_DIRECTORY, hasDeclarativeEntrypoint, ORGANIZATION_ENTRYPOINT_PATH } from "../build/build-organization";
import { validateOrganizationDefinition } from "../shared/organization-definition";
import { runCommand } from "./command";
import { findDuplicateAbstracts, formatDuplicateAbstractFindings } from "./duplicate-abstracts";
import { DEFAULT_LOCAL_DEPLOY_TEST_DEPS, LOCAL_DEPLOY_TEST_PATH, runLocalDeployTest } from "./local-deploy-test";
import { PackageJsonSchema } from "./manifest";

/** Legacy path where older organizations export `organizationDefinition` before migrating to `src/index.ts`. */
export const ORGANIZATION_DEFINITION_PATH = "src/convex/organizationDefinition.ts";

const CONVEX_SCAN_FILE = /\.(?:[cm]?ts|tsx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const SKIP_SCAN_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", "dist", "_generated", ".convex", "build", "coverage"]);

const isOrganizationSourceFile = (path: string): boolean => path === "package.json" || (path.startsWith("src/") && !TEST_FILE.test(path));
const isDependencyManifestFile = (path: string): boolean => path === "package.json" || path === "bun.lock";

const isLocalDeployTestInput = (path: string): boolean =>
  path === LOCAL_DEPLOY_TEST_PATH || path === "convex.json" || path.startsWith("convex/") || isOrganizationSourceFile(path);

const isConvexScanSourceFile = (path: string): boolean => {
  if (!CONVEX_SCAN_FILE.test(path) || DECLARATION_FILE.test(path)) return false;
  return !path.split(/[\\/]/).some((segment) => SKIP_SCAN_DIRS.has(segment));
};

const baseCommandEnv = (): Readonly<Record<string, string>> => ({
  PATH: Option.getOrElse(Option.fromUndefinedOr(process.env["PATH"]), () => ""),
  HOME: Option.getOrElse(Option.fromUndefinedOr(process.env["HOME"]), () => ""),
});

const INSPECT_SCRIPT = `
const url = process.argv[1];
const mod = await import(url);
const hasDefault = Object.hasOwn(mod, "default");
const hasNamed = Object.hasOwn(mod, "organizationDefinition");
if (!hasDefault && !hasNamed) {
  process.stdout.write(JSON.stringify({ missing: true }));
} else {
  const def = hasDefault ? mod.default : mod.organizationDefinition;
  const serialized = def && typeof def === "object" ? {
    _tag: def._tag,
    name: def.name,
    connectors: Array.isArray(def.connectors) ? def.connectors.map((c) => ({ mount: c?.mount })) : [],
    teams: Array.isArray(def.teams) ? def.teams.map((t) => ({
      name: t?.name,
      capabilities: Array.isArray(t?.capabilities) ? [...t.capabilities] : [],
      resourceGrants: Array.isArray(t?.resourceGrants) ? t.resourceGrants.map((g) => ({ connectorMount: g?.connectorMount })) : [],
    })) : [],
    teamNames: Array.isArray(def.teamNames) ? [...def.teamNames] : [],
    repositoryGrants: Array.isArray(def.repositoryGrants)
      ? def.repositoryGrants.map((r) => ({
          repositoryId: r?.repositoryId,
          scope: r?.scope,
          hasEnvironment: Boolean(r?.maybeEnvironment && r.maybeEnvironment._tag === "Some"),
          resourceGrants: Array.isArray(r?.resourceGrants) ? r.resourceGrants.map((g) => ({ connectorMount: g?.connectorMount })) : [],
        }))
      : [],
    workflowGrants: Array.isArray(def.workflowGrants)
      ? def.workflowGrants.map((w) => ({
          workflow: w?.workflow,
          resourceGrants: Array.isArray(w?.resourceGrants) ? w.resourceGrants.map((g) => ({ connectorMount: g?.connectorMount })) : [],
        }))
      : [],
    twoFactorRules: Array.isArray(def.twoFactorRules)
      ? def.twoFactorRules.map((r) => ({ connectorMount: r?.connectorMount, human: Boolean(r?.human), agent: Boolean(r?.agent) }))
      : [],
  } : def;
  process.stdout.write(JSON.stringify({ missing: false, definition: serialized }));
}
`;

const InspectOutput = Schema.Union([
  Schema.Struct({ missing: Schema.Literal(true) }),
  Schema.Struct({ missing: Schema.Literal(false), definition: Schema.Unknown }),
]);
const decodeInspectOutput = Schema.decodeUnknownOption(Schema.fromJsonString(InspectOutput));

/**
 * Validates an organization's exported `organizationDefinition` / default `createOrganization(...)` during
 * `jive-organization cicd audit`.
 *
 * Checks `src/index.ts` first (the declarative entrypoint), falling back to legacy `src/convex/organizationDefinition.ts`
 * when `src/index.ts` is absent. Succeeds with `{ validated: false }` only when neither file exists.
 */
export const auditOrganizationDefinition = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maybeExpectedName: Option.Option<string>;
}): Effect.Effect<{ readonly validated: boolean }, Error> =>
  Effect.gen(function* () {
    const entrypoint = resolve(input.root, ORGANIZATION_ENTRYPOINT_PATH);
    const legacy = resolve(input.root, ORGANIZATION_DEFINITION_PATH);
    const maybeTarget = existsSync(entrypoint)
      ? Option.some({ file: entrypoint, displayPath: ORGANIZATION_ENTRYPOINT_PATH })
      : existsSync(legacy)
        ? Option.some({ file: legacy, displayPath: ORGANIZATION_DEFINITION_PATH })
        : Option.none();
    if (Option.isNone(maybeTarget)) return { validated: false };
    const { file, displayPath } = maybeTarget.value;
    const url = pathToFileURL(file).href;
    const result = yield* runCommand({
      spawner: input.spawner,
      command: "bun",
      args: ["-e", INSPECT_SCRIPT, url],
      cwd: input.root,
      env: input.env,
      stdoutMayBeShown: false,
      maybeStdin: Option.none(),
    }).pipe(Effect.mapError((cause) => new Error(`Could not load ${displayPath}: ${cause.message}`)));
    const maybeParsed = decodeInspectOutput(result.stdout.trim());
    if (Option.isNone(maybeParsed)) {
      return yield* Effect.fail(new Error(`Could not read inspection output for ${displayPath}.`));
    }
    if (maybeParsed.value.missing) {
      return yield* Effect.fail(new Error(`${displayPath} must export \`organizationDefinition\` created with \`createOrganization(...)\`.`));
    }
    const problems = validateOrganizationDefinition(maybeParsed.value.definition, input.maybeExpectedName);
    if (problems.length > 0) {
      return yield* Effect.fail(new Error(`Invalid organizationDefinition in ${displayPath}: ${problems.join("; ")}`));
    }
    return { validated: true };
  });

/**
 * Reusable `AuditPhase` that fails an organization's audit when `bun.lock` or `node_modules` ships multiple copies
 * of any Jive abstract package (`jive-abstract-*` or `@jive-sh/abstract-*`).
 *
 * Runs on full audits and on scoped audits whenever `package.json` or `bun.lock` changed.
 */
export const duplicateAbstractsAuditPhase: AuditPhase = {
  id: "duplicate-abstracts",
  timingStep: "audit:duplicate-abstracts",
  trigger: AuditPhaseTrigger.OnChangedFiles({ match: isDependencyManifestFile }),
  run: ({ context }) =>
    Effect.gen(function* () {
      const checked = findDuplicateAbstracts(context.rootDir);
      if (Result.isFailure(checked)) {
        return yield* Effect.fail(checked.failure.message);
      }
      if (checked.success.length > 0) {
        return yield* Effect.fail(formatDuplicateAbstractFindings(checked.success));
      }
    }),
};

/**
 * Reusable `AuditPhase` that validates an organization's exported `organizationDefinition` (in `src/index.ts` or
 * legacy `src/convex/organizationDefinition.ts`) against `jive.organization.name` whenever `package.json` or non-test
 * `src/` files are affected (or on a full audit).
 */
export const organizationDefinitionAuditPhase: AuditPhase<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem> = {
  id: "organization-definition",
  timingStep: "audit:organization-definition",
  trigger: AuditPhaseTrigger.OnAffectedFiles({ match: isOrganizationSourceFile }),
  run: ({ context }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const manifest = yield* loadPackageJsonIn({ rootDir: context.rootDir, schema: PackageJsonSchema });
      yield* pipe(
        auditOrganizationDefinition({ spawner, root: context.rootDir, env: baseCommandEnv(), maybeExpectedName: Option.some(manifest.jive.organization.name) }),
        Effect.mapError((error) => error.message),
      );
    }),
};

/**
 * Reusable `AuditPhase` that type-checks the generated Convex backend (`dist/convex/tsconfig.json`) for declarative
 * organizations (`src/index.ts`) without re-running `buildOrganization`.
 *
 * Requires `jive-organization cicd build` to have generated `dist/convex/tsconfig.json` first, failing with an
 * actionable message if it is missing. Skips on legacy (`src/convex/`) organizations and on scoped audits where
 * neither `package.json` nor non-test `src/` files are affected.
 */
export const generatedConvexTypecheckPhase: AuditPhase<ChildProcessSpawner.ChildProcessSpawner> = {
  id: "generated-convex-typecheck",
  timingStep: "audit:generated-convex-typecheck",
  trigger: AuditPhaseTrigger.OnAffectedFiles({ match: isOrganizationSourceFile }),
  run: ({ context }) =>
    Effect.gen(function* () {
      if (!hasDeclarativeEntrypoint(context.rootDir)) return;
      const generatedTsconfig = resolve(context.rootDir, GENERATED_DIST_DIRECTORY, "convex", "tsconfig.json");
      if (!existsSync(generatedTsconfig)) {
        return yield* Effect.fail("dist/convex/tsconfig.json is missing: run `bun run jive:cicd:build` first");
      }
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* runCommand({
        spawner,
        command: resolve(context.rootDir, "node_modules", ".bin", "tsc"),
        args: ["--noEmit", "-p", generatedTsconfig],
        cwd: context.rootDir,
        env: baseCommandEnv(),
        stdoutMayBeShown: true,
        maybeStdin: Option.none(),
      }).pipe(Effect.mapError((cause) => `Generated Convex app failed type-checking:\n${cause.message}`));
    }),
};

/**
 * Reusable `AuditPhase` that starts a fresh local Convex backend on `127.0.0.1`, runs `test/deploy.local.ts`
 * against it, and stops the backend cleanly (even on failure).
 *
 * Skips when `test/deploy.local.ts` is absent or on scoped audits where no organization source, Convex config, or
 * deploy-test files are affected.
 */
export const localDeployTestAuditPhase: AuditPhase<ChildProcessSpawner.ChildProcessSpawner> = {
  id: "local-deploy-test",
  timingStep: "audit:local-deploy-test",
  trigger: AuditPhaseTrigger.OnAffectedFiles({ match: isLocalDeployTestInput }),
  run: ({ context }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* pipe(
        runLocalDeployTest({ spawner, root: context.rootDir, env: baseCommandEnv(), deps: DEFAULT_LOCAL_DEPLOY_TEST_DEPS }),
        Effect.asVoid,
        Effect.mapError((error) => error.message),
      );
    }),
};

/**
 * Reusable `AuditLintExtension` that enforces Convex query scan rules (`no-convex-full-table-scan`,
 * `no-convex-unbounded-read`) scoped via `AuditContext`: inspects generated `dist/convex/` for declarative
 * organizations (without re-building) and affected TypeScript files for legacy (`src/convex/`) organizations.
 */
export const convexScansLintExtension: AuditLintExtension = {
  id: "convex-scans",
  timingStep: "audit:lint-scans",
  match: isConvexScanSourceFile,
  run: ({ context, maybeFiles }) =>
    Effect.gen(function* () {
      const declarative = hasDeclarativeEntrypoint(context.rootDir);
      const scanRoot = declarative ? resolve(context.rootDir, GENERATED_DIST_DIRECTORY) : context.rootDir;
      if (declarative && !existsSync(resolve(scanRoot, "convex"))) {
        yield* Effect.logInfo("Skipping Convex query scan rules on dist/convex: run `bun run jive:cicd:build` first");
        return;
      }
      yield* Effect.logInfo("Running Convex query scan rules (no-convex-full-table-scan, no-convex-unbounded-read)");
      const findings = findConvexScanProblems({ rootDir: scanRoot, maybeFiles: declarative ? Option.none() : maybeFiles });
      if (findings.length > 0) {
        return yield* Effect.fail(`Convex query scan rules failed:\n${formatConvexScanFindings(findings)}`);
      }
      yield* Effect.logInfo("0 Convex query scan problem(s)");
    }),
};
