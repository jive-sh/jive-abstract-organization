import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { Array as Arr, Effect, Equivalence, Option, Result, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { runCommand } from "../deploy/command";
import { embeddedScript } from "../shared/embedded-script";
import * as inspectWorkflows from "./inspect-workflows" with { type: "text" };

/**
 * Where an organization may keep its finished workflow definitions, exported as `workflows`. `src/index.ts` passes that
 * list to `createOrganization`, and the generated `installedWorkflows` module imports it, so a definition the
 * organization changes in code (an event mapper, a review, another graph) runs as written.
 */
export const ORGANIZATION_WORKFLOWS_PATH = "src/workflows.ts";

/** How `dist/convex/installedWorkflows.ts` imports `src/workflows.ts`. */
export const ORGANIZATION_WORKFLOWS_IMPORT = "../../src/workflows";

/** Whether the organization keeps its workflow list in `src/workflows.ts`. */
export const hasOrganizationWorkflowsModule = (root: string): boolean => existsSync(resolve(root, ORGANIZATION_WORKFLOWS_PATH));

/** inspect-workflows.ts, which reads what `src/workflows.ts` exports and whether it bundles for Convex. */
const INSPECT_SCRIPT = embeddedScript(inspectWorkflows);

const InspectOutput = Schema.Struct({
  names: Schema.Union([
    Schema.Struct({ present: Schema.Literal(false) }),
    Schema.Struct({ present: Schema.Literal(true), value: Schema.Array(Schema.String) }),
  ]),
  nodeOnlyImports: Schema.Array(Schema.Struct({ importer: Schema.String, path: Schema.String })),
  bundleErrors: Schema.Array(Schema.String),
});
type InspectOutput = typeof InspectOutput.Type;
const decodeInspectOutput = Schema.decodeUnknownResult(Schema.fromJsonString(InspectOutput));

const sameNamesInOrder = Arr.makeEquivalence(Equivalence.String);

const listed = (names: ReadonlyArray<string>): string => `[${names.join(", ")}]`;

/**
 * Every reason the build refuses `src/workflows.ts`, in plain words: its list differs from the workflows `src/index.ts`
 * declares (names or order), or it pulls Node-only code into the Convex bundle (naming each import), or it does not
 * bundle for Convex at all.
 */
export const organizationWorkflowsProblems = (input: {
  readonly root: string;
  readonly declaredNames: ReadonlyArray<string>;
  readonly inspected: InspectOutput;
}): ReadonlyArray<string> => {
  const { names, nodeOnlyImports, bundleErrors } = input.inspected;
  const problems: Array<string> = [];
  if (!names.present) {
    problems.push(`${ORGANIZATION_WORKFLOWS_PATH} must export \`workflows\`, the list src/index.ts passes to createOrganization.`);
  } else if (!sameNamesInOrder(names.value, input.declaredNames)) {
    problems.push(
      `${ORGANIZATION_WORKFLOWS_PATH} exports the workflows ${listed(names.value)}, but src/index.ts declares ${listed(input.declaredNames)}: pass the list ${ORGANIZATION_WORKFLOWS_PATH} exports to createOrganization, in the same order.`,
    );
  }
  for (const { importer, path } of nodeOnlyImports) {
    problems.push(
      `${ORGANIZATION_WORKFLOWS_PATH} pulls Node-only code into the Convex bundle: ${relative(input.root, importer)} imports ${JSON.stringify(path)}. Import each workflow from its package's Convex-safe \`/workflows\` entry.`,
    );
  }
  if (nodeOnlyImports.length === 0 && bundleErrors.length > 0) {
    problems.push(`${ORGANIZATION_WORKFLOWS_PATH} does not bundle for Convex:\n${bundleErrors.join("\n")}`);
  }
  return problems;
};

/** Loads and bundles `src/workflows.ts` in its own Bun process, failing the build with every problem it has. */
export const checkOrganizationWorkflows = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly declaredNames: ReadonlyArray<string>;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const result = yield* runCommand({
      spawner: input.spawner,
      command: "bun",
      args: ["-e", INSPECT_SCRIPT, resolve(input.root, ORGANIZATION_WORKFLOWS_PATH)],
      cwd: input.root,
      env: input.env,
      stdoutMayBeShown: false,
      maybeStdin: Option.none(),
    }).pipe(Effect.mapError((cause) => new Error(`Could not load ${ORGANIZATION_WORKFLOWS_PATH}: ${cause.message}`)));
    const decoded = decodeInspectOutput(result.stdout.trim());
    if (Result.isFailure(decoded)) {
      return yield* Effect.fail(new Error(`Could not read what ${ORGANIZATION_WORKFLOWS_PATH} exports: ${String(decoded.failure)}`));
    }
    const problems = organizationWorkflowsProblems({ root: input.root, declaredNames: input.declaredNames, inspected: decoded.success });
    if (problems.length > 0) {
      return yield* Effect.fail(new Error(problems.join("\n")));
    }
  });
