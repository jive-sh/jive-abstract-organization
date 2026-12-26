import type { FunctionReturnType } from "convex/server";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { Array, Option, Order } from "effect";
import { findGroup, resourcesOfStep, type WorkflowDeclarations } from "./declarations";
import type { EndedResourceUse, Reads } from "./resources";

/** One place the organization records uses of its workflows' resources; `findLatest` is its most recent ended use of one. */
export interface ResourceUseRecords {
  findLatest(ctx: Reads, input: { readonly workflow: string; readonly resource: string }): Promise<Option.Option<EndedResourceUse>>;
}

/** How many of a step's newest runs are read for its latest ended one; runs still under way come first. */
const STEP_RUNS_READ = 10;

/** The use that ended last. Of two that ended together, the first given. */
export const findNewest = (uses: ReadonlyArray<EndedResourceUse>): Option.Option<EndedResourceUse> =>
  Array.head(Array.sortWith(uses, ({ at }) => -at, Order.Number));

type RecentRuns = FunctionReturnType<ComponentApi["steps"]["recentRuns"]>;
const useOf = (step: string, run: RecentRuns[number]): Option.Option<EndedResourceUse> =>
  Option.map(
    Option.filter(Option.fromUndefinedOr(run.endedAt), () => run.status !== "running"),
    (at) =>
      run.status === "ended"
        ? { status: "worked", at, step, endState: Option.getOrElse(Option.fromUndefinedOr(run.endState), () => "unknown") }
        : { status: "failed", at, by: "step", name: step, reason: Option.getOrElse(Option.fromUndefinedOr(run.error), () => "unknown") },
  );

/** The workflows' own record of uses: the newest ended run of each step whose access names the resource. */
export class StepRunUses implements ResourceUseRecords {
  /** One requirements read shares each step's bounded history across all of its resources. */
  private readonly recent = new Map<string, RecentRuns>();

  constructor(private readonly declarations: WorkflowDeclarations) {}

  private async recentRuns(ctx: Reads, component: ComponentApi, workflow: string, step: string): Promise<RecentRuns> {
    const maybeKnown = Option.fromUndefinedOr(this.recent.get(step));
    if (Option.isSome(maybeKnown)) return maybeKnown.value;
    const runs = await ctx.runQuery(component.steps.recentRuns, { workflow, step, limit: STEP_RUNS_READ });
    this.recent.set(step, runs);
    return runs;
  }

  async findLatest(ctx: Reads, { workflow, resource }: { readonly workflow: string; readonly resource: string }): Promise<Option.Option<EndedResourceUse>> {
    const maybeInstalled = this.declarations.findInstalled(workflow);
    if (Option.isNone(maybeInstalled)) return Option.none();
    const {
      component,
      definition: { graph },
    } = maybeInstalled.value;
    const uses: Array<EndedResourceUse> = [];
    for (const step of graph.steps.filter((one) => resourcesOfStep(one).includes(resource))) {
      // A run that chose among models used only the one it chose.
      const isAlternative = Option.exists(findGroup(graph, step), ({ choices }) => choices.some((choice) => choice.resource === resource));
      const runs = (await this.recentRuns(ctx, component, workflow, step.id)).filter(
        ({ modelChoice }) => !isAlternative || Option.exists(Option.fromUndefinedOr(modelChoice), (choice) => choice.resource === resource),
      );
      uses.push(...Array.fromOption(Array.head(Array.getSomes(runs.map((run) => useOf(step.id, run))))));
    }
    return findNewest(uses);
  }
}
