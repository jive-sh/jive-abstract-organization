import { Effect, Option, Result, Schema } from "effect";
import { WORKFLOW_FUNCTIONS_MODULE } from "../shared/organization-workflows";
import {
  COMPUTE_LAUNCHER_MODULE,
  ComputeLauncherReadbackReportSchema,
  ConnectorReadbackEntry,
  RegisteredWorkflowSummary,
  WorkflowBudgetEntry,
  verifyComputeLauncherReadbackReport,
  verifyConnectorReadbackReport,
  verifyWorkflowBudgetsReport,
  verifyWorkflowReadbackAnswer,
  type ComputeLauncherReadbackReport,
  type ExpectedComputeLauncher,
  type ExpectedConnector,
  type ExpectedWorkflow,
  type PostDeployReadbackSummary,
} from "../shared/readback";

export {
  COMPUTE_LAUNCHER_MODULE,
  ComputeLauncherReadbackReportSchema,
  ConnectorReadbackEntry,
  RegisteredWorkflowSummary,
  WorkflowBudgetEntry,
  verifyComputeLauncherReadbackReport,
  verifyConnectorReadbackReport,
  verifyWorkflowBudgetsReport,
  verifyWorkflowReadbackAnswer,
  type ComputeLauncherReadbackReport,
  type ExpectedComputeLauncher,
  type ExpectedConnector,
  type ExpectedWorkflow,
  type PostDeployReadbackSummary,
};

/** What a connector component's `connection:types` answers on stdout. */
export const ProvidedTypesJson = Schema.fromJsonString(Schema.Array(Schema.Struct({ provider: Schema.String, type: Schema.String })));

/** What `connectors:readback` answers on stdout: one result per installed connector mount. */
export const ConnectorReadbackReport = Schema.fromJsonString(Schema.Array(ConnectorReadbackEntry));

/** What `workflows:workflow` answers on stdout: none when the workflow is not registered. */
export const WorkflowReadbackAnswer = Schema.fromJsonString(Schema.OptionFromNullOr(RegisteredWorkflowSummary));

/** What `workflows:budgets` answers on stdout: one entry per installed workflow, with `budgets: null` when unregistered. */
export const WorkflowBudgetsReport = Schema.fromJsonString(Schema.Array(WorkflowBudgetEntry));

/** What `computeLauncher:readback` answers on stdout as JSON. */
export const ComputeLauncherReadbackAnswer = Schema.fromJsonString(ComputeLauncherReadbackReportSchema);

export interface PostDeployReadbackInput {
  readonly runConvex: (args: ReadonlyArray<string>) => Effect.Effect<{ readonly stdout: string }, unknown>;
  readonly connectors: ReadonlyArray<ExpectedConnector>;
  readonly workflows: ReadonlyArray<ExpectedWorkflow>;
  readonly maybeComputeLauncher: Option.Option<ExpectedComputeLauncher>;
  readonly hasConnectorReadbackAction: boolean;
  readonly hasWorkflowModuleExports: boolean;
  readonly hasWorkflowQuery: boolean;
  readonly hasWorkflowBudgetsQuery: boolean;
  readonly hasComputeLauncherReadbackQuery: boolean;
}

/**
 * Reads back every connector mount, every workflow installed by the organization, and (for organizations with a compute
 * launcher) machine-start readiness after activation. Reads only zero-row `connection:types` queries, single-document
 * workflow registration rows, and one atomic `computeLauncher:readback` query (at most 1 row each from
 * `computePreparation`, `computeSchedules`, and `_scheduled_functions`), never tasks, step runs, launches, or grants.
 */
export const runPostDeployReadback = (input: PostDeployReadbackInput): Effect.Effect<PostDeployReadbackSummary, Error> =>
  Effect.gen(function* () {
    const problems: Array<string> = [];
    let verifiedConnectors = 0;
    let verifiedWorkflows = 0;
    let verifiedComputeLauncher = false;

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

    if (Option.isSome(input.maybeComputeLauncher) || input.hasComputeLauncherReadbackQuery) {
      const module = Option.match(input.maybeComputeLauncher, {
        onNone: () => COMPUTE_LAUNCHER_MODULE,
        onSome: (expected) => expected.module,
      });
      const queryName = `${module}:readback`;
      if (!input.hasComputeLauncherReadbackQuery) {
        problems.push(`Export ${queryName} as an internal Query before reading back compute launcher readiness.`);
      } else {
        const read = yield* Effect.result(input.runConvex(["run", queryName, "{}"]));
        if (Result.isFailure(read)) {
          problems.push(`${queryName} did not answer`);
        } else {
          const decoded = yield* Effect.result(Schema.decodeUnknownEffect(ComputeLauncherReadbackAnswer)(read.success.stdout.trim()));
          if (Result.isFailure(decoded)) {
            problems.push(`${queryName} returned an unreadable report`);
          } else {
            const expected: ExpectedComputeLauncher = Option.getOrElse(input.maybeComputeLauncher, () => ({
              organization: decoded.success.expected.organization,
              mount: decoded.success.expected.mount,
              module,
              maybeWorkerScopedPool: decoded.success.expected.workerScopedPool,
            }));
            const computeProblems = verifyComputeLauncherReadbackReport(decoded.success, expected);
            problems.push(...computeProblems);
            if (computeProblems.length === 0) verifiedComputeLauncher = true;
          }
        }
      }
    }

    if (problems.length > 0) {
      return yield* Effect.fail(new Error(`Post-deploy readback failed: ${problems.join("; ")}`));
    }
    return { connectors: verifiedConnectors, workflows: verifiedWorkflows, computeLauncher: verifiedComputeLauncher };
  });
