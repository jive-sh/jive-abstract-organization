import { computeTakeAllowed, generativeResourceNames, isModelAlternative, type WorkflowGraph } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import type { FunctionReturnType, GenericMutationCtx } from "convex/server";
import { compareValues, v, type ObjectType } from "convex/values";
import { Array, Equal, Option, Order, Record } from "effect";
import { findGroup, resourcesOfStep } from "./declarations";
import type { Installation, WorkflowModel } from "./installation";
import { findPackage, NOT_REGISTERED, type InstalledWorkflow } from "./installed";
import { modelReport, permittedOffers, type ModelReport } from "./model-offers";
import type { FreeModel } from "./models";
import type { Bindings, ResourceRequirement } from "./resources";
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
/** Only renew an unchanged report once half of its lifetime has elapsed so concurrent idle polls avoid OCC write conflicts. */
const MODEL_REPORT_REFRESH_BEFORE_MS = MODEL_REPORT_TTL_MS / 2;

const sameReportContent = (existing: Pick<ModelReport, "workflow" | "account" | "device" | "version" | "offers">, incoming: ModelReport): boolean =>
  compareValues(
    { workflow: existing.workflow, account: existing.account, device: existing.device, version: existing.version, offers: existing.offers },
    incoming,
  ) === 0;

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
      Option.fromNullOr(await ctx.db.query("computePreparation").withIndex("by_creation_time").unique()),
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
      const now = Date.now();
      const row = { ...report, expiresAt: now + MODEL_REPORT_TTL_MS };
      const maybeExisting = await models.findReport(ctx, workflow, account);
      if (Option.isNone(maybeExisting)) {
        await ctx.db.insert("workerModelReports", row);
      } else if (!sameReportContent(maybeExisting.value, report) || maybeExisting.value.expiresAt - now <= MODEL_REPORT_REFRESH_BEFORE_MS) {
        await ctx.db.replace(maybeExisting.value._id, row);
      }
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

  /**
   * Statically filters a step before touching the workflow's component or probing model accounts.
   * Returns `needsModel: true` when the step requires connector/worker model selection once a waiting task exists.
   */
  const classifyStep = (
    args: Taking,
    { reports, draining }: Reported,
    offered: Offered,
  ): Option.Option<{ readonly offered: Offered; readonly drainOnly: boolean; readonly needsModel: boolean }> => {
    const { workflow: name, step: id } = offered;
    const maybeOld = Option.fromUndefinedOr(draining.get(name));
    if (Option.isSome(maybeOld)) {
      const mayDrain = maybeOld.value.steps.some(
        (step) => step.id === id && Option.isNone(Option.fromUndefinedOr(step.machine)) && resourcesOfStep(step).length === 0,
      );
      return mayDrain ? Option.some({ offered, drainOnly: true, needsModel: false }) : Option.none();
    }
    const {
      definition: { graph },
    } = installed(name);
    const maybeReport = Option.fromUndefinedOr(reports.get(name));
    const maybeStep = declarations.findStep(name, id);
    if (Option.isNone(maybeStep) || Option.isNone(models.findAdditionalModels(name, id, maybeReport))) return Option.none();
    const step = maybeStep.value;
    if (Option.isSome(Option.fromUndefinedOr(step.modelGroup))) {
      const maybeGroup = findGroup(graph, step);
      if (!Option.contains(Option.fromUndefinedOr(args.modelGroups), true) || Option.isNone(maybeGroup)) return Option.none();
      return Option.some({ offered, drainOnly: false, needsModel: true });
    }
    const names = generativeResourceNames(graph, step);
    if (names.length === 0) return Option.some({ offered, drainOnly: false, needsModel: false });
    if (!Option.contains(Option.fromUndefinedOr(args.modelPriority), true)) return Option.none();
    return Option.some({ offered, drainOnly: false, needsModel: true });
  };

  /** Selects the model a waiting step may use now, using cached resource bindings for its workflow. */
  const selectModelForStep = async (
    ctx: Context,
    { reports }: Reported,
    offered: Offered,
    boundOfWorkflow: Bindings,
    knownWaiting: boolean,
  ): Promise<Option.Option<Eligible>> => {
    const { workflow: name, step: id } = offered;
    const {
      component,
      definition: { graph },
    } = installed(name);
    const maybeReport = Option.fromUndefinedOr(reports.get(name));
    const maybeStep = declarations.findStep(name, id);
    if (Option.isNone(maybeStep)) return Option.none();
    const step = maybeStep.value;
    const isWaiting = async (): Promise<boolean> =>
      knownWaiting || Option.isSome(Option.fromNullOr(await ctx.runMutation(component.worker.oldestTakeable, { steps: [offered] })));
    const local = declarations.workerResources(name);
    const stepNames = resourcesOfStep(step);
    const boundOfStep: Bindings = Object.fromEntries(
      stepNames.flatMap((resource) =>
        local.includes(resource) ? [] : Option.toArray(Option.map(Record.get(boundOfWorkflow, resource), (binding) => [resource, binding] as const)),
      ),
    );
    const using = (model: FreeModel): Eligible => ({ offered, drainOnly: false, maybeModel: Option.some(model) });
    if (Option.isSome(Option.fromUndefinedOr(step.modelGroup))) {
      const maybeGroup = findGroup(graph, step);
      if (Option.isNone(maybeGroup) || !(await isWaiting())) return Option.none();
      return Option.map(await models.selectModel(ctx, name, maybeGroup.value, boundOfStep, maybeReport), using);
    }
    const names = generativeResourceNames(graph, step);
    if (!(await isWaiting())) return Option.none();
    return Option.map(await models.findAvailableModel(ctx, name, names, boundOfStep), using);
  };

  /** Each workflow's component says when its oldest task entered its queue. A workflow with an unbound resource is passed over. */
  const findOldest = async (
    ctx: Context,
    args: Taking,
    reported: Reported,
    steps: Taking["steps"],
    workflowRequirements: Map<string, ReadonlyArray<ResourceRequirement>>,
  ): Promise<Option.Option<Candidate>> => {
    const candidates: Array<Candidate> = [];
    for (const name of new Set(steps.map((step) => step.workflow))) {
      const workflow = installed(name);
      const local = declarations.workerResources(name);
      if (local.length > 0 && !reported.reports.has(name) && !reported.draining.has(name)) continue;
      const requirements = await resources.requirementsFor(ctx, name);
      workflowRequirements.set(name, requirements);
      const hasUnbound = requirements.some(
        (state) => state.status === "unbound" && !local.includes(state.name) && !isModelAlternative(workflow.definition.graph, state.name),
      );
      if (hasUnbound) continue;
      const classified = steps.filter((step) => step.workflow === name).flatMap((offered) => Array.fromOption(classifyStep(args, reported, offered)));
      if (classified.length === 0) continue;
      const preliminaryAsked = classified.map(({ offered, drainOnly }) => ({ ...offered, ...(drainOnly ? { drainOnly } : {}) }));
      // One component check skips the entire workflow when idle instead of probing every step individually.
      const maybePrecheck = Option.fromNullOr(await ctx.runMutation(workflow.component.worker.oldestTakeable, { steps: preliminaryAsked }));
      if (Option.isNone(maybePrecheck)) continue;
      const boundOfWorkflow: Bindings = Object.fromEntries(
        requirements.flatMap((one) => (one.status === "bound" && !local.includes(one.name) ? [[one.name, one.binding] as const] : [])),
      );
      const knownWaiting = classified.length === 1;
      const eligible: Array<Eligible> = [];
      for (const entry of classified) {
        if (!entry.needsModel) {
          eligible.push({ offered: entry.offered, drainOnly: entry.drainOnly, maybeModel: Option.none() });
        } else {
          eligible.push(...Array.fromOption(await selectModelForStep(ctx, reported, entry.offered, boundOfWorkflow, knownWaiting)));
        }
      }
      if (eligible.length === 0) continue;
      const maybeEnteredAt =
        eligible.length === classified.length
          ? maybePrecheck
          : Option.fromNullOr(
              await ctx.runMutation(workflow.component.worker.oldestTakeable, {
                steps: eligible.map(({ offered, drainOnly }) => ({ ...offered, ...(drainOnly ? { drainOnly } : {}) })),
              }),
            );
      if (Option.isSome(maybeEnteredAt)) candidates.push({ workflow, enteredAt: maybeEnteredAt.value, steps: eligible });
    }
    // Of two that have waited as long, the one the worker asked for first.
    return Array.head(Array.sortWith(candidates, ({ enteredAt }) => enteredAt, Order.Number));
  };

  /** Reserves the model a taken run uses, and says what each of its step's resources is bound to. */
  const claim = async (
    ctx: Context,
    taken: Taken,
    { workflow, steps }: Candidate,
    { reports }: Reported,
    workflowRequirements: ReadonlyMap<string, ReadonlyArray<ResourceRequirement>>,
  ) => {
    const { run, step } = taken;
    const stepNames: ReadonlyArray<string> = Option.getOrElse(Option.map(declarations.findStep(taken.workflow, step), resourcesOfStep), () => []);
    const local = declarations.workerResources(taken.workflow);
    const maybeCached = Option.fromUndefinedOr(workflowRequirements.get(taken.workflow));
    const maybeBound: Option.Option<Bindings> =
      stepNames.length === 0
        ? Option.none()
        : Option.isSome(maybeCached)
          ? Option.some(
              Object.fromEntries(
                maybeCached.value.flatMap((one) =>
                  one.status === "bound" && stepNames.includes(one.name) && !local.includes(one.name) ? [[one.name, one.binding] as const] : [],
                ),
              ),
            )
          : await resources.findBoundOfStep(ctx, taken);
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
    const workflowRequirements = new Map<string, ReadonlyArray<ResourceRequirement>>();
    const maybeOldest = await findOldest(ctx, args, reported, await affordable(ctx, args.steps, reported), workflowRequirements);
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
    return Option.some(await claim(ctx, maybeTaken.value, oldest, reported, workflowRequirements));
  };
};
