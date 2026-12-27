import { generativeResourceNames, type BoundResource } from "@jive-sh/workflow-platform";
import { makeFunctionReference, type GenericActionCtx } from "convex/server";
import { v, type Infer, type ObjectType } from "convex/values";
import { Equal, Option, Predicate, Record } from "effect";
import { resourceFunctionOf } from "../connectors/resource-function";
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows";
import { findGroup, permissionsOf } from "./declarations";
import type { Installation, WorkflowModel } from "./installation";
import { isClassifier, isGeneration } from "./models";
import type { ResourceOfRun } from "./organization-resources";
import { findBoundArguments } from "./resource-call";
import { workflowHolder, type Reads } from "./resources";

const asked = v.object({ workflow: v.string(), step: v.string(), resource: v.string(), run: v.optional(v.string()), generation: v.optional(v.boolean()) });
export const resourceOfRunArguments = asked.fields;
export const callResourceArguments = {
  workflow: v.string(),
  step: v.string(),
  run: v.optional(v.string()),
  resource: v.string(),
  module: v.string(),
  function: v.string(),
  args: v.optional(v.any()),
};
type Calling = ObjectType<typeof callResourceArguments>;

type Bound = Extract<ResourceOfRun, { readonly status: "bound" }>;
type Refused = Extract<ResourceOfRun, { readonly status: "refused" }>;
/** What a run may call, with the instance of the model it took, and which model that is where its step names it. */
type ResourceOfTaken =
  | Refused
  | Bound
  | (Bound & { readonly modelInstance: string })
  | (Bound & { readonly model: string })
  | (Bound & { readonly model: string; readonly modelInstance: string });

const refused = (reason: string): Refused => ({ status: "refused", reason });

/** The run lookup `callResource` reads its binding through, exported from the app's `workflows` module. */
const resourceOfRun = makeFunctionReference<"query", Infer<typeof asked>, ResourceOfTaken>(`${WORKFLOW_FUNCTIONS_MODULE}:resourceOfRun`);

/** What a run of a step reaches one of the step's resources on, or why it may not (`workflowFunctions`' `resourceOfRun`). */
export const runResourceReader = ({ installed, declarations, resources, models }: Installation) => {
  const readRun = async (ctx: Reads, workflow: string, run: string) =>
    Option.fromNullOr(await ctx.runQuery(installed(workflow).component.worker.runOf, { run }));

  /** A resource that is no model of the step's: any live run of the step may call it, but a model by none that didn't take it. */
  const ofOrdinary = async (ctx: Reads, args: Infer<typeof asked>, resolved: Bound): Promise<ResourceOfTaken> => {
    const { workflow, step } = args;
    if (Option.contains(Option.fromUndefinedOr(args.generation), true) || isGeneration(resolved.bound))
      return refused("inference requires the run's selected model resource");
    const maybeId = Option.fromUndefinedOr(args.run);
    if (Option.isNone(maybeId)) return refused("resource calls require a running step");
    const isOwn = Option.exists(
      await readRun(ctx, workflow, maybeId.value),
      (active) =>
        active.status === "running" &&
        active.workflow === workflow &&
        active.step === step &&
        !(isClassifier(resolved.bound) && Option.isSome(Option.fromUndefinedOr(active.modelChoice))),
    );
    return isOwn ? resolved : refused("the resource call does not belong to the current run");
  };

  return async (ctx: Reads, args: Infer<typeof asked>): Promise<ResourceOfTaken> => {
    const { workflow, step, resource } = args;
    const resolved = await resources.ofRun(ctx, { workflow, step, resource });
    if (resolved.status === "refused") return resolved;
    const { bound } = resolved;
    const { graph } = installed(workflow).definition;
    const maybeStep = declarations.findStep(workflow, step);
    const namesGroup = Option.exists(maybeStep, (one) => Option.isSome(Option.fromUndefinedOr(one.modelGroup)));
    const isCandidate = Option.exists(maybeStep, (one) => generativeResourceNames(graph, one).includes(resource));
    const maybeId = Option.fromUndefinedOr(args.run);
    const maybeClaim = Option.filter(
      Option.isSome(maybeId) ? await models.findModelOfRun(ctx, workflow, maybeId.value) : Option.none(),
      (claim) => claim.resource === resource,
    );
    if (!isCandidate && Option.isNone(maybeClaim) && !(isClassifier(bound) && namesGroup)) return ofOrdinary(ctx, args, resolved);

    if (Option.isNone(maybeId)) return refused("this inference resource requires a running step's model selection");
    const maybeRun = Option.filter(await readRun(ctx, workflow, maybeId.value), (run) => run.status === "running" && run.step === step);
    if (Option.isNone(maybeRun)) return refused("the inference resource requires a live run of this step");
    if (Option.isNone(maybeClaim)) return refused("the run did not take this inference resource");
    const [run, claim] = [maybeRun.value, maybeClaim.value];
    const isSame = (name: keyof BoundResource): boolean => Equal.equals(Option.fromUndefinedOr(bound[name]), Option.fromUndefinedOr(claim.binding[name]));
    if (!(isSame("connection") && isSame("instance") && isSame("provider") && isSame("type") && isSame("immutableId"))) {
      return refused("the inference resource binding changed after the run took it");
    }
    const maybeModel = Option.fromUndefinedOr(claim.model);
    const maybeTaken = Option.fromUndefinedOr(run.modelChoice);
    if (!namesGroup && Option.isNone(maybeModel) && Option.isNone(maybeTaken)) return { ...resolved, modelInstance: bound.instance };
    const maybeChoice = Option.filter(
      maybeTaken,
      (choice) => run.workflow === workflow && choice.resource === claim.resource && Option.contains(maybeModel, choice.model),
    );
    const maybeAllowed = Option.all({ choice: maybeChoice, group: Option.flatMap(maybeStep, (one) => findGroup(graph, one)) });
    if (Option.isNone(maybeAllowed) || !(await models.stillAvailable(ctx, workflow, maybeAllowed.value.group, maybeAllowed.value.choice, bound))) {
      return refused("the claimed model is no longer authorized or available");
    }
    const { model } = maybeAllowed.value.choice;
    return isClassifier(bound) ? { ...resolved, model } : { ...resolved, model, modelInstance: bound.instance };
  };
};

/** A step reads the one filesystem it is bound to, and calls no other function of a compute connector. */
const mayReachCompute = ({ type, instance }: BoundResource, call: Calling): boolean =>
  type === "filesystem" &&
  call.module === "filesystems" &&
  call.function === "get" &&
  !(Predicate.hasProperty(call.args, "id") && Option.exists(Option.fromUndefinedOr(call.args.id), (id) => id !== instance));

/** Calls one resource function of the connector a run's resource is bound to (`workflowFunctions`' `callResource`). */
export const runResourceCaller =
  ({ organization, components, inventory, declarations }: Installation) =>
  async (ctx: Pick<GenericActionCtx<WorkflowModel>, "runQuery" | "runAction">, call: Calling): Promise<unknown> => {
    const { workflow, step, resource, module, function: operation } = call;
    const isGenerating = module === "inference" && operation === "generate";
    const run = await ctx.runQuery(resourceOfRun, {
      workflow,
      step,
      resource,
      ...(isGenerating ? { generation: true } : {}),
      ...Record.getSomes({ run: Option.fromUndefinedOr(call.run) }),
    });
    if (run.status === "refused") return run;
    const { bound } = run;
    if (bound.provider === "compute" && !mayReachCompute(bound, call)) return refused("A step can read only its bound filesystem.");
    const target = await resourceFunctionOf({
      findAddress: () => Promise.resolve(inventory.findAddress(bound.connection)),
      components,
      module,
      function: operation,
      args: call.args,
    });
    if (target.status === "refused") return target;
    const maybeDeclared = Option.filter(
      declarations.findResource(workflow, resource),
      ({ provider, type }) => provider === bound.provider && type === bound.type,
    );
    if (Option.isNone(maybeDeclared)) return refused("The resource declaration changed.");
    const maybeOwn = findBoundArguments({
      binding: bound,
      permissions: permissionsOf(maybeDeclared.value),
      module,
      operation,
      args: target.args,
      maybeModelInstance: "modelInstance" in run ? Option.some(run.modelInstance) : Option.none(),
      maybeModel: "model" in run ? Option.some(run.model) : Option.none(),
    });
    if (Option.isNone(maybeOwn)) return refused("The requested operation is outside this resource binding.");
    return await ctx.runAction(target.reference, {
      ...maybeOwn.value,
      connection: target.address.componentConnection,
      caller: { holder: workflowHolder(workflow), organization },
    });
  };
