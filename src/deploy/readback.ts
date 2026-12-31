import { Effect, Option, Result, Schema } from "effect";
import { WORKFLOW_FUNCTIONS_MODULE } from "../shared/organization-workflows";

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

/** What a connector component's `connection:types` answers on stdout. */
export const ProvidedTypesJson = Schema.fromJsonString(Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String })));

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

/** What `connectors:readback` answers on stdout: one result per installed connector mount. */
export const ConnectorReadbackReport = Schema.fromJsonString(Schema.Array(ConnectorReadbackEntry));

/** What `workflows:workflow` answers for a registered workflow, keeping only the fields read-back checks. */
export const RegisteredWorkflowSummary = Schema.Struct({
  graph: Schema.Struct({ name: Schema.NonEmptyString }),
  version: Schema.NonEmptyString,
  package: Schema.OptionFromOptionalKey(Schema.Struct({ name: Schema.NonEmptyString, version: Schema.NonEmptyString })),
});
export type RegisteredWorkflowSummary = typeof RegisteredWorkflowSummary.Type;

/** What `workflows:workflow` answers on stdout: none when the workflow is not registered. */
export const WorkflowReadbackAnswer = Schema.fromJsonString(Schema.OptionFromNullOr(RegisteredWorkflowSummary));

/** What `workflows:budgets` answers per workflow when verifying a legacy deploy that lists no workflows from `src/index.ts`. */
export const WorkflowBudgetEntry = Schema.Struct({
  workflow: Schema.NonEmptyString,
  budgets: Schema.OptionFromNullOr(Schema.Struct({ agents: Schema.Number, cpu: Schema.Number })),
});
export type WorkflowBudgetEntry = typeof WorkflowBudgetEntry.Type;

/** What `workflows:budgets` answers on stdout: one entry per installed workflow, with `budgets: null` when unregistered. */
export const WorkflowBudgetsReport = Schema.fromJsonString(Schema.Array(WorkflowBudgetEntry));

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

export interface PostDeployReadbackInput {
  readonly runConvex: (args: ReadonlyArray<string>) => Effect.Effect<{ readonly stdout: string }, unknown>;
  readonly connectors: ReadonlyArray<ExpectedConnector>;
  readonly workflows: ReadonlyArray<ExpectedWorkflow>;
  readonly hasConnectorReadbackAction: boolean;
  readonly hasWorkflowModuleExports: boolean;
  readonly hasWorkflowQuery: boolean;
  readonly hasWorkflowBudgetsQuery: boolean;
}

export interface PostDeployReadbackSummary {
  readonly connectors: number;
  readonly workflows: number;
}

/**
 * Reads back every connector mount and every workflow installed by the organization after registration.
 * Reads only zero-row `connection:types` queries (via `connectors:readback` or per-component fallback) and
 * single-document workflow registration rows (`workflows:workflow`, or `workflows:budgets` for legacy organizations
 * without `src/index.ts`), never tasks, step runs, or grants.
 */
export const runPostDeployReadback = (input: PostDeployReadbackInput): Effect.Effect<PostDeployReadbackSummary, Error> =>
  Effect.gen(function* () {
    const problems: Array<string> = [];
    let verifiedConnectors = 0;
    let verifiedWorkflows = 0;

    if (input.hasConnectorReadbackAction) {
      const read = yield* Effect.result(input.runConvex(["run", "connectors:readback", "{}"]));
      if (Result.isFailure(read)) {
        problems.push("connectors:readback did not answer");
      } else {
        const decoded = yield* Effect.result(Schema.decodeUnknownEffect(ConnectorReadbackReport)(read.success.stdout.trim()));
        if (Result.isFailure(decoded)) {
          problems.push("connectors:readback returned an unreadable report");
        } else {
          problems.push(...verifyConnectorReadbackReport(decoded.success, input.connectors));
          verifiedConnectors = Math.max(decoded.success.length, input.connectors.length);
        }
      }
    } else if (input.connectors.length > 0) {
      for (const { mount, system } of input.connectors) {
        const read = yield* Effect.result(input.runConvex(["run", "--component", mount, "connection:types", "{}"]));
        if (Result.isFailure(read)) {
          problems.push(`connector ${mount} (${system}): connection:types did not answer`);
          continue;
        }
        const decoded = yield* Effect.result(Schema.decodeUnknownEffect(ProvidedTypesJson)(read.success.stdout.trim()));
        if (Result.isFailure(decoded)) {
          problems.push(`connector ${mount} (${system}): connection:types returned an unreadable response`);
          continue;
        }
        verifiedConnectors += 1;
      }
    }

    if (input.workflows.length > 0) {
      if (input.hasWorkflowModuleExports && !input.hasWorkflowQuery) {
        problems.push(`Export ${WORKFLOW_FUNCTIONS_MODULE}:workflow as an internal Query before reading back installed workflows.`);
      } else {
        for (const expected of input.workflows) {
          const read = yield* Effect.result(input.runConvex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:workflow`, JSON.stringify({ workflow: expected.name })]));
          if (Result.isFailure(read)) {
            problems.push(`workflow ${expected.name}: did not answer`);
            continue;
          }
          const decoded = yield* Effect.result(Schema.decodeUnknownEffect(WorkflowReadbackAnswer)(read.success.stdout.trim()));
          if (Result.isFailure(decoded)) {
            problems.push(`workflow ${expected.name}: returned an unreadable registration`);
            continue;
          }
          const maybeProblem = verifyWorkflowReadbackAnswer(expected, decoded.success);
          if (Option.isSome(maybeProblem)) {
            problems.push(maybeProblem.value);
            continue;
          }
          verifiedWorkflows += 1;
        }
      }
    } else if (input.hasWorkflowBudgetsQuery) {
      const read = yield* Effect.result(input.runConvex(["run", `${WORKFLOW_FUNCTIONS_MODULE}:budgets`, "{}"]));
      if (Result.isFailure(read)) {
        problems.push(`${WORKFLOW_FUNCTIONS_MODULE}:budgets did not answer`);
      } else {
        const decoded = yield* Effect.result(Schema.decodeUnknownEffect(WorkflowBudgetsReport)(read.success.stdout.trim()));
        if (Result.isFailure(decoded)) {
          problems.push(`${WORKFLOW_FUNCTIONS_MODULE}:budgets returned an unreadable report`);
        } else {
          problems.push(...verifyWorkflowBudgetsReport(decoded.success));
          verifiedWorkflows = decoded.success.length;
        }
      }
    }

    if (problems.length > 0) {
      return yield* Effect.fail(new Error(`Post-deploy readback failed: ${problems.join("; ")}`));
    }
    return { connectors: verifiedConnectors, workflows: verifiedWorkflows };
  });
