import type { ResourceDeclaration, WorkflowGraph } from "@jive-sh/workflow-platform";
import { Array, Option, Record } from "effect";
import type { InstalledWorkflow } from "./installed";
import { deviceResources, groupsOf, type Group, type WorkerModelResources } from "./model-offers";

type Step = WorkflowGraph["steps"][number];

/** The resources a step's access lists. */
export const resourcesOfStep = ({ access }: Step): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.flatMap(Option.fromUndefinedOr(access), ({ resources }) => Option.fromUndefinedOr(resources)),
    () => [],
  );

/** What may be done with a declared resource. A declaration that says nothing permits nothing. */
export const permissionsOf = ({ permissions }: ResourceDeclaration): ReadonlyArray<string> => Option.getOrElse(Option.fromUndefinedOr(permissions), () => []);

/** The models a step's agent may take one of: none for a step that names no group, or one its workflow doesn't declare. */
export const findGroup = (graph: WorkflowGraph, { modelGroup }: Step): Option.Option<Group> =>
  Option.flatMap(Option.fromUndefinedOr(modelGroup), (name) => Record.get(groupsOf(graph), name));

/** What the organization's installed workflows declare: their steps, the resources they depend on and the models they may use. */
export class WorkflowDeclarations {
  constructor(
    private readonly byName: ReadonlyMap<string, InstalledWorkflow>,
    /** The model resources each workflow's own workers provide, by the workflow's name. No connector is asked for these. */
    private readonly workerModelResources: WorkerModelResources,
  ) {}

  get names(): Iterable<string> {
    return this.byName.keys();
  }

  findInstalled(workflow: string): Option.Option<InstalledWorkflow> {
    return Option.fromUndefinedOr(this.byName.get(workflow));
  }

  findGraph(workflow: string): Option.Option<WorkflowGraph> {
    return Option.map(this.findInstalled(workflow), ({ definition }) => definition.graph);
  }

  /** Each resource a workflow depends on, by its name: nothing for a workflow that isn't installed. */
  resourcesOf(workflow: string): Readonly<Record<string, ResourceDeclaration>> {
    return Option.getOrElse(
      Option.flatMap(this.findGraph(workflow), ({ resources }) => Option.fromUndefinedOr(resources)),
      () => ({}),
    );
  }

  findResource(workflow: string, resource: string): Option.Option<ResourceDeclaration> {
    return Record.get(this.resourcesOf(workflow), resource);
  }

  findStep(workflow: string, step: string): Option.Option<Step> {
    return Option.flatMap(this.findGraph(workflow), ({ steps }) => Array.findFirst(steps, ({ id }) => id === step));
  }

  /** The resources of a workflow's models that its own workers provide, of those its groups name. */
  workerResources(workflow: string): ReadonlyArray<string> {
    const named = new Set(
      Option.getOrElse(
        Option.map(this.findGraph(workflow), (graph) => Object.values(groupsOf(graph)).flatMap(({ choices }) => choices.map(({ resource }) => resource))),
        () => [],
      ),
    );
    return deviceResources(this.workerModelResources, workflow).filter((resource) => named.has(resource));
  }
}
