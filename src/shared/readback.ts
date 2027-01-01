import { Equal, Option, Schema } from "effect";

/** Default Convex module exporting the organization's compute launcher (`computeLauncherFunctions`). */
export const COMPUTE_LAUNCHER_MODULE = "computeLauncher";

/** One connector mount the deploy expects to answer after pushing the organization. */
export interface ExpectedConnector {
  readonly mount: string;
  readonly system: string;
}

/** One workflow the deploy expects to be registered after pushing the organization, with its pinned package if declared. */
export interface ExpectedWorkflow {
  readonly name: string;
  readonly maybePackage: Option.Option<{ readonly name: string; readonly version: string }>;
}

/** The compute launcher installation the deploy expects to be active and scheduled after activation. */
export interface ExpectedComputeLauncher {
  readonly organization: string;
  readonly mount: string;
  readonly module: string;
  readonly maybeWorkerScopedPool: Option.Option<string>;
}

/** Summary returned after post-deploy readback confirms connectors, workflows, and (if installed) compute launcher. */
export interface PostDeployReadbackSummary {
  readonly connectors: number;
  readonly workflows: number;
  readonly computeLauncher: boolean;
}

/** One connector mount's read-back result from `connectors:readback`. */
export const ConnectorReadbackEntry = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    mount: Schema.String,
    system: Schema.String,
    types: Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String })),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    mount: Schema.String,
    system: Schema.String,
    reason: Schema.String,
  }),
]);
export type ConnectorReadbackEntry = typeof ConnectorReadbackEntry.Type;

/** What `workflows:workflow` answers for a registered workflow, keeping only the fields read-back checks. */
export const RegisteredWorkflowSummary = Schema.Struct({
  graph: Schema.Struct({ name: Schema.NonEmptyString }),
  version: Schema.NonEmptyString,
  package: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.NonEmptyString, version: Schema.NonEmptyString })),
});
export type RegisteredWorkflowSummary = typeof RegisteredWorkflowSummary.Type;

/** What `workflows:budgets` answers per workflow when verifying a legacy deploy that lists no workflows from `src/index.ts`. */
export const WorkflowBudgetEntry = Schema.Struct({
  workflow: Schema.NonEmptyString,
  budgets: Schema.OptionFromNullOr(Schema.Struct({ agents: Schema.Number, cpu: Schema.Number })),
});
export type WorkflowBudgetEntry = typeof WorkflowBudgetEntry.Type;

const WakeJobState = Schema.Literals(["pending", "inProgress", "success", "failed", "canceled", "unknown"]);

/** What `computeLauncher:readback` answers for an organization's compute launcher readiness. */
export const ComputeLauncherReadbackReportSchema = Schema.Struct({
  expected: Schema.Struct({
    organization: Schema.String,
    mount: Schema.String,
    module: Schema.String,
    workerScopedPool: Schema.OptionFromOptionalKey(Schema.String),
  }),
  preparation: Schema.Union([
    Schema.Struct({ status: Schema.Literal("missing") }),
    Schema.Struct({ status: Schema.Literal("multiple") }),
    Schema.Struct({
      status: Schema.Literal("present"),
      organization: Schema.String,
      mount: Schema.String,
      active: Schema.Boolean,
      workerScopedPool: Schema.OptionFromOptionalKey(Schema.String),
    }),
  ]),
  wake: Schema.Union([
    Schema.Struct({ status: Schema.Literal("missing") }),
    Schema.Struct({ status: Schema.Literal("multiple") }),
    Schema.Struct({ status: Schema.Literal("jobAbsent") }),
    Schema.Struct({
      status: Schema.Literal("scheduled"),
      nameMatches: Schema.Boolean,
      generationMatches: Schema.Boolean,
      state: WakeJobState,
    }),
  ]),
});
export type ComputeLauncherReadbackReport = typeof ComputeLauncherReadbackReportSchema.Type;

/**
 * Checks a `connectors:readback` report against the organization's expected mounts. Fails on any reported failure,
 * duplicate mount, missing expected mount, or system mismatch.
 */
export const verifyConnectorReadbackReport = (
  entries: ReadonlyArray<ConnectorReadbackEntry>,
  expected: ReadonlyArray<ExpectedConnector>,
): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const byMount = new Map<string, ConnectorReadbackEntry>();
  for (const entry of entries) {
    if (byMount.has(entry.mount)) {
      problems.push(`connector ${entry.mount}: reported more than once by connectors:readback`);
    } else {
      byMount.set(entry.mount, entry);
    }
    if (entry.status === "failed") {
      problems.push(`connector ${entry.mount} (${entry.system}): ${entry.reason}`);
    }
  }
  for (const { mount, system } of expected) {
    const maybeFound = Option.fromUndefinedOr(byMount.get(mount));
    if (Option.isNone(maybeFound)) {
      problems.push(`connector ${mount} (${system}): not reported by connectors:readback`);
    } else if (maybeFound.value.status === "ok" && maybeFound.value.system !== system) {
      problems.push(`connector ${mount}: expected system ${system}, got ${maybeFound.value.system}`);
    }
  }
  return problems;
};

/** Checks one workflow's `workflows:workflow` answer against its expected name and pinned package version (if declared). */
export const verifyWorkflowReadbackAnswer = (expected: ExpectedWorkflow, maybeRegistered: Option.Option<RegisteredWorkflowSummary>): Option.Option<string> => {
  if (Option.isNone(maybeRegistered)) {
    return Option.some(`workflow ${expected.name}: not registered`);
  }
  const registered = maybeRegistered.value;
  if (registered.graph.name !== expected.name) {
    return Option.some(`workflow ${expected.name}: registered graph name was ${registered.graph.name}`);
  }
  if (Option.isSome(expected.maybePackage)) {
    const pinned = expected.maybePackage.value;
    if (Option.isNone(registered.package)) {
      return Option.some(`workflow ${expected.name}: expected ${pinned.name}@${pinned.version}, but registration recorded no package`);
    }
    const actual = registered.package.value;
    if (actual.name !== pinned.name || actual.version !== pinned.version) {
      return Option.some(`workflow ${expected.name}: expected ${pinned.name}@${pinned.version}, got ${actual.name}@${actual.version}`);
    }
  }
  return Option.none();
};

/** Checks a `workflows:budgets` report, failing when any installed workflow is unregistered. */
export const verifyWorkflowBudgetsReport = (entries: ReadonlyArray<WorkflowBudgetEntry>): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  for (const entry of entries) {
    if (Option.isNone(entry.budgets)) {
      problems.push(`workflow ${entry.workflow}: not registered`);
    }
  }
  return problems;
};

const formatScopedPool = (maybePool: Option.Option<string>): string => Option.getOrElse(maybePool, () => "<none>");

/**
 * Checks a `computeLauncher:readback` report against the expected launcher installation.
 * Fails naming `computePreparation` when the single preparation row is missing, duplicated, inactive, or mismatched on
 * organization/mount/pool, and naming the recurring wake when `computeSchedules` or its scheduled `${module}:wake` job
 * is missing, duplicated, mismatched on name or generation, or not pending/inProgress.
 */
export const verifyComputeLauncherReadbackReport = (report: ComputeLauncherReadbackReport, expected: ExpectedComputeLauncher): ReadonlyArray<string> => {
  const problems: Array<string> = [];

  if (report.preparation.status === "missing") {
    problems.push("computePreparation row is missing");
  } else if (report.preparation.status === "multiple") {
    problems.push("computePreparation has more than one row");
  } else {
    if (!report.preparation.active) {
      problems.push("computePreparation is inactive (machine starts are still held)");
    }
    if (report.preparation.organization !== expected.organization) {
      problems.push(`computePreparation organization mismatch: expected ${expected.organization}, got ${report.preparation.organization}`);
    }
    if (report.preparation.mount !== expected.mount) {
      problems.push(`computePreparation mount mismatch: expected ${expected.mount}, got ${report.preparation.mount}`);
    }
    if (!Equal.equals(report.preparation.workerScopedPool, expected.maybeWorkerScopedPool)) {
      problems.push(
        `computePreparation workerScopedPool mismatch: expected ${formatScopedPool(expected.maybeWorkerScopedPool)}, got ${formatScopedPool(report.preparation.workerScopedPool)}`,
      );
    }
  }

  if (report.expected.module !== expected.module) {
    problems.push(`compute launcher recurring wake module mismatch: expected ${expected.module}, got ${report.expected.module}`);
  }
  if (report.wake.status === "missing") {
    problems.push(`compute launcher recurring wake (${expected.module}:wake) is missing from computeSchedules`);
  } else if (report.wake.status === "multiple") {
    problems.push(`compute launcher recurring wake (${expected.module}:wake) has more than one computeSchedules row`);
  } else if (report.wake.status === "jobAbsent") {
    problems.push(`compute launcher recurring wake (${expected.module}:wake) scheduled job record is absent`);
  } else {
    if (!report.wake.nameMatches) {
      problems.push(`compute launcher recurring wake scheduled job does not target ${expected.module}:wake`);
    }
    if (!report.wake.generationMatches) {
      problems.push(`compute launcher recurring wake (${expected.module}:wake) scheduled job does not match the current computeSchedules generation`);
    }
    if (report.wake.state !== "pending" && report.wake.state !== "inProgress") {
      problems.push(`compute launcher recurring wake (${expected.module}:wake) scheduled job is ${report.wake.state}, expected pending or inProgress`);
    }
  }

  return problems;
};
