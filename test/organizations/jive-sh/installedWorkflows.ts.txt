import type { Workflow } from "@jive-sh/workflow-platform";
import { Option } from "effect";
import { computeCheck, computeMountCheck } from "jive-agentic-workflow-compute-check/workflows";
import { commandDocMaintenance, commandDocMaintenanceHourly } from "jive-agentic-workflow-command-doc-maintenance/workflows";
import { withoutStyleJudge } from "jive-agentic-workflow-comment-answering";
import { commentAnswering } from "jive-agentic-workflow-comment-answering/workflows";
import { skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows";
import manifest from "../../package.json";

function fromInstalledPackage<Definition extends Pick<Workflow.WorkflowDefinition, "package">>(
  definition: Definition,
  name: keyof typeof manifest.dependencies,
  repository: string,
) {
  // The installed package pins identify older definitions built before provenance was emitted: those have no `package` at all.
  return {
    ...definition,
    package: Option.orElse(Option.flatten(Option.fromNullishOr(definition.package)), () =>
      Option.some({ name, version: manifest.dependencies[name], repository }),
    ),
  };
}

/**
 * The definitions of the workflows `installed.ts` names, each from its package's `<package>/workflows`, which loads every
 * step's code. Only the modules that run workflows import this list (`workflows.ts`, `workflowView.ts` and
 * `computeLauncher.ts`), never `convex.config.ts`, which installs the workflows' components by their names alone.
 * `workflows.ts` refuses definitions naming other workflows than `installed.ts` does. The compute check proves the
 * compute path: its step runs on a machine the platform starts. Comment answering answers the comments members leave on
 * the workflows' diagrams (`comments.ts`).
 */
export const workflows = [
  fromInstalledPackage(computeCheck, "jive-agentic-workflow-compute-check", "https://github.com/jive-sh/jive-agentic-workflow-compute-check"),
  // The manifest binds the worker pool. The proof stays idle without its filesystem.
  fromInstalledPackage(computeMountCheck, "jive-agentic-workflow-compute-check", "https://github.com/jive-sh/jive-agentic-workflow-compute-check"),
  // The original 0.4.0 definition carries its own worker provenance. No style classifier is bound here.
  withoutStyleJudge(commentAnswering.graph),
  {
    ...fromInstalledPackage(skillRefinement, "jive-agentic-workflow-skill-refinement", "https://github.com/jive-sh/jive-agentic-workflow-skill-refinement"),
    review: { step: "judge", revision: "draftAgain", approval: "winner", rejection: "noWinner", failure: "failed" },
  },
  fromInstalledPackage(
    commandDocMaintenance,
    "jive-agentic-workflow-command-doc-maintenance",
    "https://github.com/jive-sh/jive-agentic-workflow-command-doc-maintenance",
  ),
  fromInstalledPackage(
    commandDocMaintenanceHourly,
    "jive-agentic-workflow-command-doc-maintenance",
    "https://github.com/jive-sh/jive-agentic-workflow-command-doc-maintenance",
  ),
];
