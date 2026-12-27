import { computeTakeAllowed, generativeResourceNames, type WorkflowGraph } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import type { FunctionReturnType, GenericMutationCtx } from "convex/server";
import { compareValues, v, type ObjectType } from "convex/values";
import { Array, Equal, Option, Order, Record } from "effect";
import { findGroup, resourcesOfStep } from "./declarations";
import type { Installation, WorkflowModel } from "./installation";
import { findPackage, NOT_REGISTERED, type InstalledWorkflow } from "./installed";
import { modelReport, permittedOffers, type ModelReport } from "./model-offers";
import type { FreeModel } from "./models";
import { readSpendingLimit } from "./spending-limit";

export const takeArguments = {
  worker: v.string(),
  steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
  leaseMs: v.number(),
  modelPriority: v.optional(v.boolean()),
  modelGroups: v.optional(v.boolean()),
  modelReports: v.optional(v.array(modelReport)),
  managed: v.optional(v.boolean()),
};
type Taking = ObjectType<typeof takeArguments>;
type Offered = Taking["steps"][number];
type Context = GenericMutationCtx<WorkflowModel>;
type Taken = NonNullable<FunctionReturnType<ComponentApi["worker"]["take"]>>;

/** A device reading lasts at most one device access token lifetime. */
const MODEL_REPORT_TTL_MS = 3 * 60_000;

/** What a worker's machine said of itself, for each workflow it may take steps of. */
interface Reported {
  readonly reports: ReadonlyMap<string, ModelReport>;
  /** The graph each workflow is still registered with, for a worker of that older version. */
  readonly draining: ReadonlyMap<string, WorkflowGraph>;
}
/** A step the worker may be given a task of now, and the model it would use. */
interface Eligible {
  readonly offered: Offered;
  /** Only a task that is past the workflow's first step. */
  readonly drainOnly: boolean;
  readonly maybeModel: Option.Option<FreeModel>;
}
/** A workflow whose oldest waiting task the worker may take, and when that task entered its queue. */
interface Candidate {
  readonly workflow: InstalledWorkflow;
  readonly enteredAt: number;
  readonly steps: ReadonlyArray<Eligible>;
}

const isComputeDevice = (device: string): boolean => device.startsWith("compute:");
const choiceOf = ({ maybeModel }: Eligible) => Option.flatMap(maybeModel, ({ maybeChoice }) => maybeChoice);

/** Gives a worker the task that has waited longest in front of any of its steps (`workflowFunctions`' `take`). */
export const taskTaker = ({ organization, installed, declarations, resources, models }: Installation) => {
  /** A task may have waited across a deploy or rebind. A machine's launch is checked again before any queue or model claim. */
  const mayComputeTake = async (ctx: Context, { worker, steps }: Taking): Promise<boolean> => {
    const maybeName = Option.filter(
      Option.map(Array.head(steps), ({ workflow }) => workflow),
      (name) => name !== "",
    );
    if (Option.isNone(maybeName)) return false;
    const maybePreparation = Option.filter(
      Option.fromNullOr(await ctx.db.query("computePreparation").unique()),
      (one) => one.active && one.organization === organization,
    );
    if (Option.isNone(maybePreparation)) return false;
    const { component, definition } = installed(maybeName.value);
    const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: maybeName.value }));
    return computeTakeAllowed({
      db: ctx.db,
      device: worker,
      steps,
      definition,
      ...Record.getSomes({ workerScopedPool: Option.fromUndefinedOr(maybePreparation.value.workerScopedPool) }),
      ...Option.match(maybeRegistered, { onNone: () => NOT_REGISTERED, onSome: (registered) => ({ registered }) }),
      requirements: await resources.requirementsFor(ctx, maybeName.value),
    });
  };

  /** Keeps what the worker's machine reports of its own models, where it runs the version of the package that is registered. */
  const readReports = async (ctx: Context, args: Taking): Promise<Reported> => {
    const reports = new Map<string, ModelReport>();
    const draining = new Map<string, WorkflowGraph>();
    const mayOffer = Option.contains(Option.fromUndefinedOr(args.managed), true) && Option.contains(Option.fromUndefinedOr(args.modelGroups), true);
    for (const { workflow, account, device, version, offers } of Option.getOrElse(Option.fromUndefinedOr(args.modelReports), () => [])) {
      if (device !== args.worker || isComputeDevice(device) || !args.steps.some((one) => one.workflow === workflow)) continue;
      const { component, definition } = installed(workflow);
      const grants = declarations.workerResources(workflow);
      const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow }));
      const maybeKnown = Option.filter(Option.all({ source: findPackage(definition), registered: maybeRegistered }), ({ source, registered }) =>
        Option.exists(
          Option.fromUndefinedOr(registered.package),
          (one) =>
            one.version === version &&
            one.name === source.name &&
            Equal.equals(Option.fromUndefinedOr(one.repository), Option.fromUndefinedOr(source.repository)),
        ),
      );
      if (grants.length === 0 || Option.isNone(maybeKnown)) continue;
      const {
        source,
        registered: { graph },
      } = maybeKnown.value;
      // While registration is held, a matching old worker can finish its resource-free graph.
      // It receives none of the incoming package's model grants, even when step names coincide.
      if (source.version !== version) {
        const isFree =
          Option.isNone(Option.fromUndefinedOr(graph.modelGroups)) &&
          Option.getOrElse(Option.map(Option.fromUndefinedOr(graph.resources), Record.isEmptyReadonlyRecord), () => true);
        if (isFree && Object.keys(declarations.resourcesOf(workflow)).every((name) => grants.includes(name))) draining.set(workflow, graph);
        continue;
      }
      if (compareValues(graph, definition.graph) !== 0) continue;
      const report = { workflow, account, device, version, offers: mayOffer ? permittedOffers(definition.graph, grants, offers) : [] };
      reports.set(workflow, report);
      if (!mayOffer) continue;
      const row = { ...report, expiresAt: Date.now() + MODEL_REPORT_TTL_MS };
      await Option.match(await models.findReport(ctx, workflow, account), {
        onNone: () => ctx.db.insert("workerModelReports", row),
        onSome: ({ _id }) => ctx.db.replace(_id, row),
      });
    }
    return { reports, draining };
  };

  /** The steps a worker may be given while the organization's spending limit holds: no agent's. */
  const affordable = async (ctx: Context, steps: Taking["steps"], { draining }: Reported): Promise<Taking["steps"]> => {
    const isAgent = ({ workflow, step }: Offered): boolean =>
      Option.getOrElse(Option.fromUndefinedOr(draining.get(workflow)), () => installed(workflow).definition.graph).steps.some(
        ({ id, kind }) => id === step && kind === "agent",
      );
    // Only a take that asks for agent steps reads the limit, so recording a reading never makes a code step's take retry.
    const isHeld = steps.some(isAgent) && (await readSpendingLimit(ctx)).holds;
    return isHeld ? steps.filter((step) => !isAgent(step)) : steps;
  };

  /** Whether a worker may be given a task of this step now, and the model it would use: none for a step it may not run, or whose models are all taken. */
  const findEligible = async (ctx: Context, args: Taking, { reports, draining }: Reported, offered: Offered): Promise<Option.Option<Eligible>> => {
    const { workflow: name, step: id } = offered;
    const maybeOld = Option.fromUndefinedOr(draining.get(name));
    if (Option.isSome(maybeOld)) {
      const mayDrain = maybeOld.value.steps.some(
        (step) => step.id === id && Option.isNone(Option.fromUndefinedOr(step.machine)) && resourcesOfStep(step).length === 0,
      );
      return mayDrain ? Option.some({ offered, drainOnly: true, maybeModel: Option.none() }) : Option.none();
    }
    const {
      component,
      definition: { graph },
    } = installed(name);
    const maybeReport = Option.fromUndefinedOr(reports.get(name));
    const maybeStep = declarations.findStep(name, id);
    if (Option.isNone(maybeStep) || Option.isNone(models.findAdditionalModels(name, id, maybeReport))) return Option.none();
    const step = maybeStep.value;
    const isWaiting = async (): Promise<boolean> =>
      Option.isSome(Option.fromNullOr(await ctx.runMutation(component.worker.oldestTakeable, { steps: [offered] })));
    const readBound = async () => Option.getOrElse(await resources.findBoundOfStep(ctx, offered), () => ({}));
    const using = (model: FreeModel): Eligible => ({ offered, drainOnly: false, maybeModel: Option.some(model) });
    if (Option.isSome(Option.fromUndefinedOr(step.modelGroup))) {
      const maybeGroup = findGroup(graph, step);
      if (!Option.contains(Option.fromUndefinedOr(args.modelGroups), true) || Option.isNone(maybeGroup) || !(await isWaiting())) return Option.none();
      return Option.map(await models.selectModel(ctx, name, maybeGroup.value, await readBound(), maybeReport), using);
    }
    const names = generativeResourceNames(graph, step);
    if (names.length === 0) return Option.some({ offered, drainOnly: false, maybeModel: Option.none() });
    if (!Option.contains(Option.fromUndefinedOr(args.modelPriority), true) || !(await isWaiting())) return Option.none();
    return Option.map(await models.findAvailableModel(ctx, name, names, await readBound()), using);
  };

  /** Each workflow's component says when its oldest task entered its queue. A workflow with an unbound resource is passed over. */
  const findOldest = async (ctx: Context, args: Taking, reported: Reported, steps: Taking["steps"]): Promise<Option.Option<Candidate>> => {
    const candidates: Array<Candidate> = [];
    for (const name of new Set(steps.map((step) => step.workflow))) {
      const workflow = installed(name);
      const providesModels = declarations.workerResources(name).length > 0;
      if (providesModels && !reported.reports.has(name) && !reported.draining.has(name)) continue;
      if (Option.isSome(await resources.findUnboundReason(ctx, name))) continue;
      const eligible: Array<Eligible> = [];
      for (const offered of steps.filter((step) => step.workflow === name))
        eligible.push(...Array.fromOption(await findEligible(ctx, args, reported, offered)));
      if (eligible.length === 0) continue;
      const asked = eligible.map(({ offered, drainOnly }) => ({ ...offered, ...(drainOnly ? { drainOnly } : {}) }));
      const maybeEnteredAt = Option.fromNullOr(await ctx.runMutation(workflow.component.worker.oldestTakeable, { steps: asked }));
      if (Option.isSome(maybeEnteredAt)) candidates.push({ workflow, enteredAt: maybeEnteredAt.value, steps: eligible });
    }
    // Of two that have waited as long, the one the worker asked for first.
    return Array.head(Array.sortWith(candidates, ({ enteredAt }) => enteredAt, Order.Number));
  };

  /** Reserves the model a taken run uses, and says what each of its step's resources is bound to. */
  const claim = async (ctx: Context, taken: Taken, { workflow, steps }: Candidate, { reports }: Reported) => {
    const { run, step } = taken;
    const maybeBound = await resources.findBoundOfStep(ctx, taken);
    const maybeAdditional = models.findAdditionalModels(taken.workflow, step, Option.fromUndefinedOr(reports.get(taken.workflow)));
    const maybeSelected = Array.findFirst(steps, ({ offered }) => offered.step === step);
    const maybeModel = Option.flatMap(maybeSelected, (one) => one.maybeModel);
    const maybeChoice = Option.flatMap(maybeSelected, choiceOf);
    const maybeTaken = Option.map(Option.fromUndefinedOr(taken.modelChoice), ({ resource, model, connector }) => ({ resource, model, connector }));
    if (Option.isNone(maybeAdditional) || !Equal.equals(maybeChoice, maybeTaken)) throw new Error("The claimed model differs from the authorized choice.");
    if (Option.isSome(maybeModel)) {
      const { resource, binding, maybePrevious, connection, instance } = maybeModel.value;
      const row = {
        workflow: taken.workflow,
        run,
        resource,
        binding,
        connection,
        instance,
        ...Record.getSomes({ model: Option.map(maybeChoice, ({ model }) => model) }),
      };
      await Option.match(maybePrevious, { onNone: () => ctx.db.insert("modelRunClaims", row), onSome: (previous) => ctx.db.replace(previous, row) });
    }
    const { graph } = workflow.definition;
    const maybeGroup = Option.flatMap(
      Array.findFirst(graph.steps, ({ id }) => id === step),
      (one) => findGroup(graph, one),
    );
    const isAlternative = (name: string): boolean => Option.exists(maybeGroup, ({ choices }) => choices.some(({ resource }) => resource === name));
    const maybeWithChoice = Option.map(Option.all({ choice: maybeChoice, model: maybeModel }), ({ choice, model }) => ({
      ...Record.filter(
        Option.getOrElse(maybeBound, () => ({})),
        (_binding, name) => !isAlternative(name),
      ),
      ...maybeAdditional.value,
      [choice.resource]: model.binding,
    }));
    return {
      ...taken,
      ...Record.getSomes({ resources: Option.orElse(maybeWithChoice, () => maybeBound) }),
      ...Record.getSomes({ modelResource: Option.map(maybeModel, ({ resource }) => resource) }),
    };
  };

  return async (ctx: Context, args: Taking) => {
    if (isComputeDevice(args.worker) && !(await mayComputeTake(ctx, args))) return Option.none();
    const reported = await readReports(ctx, args);
    const maybeOldest = await findOldest(ctx, args, reported, await affordable(ctx, args.steps, reported));
    if (Option.isNone(maybeOldest)) return Option.none();
    const oldest = maybeOldest.value;
    const maybeTaken = Option.fromNullOr(
      await ctx.runMutation(oldest.workflow.component.worker.take, {
        worker: args.worker,
        leaseMs: args.leaseMs,
        steps: oldest.steps.map((one) => ({
          ...one.offered,
          ...(one.drainOnly ? { drainOnly: true } : {}),
          ...Record.getSomes({ modelChoice: choiceOf(one) }),
        })),
      }),
    );
    if (Option.isNone(maybeTaken) || reported.draining.has(maybeTaken.value.workflow)) return maybeTaken;
    return Option.some(await claim(ctx, maybeTaken.value, oldest, reported));
  };
};
