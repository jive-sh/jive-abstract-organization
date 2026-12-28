import {
  createFunctionHandle,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
  type ActionBuilder,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { compareValues, ConvexError, v, type ObjectType } from "convex/values";
import { Array, Option, Record, Schema, Struct } from "effect";
import {
  budgetsValidator,
  entryStepOfEvent,
  generativeResourceNames,
  outsideFailureValidator,
  parentRefValidator,
  placeRefValidator,
  resumableEndsOf,
  SpendingLimit,
  stepMeasurementsValidator,
  taskFileValidator,
  workforceHooksValidator,
  type WorkflowGraph,
} from "@jive-sh/workflow-platform";
import { provisionResource } from "../compute/provision";
import type { SessionSyncAuthCtx } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, type TeamAuthCtx, type TeamAuthSettings } from "../teams/index";
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows";
import { workflowsPaused } from "./admission";
import { findGroup } from "./declarations";
import { workflowInstallation, type WorkflowInstallation, type WorkflowModel } from "./installation";
import { findPackage, readInstalledOverview, type OrganizationWorkflow } from "./installed";
import { groupsOf, permittedOffers, type ModelReport } from "./model-offers";
import { checkWorkflowNeeds, workflowNeedsInput, workflowNeedsResult } from "./needs";
import { otherTasks, otherWriteValidator } from "./other-tasks";
import { requireWorkflowPerson } from "./person";
import { resourceBindingArgs, resourceBindingValidator, resourceRequirementWithUseValidator, unboundResourceValidator } from "./resources";
import { callResourceArguments, resourceOfRunArguments, runResourceCaller, runResourceReader } from "./run-resources";
import { readSpendingLimit, recordSpendingReading, spendingReadArgs } from "./spending-limit";
import { takeArguments, taskTaker } from "./take";

const query: QueryBuilder<WorkflowModel, "public"> = queryGeneric;
const mutation: MutationBuilder<WorkflowModel, "public"> = mutationGeneric;
const internalQuery: QueryBuilder<WorkflowModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<WorkflowModel, "internal"> = internalMutationGeneric;
const internalAction: ActionBuilder<WorkflowModel, "internal"> = internalActionGeneric;

/** What is sent for a workflow that isn't registered yet. */
const NO_BUDGETS = Schema.encodeSync(Schema.Struct({ budgets: Schema.OptionFromNullOr(Schema.Never) }))({ budgets: Option.none() });

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/** How many sub-workflow tasks one transaction makes: each costs two component calls, about 50 ms each on a loaded machine. */
const SUB_WORKFLOW_TASKS_PER_TRANSACTION = 5;

/** The hooks a workflow's component schedules in the organization's `workflows` module. */
type WorkflowHook = "startSubWorkflowTasks" | "subWorkflowTaskEnded" | "timerTurnDue";
const workflowHook = (name: WorkflowHook) => makeFunctionReference<"mutation">(`${WORKFLOW_FUNCTIONS_MODULE}:${name}`);
const registerOneArguments = { workflow: v.string(), hooks: workforceHooksValidator };
const registerOne = makeFunctionReference<"mutation", ObjectType<typeof registerOneArguments>>(`${WORKFLOW_FUNCTIONS_MODULE}:registerOne`);

/**
 * Each sub-workflow step that names a workflow missing from the organization's list, as "step S of W runs X". Such a
 * step could never hand its tasks on, so registration is refused.
 */
const subWorkflowsNotInstalled = (workflows: ReadonlyArray<OrganizationWorkflow>): ReadonlyArray<string> => {
  const names = new Set(workflows.map((workflow) => workflow.name));
  return workflows.flatMap(({ name, graph }) =>
    graph.steps.flatMap((step) =>
      Array.fromOption(
        Option.map(
          Option.filter(Option.fromUndefinedOr(step.workflow), (sub) => !names.has(sub.name)),
          (sub) => `step ${step.id} of ${name} runs ${sub.name}`,
        ),
      ),
    ),
  );
};
const hasTimer = (graph: WorkflowGraph): boolean => graph.events.some(({ kind }) => kind === "timer");
const runsSubWorkflows = (graph: WorkflowGraph): boolean => graph.steps.some((step) => Option.isSome(Option.fromUndefinedOr(step.workflow)));

/**
 * The Convex functions of an organization's workflows, each routed to the component of the workflow it names. The app
 * functions verify a person's organization token. Runtime operations stay internal, and workers reach the few they may
 * through `workerFunctions`. Task fields are checked
 * against each workflow's task schema here, at the boundary.
 *
 * These functions also carry tasks between workflows. `register` gives every workflow the handles of
 * `startSubWorkflowTasks` and `subWorkflowTaskEnded`, which the app exports from its `workflows` module. When a task
 * reaches a sub-workflow step, the parent's component schedules `startSubWorkflowTasks`, which creates the child tasks
 * in the sub-workflow's component. When a child ends, its component schedules `subWorkflowTaskEnded`, which tells the
 * parent's component.
 *
 * `workflowNames` is the organization's list of its workflows' names (`installed.ts`), the one `installWorkflows`
 * installs a component per name from in `convex.config.ts`. `workflows` holds their definitions (`installedWorkflows.ts`),
 * and definitions naming other workflows than `workflowNames` are refused (`WorkflowListsDiffer`), so the components and
 * the functions over them never disagree. `components` is the app's `components` (generated, or `componentsGeneric()`,
 * which needs no generated code), where each one is found under its workflow's name. `connectors` is the organization's
 * name and its connector list (`installed.ts`, the one `installConnectors` mounts): a resource is bound to one of those
 * connectors' connections, read from them when the binding is checked.
 */
export const workflowFunctions = (input: WorkflowInstallation, teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS) => {
  const installation = workflowInstallation(input);
  const { organization, components, list, installed, inventory, declarations, resources, models, checkedFields } = installation;
  const { refuseReading, write } = otherTasks(installation);
  const take = taskTaker(installation);
  const readResourceOfRun = runResourceReader(installation);
  const callResource = runResourceCaller(installation);
  const member = (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken?: string) =>
    requireWorkflowPerson(ctx, { organization, ownerOnly: false, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) }, teams);
  const owner = (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken?: string) =>
    requireWorkflowPerson(ctx, { organization, ownerOnly: true, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) }, teams);
  /** A task's fields with some of them changed, as Convex stores them. */
  const changedFields = (workflow: string, { fields }: { readonly fields: unknown }, changes: unknown) =>
    checkedFields(workflow, Object.assign({}, fields, changes));
  const taskOf = async (ctx: Parameters<typeof refuseReading>[0], { workflow, task }: { readonly workflow: string; readonly task: string }) =>
    Option.getOrThrowWith(
      Option.fromNullOr(await ctx.runQuery(installed(workflow).component.tasks.get, { task })),
      () => new ConvexError({ tag: "TaskNotFound", message: `task ${task} of ${workflow} does not exist` }),
    );

  return {
    /** The organization's installed workflows, for a member signed in directly to this server. */
    list: query({
      args: { sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken }) => {
        await member(ctx, sessionToken);
        return readInstalledOverview(ctx, list);
      },
    }),
    /** A member reads an installed workflow's declarations and effective bindings. */
    requirements: query({
      args: { workflow: v.string(), sessionToken: v.optional(v.string()) },
      returns: v.array(resourceRequirementWithUseValidator),
      handler: async (ctx, { workflow, sessionToken }) => {
        await member(ctx, sessionToken);
        return resources.requirementsWithUse(ctx, installed(workflow).definition.name);
      },
    }),
    /** A member previews resource needs, including for a package the organization is considering installing. */
    checkNeeds: query({
      args: { workflows: v.array(workflowNeedsInput), sessionToken: v.optional(v.string()) },
      returns: v.array(workflowNeedsResult),
      handler: async (ctx, { workflows, sessionToken }) => {
        await member(ctx, sessionToken);
        return checkWorkflowNeeds(ctx, inventory, workflows);
      },
    }),
    bind: mutation({
      args: { ...resourceBindingArgs, sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { sessionToken, ...args }) => {
        await owner(ctx, sessionToken);
        await resources.bind(ctx, args);
        return answerNull();
      },
    }),
    unbind: mutation({
      args: { workflow: v.string(), resource: v.string(), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { sessionToken, ...args }) => {
        await owner(ctx, sessionToken);
        await resources.unbind(ctx, args);
        return answerNull();
      },
    }),
    /**
     * Registers every installed workflow with the hooks that carry tasks between workflows, each in a transaction of its
     * own, so many workflows never near Convex's one-second limit on one. Refuses, registering none, when a sub-workflow
     * step names a workflow the organization doesn't install.
     */
    register: internalAction({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        const missing = subWorkflowsNotInstalled(input.workflows);
        if (missing.length > 0) {
          throw new ConvexError({
            tag: "SubWorkflowNotInstalled",
            message: `${missing.join("; ")}, which this organization does not install; add it to the organization's workflows`,
          });
        }
        const hooks = {
          startSubWorkflowTasks: await createFunctionHandle(workflowHook("startSubWorkflowTasks")),
          subWorkflowTaskEnded: await createFunctionHandle(workflowHook("subWorkflowTaskEnded")),
        };
        const withTimer = list.some(({ definition }) => hasTimer(definition.graph))
          ? { ...hooks, timerTurnDue: await createFunctionHandle(workflowHook("timerTurnDue")) }
          : hooks;
        for (const {
          definition: { graph },
        } of list)
          await ctx.runMutation(registerOne, { workflow: graph.name, hooks: hasTimer(graph) ? withTimer : hooks });
        return answerNull();
      },
    }),
    /** Reads the pause state and registers the component in one transaction, including during a rollout. */
    registerOne: internalMutation({
      args: registerOneArguments,
      returns: v.null(),
      handler: async (ctx, { workflow, hooks }) => {
        const { component, definition } = installed(workflow);
        await resources.reconcileComputeBindings(ctx, workflow);
        await ctx.runMutation(component.workflows.register, {
          graph: definition.graph,
          hooks,
          paused: await workflowsPaused(ctx),
          ...Record.getSomes({ review: Option.fromUndefinedOr(definition.review) }),
          ...Record.getSomes({ package: findPackage(definition) }),
        });
        return answerNull();
      },
    }),
    /** Deletes the installed workflows with all their tasks and records, each in a transaction of its own. */
    remove: internalAction({
      args: {},
      returns: v.null(),
      handler: async (ctx) => {
        for (const { component, definition } of list) await ctx.runMutation(component.workflows.remove, { workflow: definition.name });
        return answerNull();
      },
    }),
    setBudgets: internalMutation({
      args: { workflow: v.string(), budgets: budgetsValidator },
      returns: v.null(),
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.workflows.setBudgets, args),
    }),
    provisionResource: provisionResource(organization, inventory, components),
    /** Binds a resource a workflow declares to one resource (`instance`) of one of the organization's connections. */
    bindResource: internalMutation({
      args: { ...resourceBindingValidator.fields, provider: v.optional(v.string()), type: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const { provider: _provider, type: _type, ...binding } = args;
        const maybeProvider = Option.fromUndefinedOr(args.provider);
        const maybeType = Option.fromUndefinedOr(args.type);
        if (Option.isSome(maybeProvider) || Option.isSome(maybeType)) {
          const isDeclared = Option.exists(
            declarations.findResource(installed(args.workflow).definition.name, args.resource),
            (declared) => Option.contains(maybeProvider, declared.provider) && Option.contains(maybeType, declared.type),
          );
          if (!isDeclared) throw new Error("Named resource does not match the workflow declaration");
        }
        await resources.bind(ctx, binding);
        return answerNull();
      },
    }),
    /** Points every binding on a moved connection at the one it moved to (`OrganizationResources.moveBindings`), answering how many. */
    moveBindings: internalMutation({
      args: { from: v.string(), to: v.string() },
      returns: v.number(),
      handler: (ctx, args) => resources.moveBindings(ctx, args),
    }),
    unbindResource: internalMutation({
      args: { workflow: v.string(), resource: v.string() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await resources.unbind(ctx, args);
        return answerNull();
      },
    }),
    /** The connection and instance a run of `step` reaches `resource` on, or why it may not (`OrganizationResources.ofRun`). */
    resourceOfRun: internalQuery({ args: resourceOfRunArguments, handler: readResourceOfRun }),
    /**
     * One resource function of the connector a run's resource is bound to, as the run's workflow (`workflow:<name>`):
     * the worker functions' `resourceCall` calls it once it has checked that the run is the worker's. It refuses a
     * resource the step doesn't list or the organization didn't bind, and a function no caller may call
     * (`resourceFunctionOf`); the connector refuses whatever the binding's grant doesn't cover. Answers the connector's
     * own answer, or `{ status: "refused", reason }`.
     */
    callResource: internalAction({ args: callResourceArguments, handler: callResource }),
    /** Every declared resource that is unbound, with why. A workflow with one starts nothing. */
    unboundResources: internalQuery({
      args: {},
      returns: v.array(unboundResourceValidator),
      handler: async (ctx) => [...(await resources.unbound(ctx))],
    }),
    /** One installed workflow's resource declarations and effective bindings on this organization server. */
    resourceRequirements: internalQuery({
      args: { workflow: v.string() },
      returns: v.array(resourceRequirementWithUseValidator),
      handler: (ctx, { workflow }) => resources.requirementsWithUse(ctx, installed(workflow).definition.name),
    }),
    createTask: internalMutation({
      args: { workflow: v.string(), event: v.optional(v.string()), fields: v.any(), files: v.optional(v.array(taskFileValidator)) },
      returns: v.string(),
      handler: async (ctx, args) => {
        await resources.refuseUnbound(ctx, args.workflow);
        return ctx.runMutation(installed(args.workflow).component.tasks.create, { ...args, fields: checkedFields(args.workflow, args.fields) });
      },
    }),
    /** Scheduled by the platform to check organization-wide admission before a timer creates its task. */
    timerTurnDue: internalMutation({
      args: { workflow: v.string(), event: v.string(), generation: v.optional(v.number()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        const {
          component: { events },
          definition,
        } = installed(args.workflow);
        const maybeUnbound = await resources.findUnboundReason(ctx, args.workflow);
        if (Option.isSome(maybeUnbound)) return ctx.runMutation(events.refuseTimerTurn, { ...args, reason: maybeUnbound.value });
        const startsAgent = Option.exists(Option.fromUndefinedOr(entryStepOfEvent(definition.graph, args.event)), ({ kind }) => kind === "agent");
        if (startsAgent && (await readSpendingLimit(ctx)).holds) {
          return ctx.runMutation(events.refuseTimerTurn, { ...args, reason: "the organization's spending limit holds agent steps" });
        }
        return ctx.runMutation(events.startTimerTurn, args);
      },
    }),
    /** Moves these tasks of `workflow` to the front of the queues they wait in, in this order, with `note` as why. */
    moveToFront: internalMutation({
      args: { workflow: v.string(), tasks: v.array(v.string()), note: v.string() },
      handler: (ctx, args) => ctx.runMutation(installed(args.workflow).component.tasks.moveToFront, args),
    }),
    /**
     * Sends a task back through one of its workflow's task or request events, from the end state it stopped at, with
     * `note` as why; `fields`, when given, change some of its fields first.
     */
    requeueTask: internalMutation({
      args: { workflow: v.string(), task: v.string(), event: v.string(), fields: v.optional(v.any()), note: v.string() },
      returns: v.null(),
      handler: async (ctx, { workflow, task, event, fields, note }) => {
        const { tasks } = installed(workflow).component;
        await resources.refuseUnbound(ctx, workflow);
        const current = await taskOf(ctx, { workflow, task });
        const maybeFields = Option.map(Option.fromUndefinedOr<unknown>(fields), (changes) => changedFields(workflow, current, changes));
        return ctx.runMutation(tasks.requeue, { task, event, note, ...Record.getSomes({ fields: maybeFields }) });
      },
    }),
    /** Changes some fields of a task; the rest stay as they were. */
    setTaskFields: internalMutation({
      args: { workflow: v.string(), task: v.string(), fields: v.any() },
      returns: v.null(),
      handler: async (ctx, { workflow, task, fields }) => {
        const current = await taskOf(ctx, { workflow, task });
        return ctx.runMutation(installed(workflow).component.tasks.setFields, { task, fields: changedFields(workflow, current, fields) });
      },
    }),
    task: internalQuery({
      args: { workflow: v.string(), task: v.string() },
      handler: (ctx, { workflow, task }) => ctx.runQuery(installed(workflow).component.tasks.get, { task }),
    }),
    /** Activity reads never reserve a slot. Only the reporting account can see its latest device snapshot. */
    modelGroups: internalQuery({
      args: { workflow: v.string(), account: v.optional(v.string()), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { workflow, account, sessionToken }) => {
        const { component, definition } = installed(workflow);
        const local = declarations.workerResources(workflow);
        const names = Object.values(groupsOf(definition.graph)).flatMap(({ choices }) => choices.map(({ resource }) => resource));
        const read = async (maybeReport: Option.Option<ModelReport>) =>
          models.readGroups(ctx, workflow, await resources.boundAmong(ctx, workflow, names), maybeReport);
        if (local.length === 0) return read(Option.none());
        let maybeAccount = Option.filter(Option.fromUndefinedOr(account), (value) => value.length > 0);
        if (Option.isNone(maybeAccount)) {
          const caller = await member(ctx, sessionToken);
          maybeAccount = Option.some(caller.account);
        }
        const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow }));
        const maybeCurrent = Option.filter(
          Option.all({ source: findPackage(definition), registered: maybeRegistered }),
          ({ source, registered }) =>
            Option.exists(Option.fromUndefinedOr(registered.package), (one) => compareValues(one, source) === 0) &&
            compareValues(registered.graph, definition.graph) === 0,
        );
        if (Option.isNone(maybeCurrent)) return answerNull();
        const maybeSaved = Option.isSome(maybeAccount) ? await models.findReport(ctx, workflow, maybeAccount.value) : Option.none();
        const maybeLive = Option.filter(maybeSaved, ({ expiresAt, version }) => expiresAt > Date.now() && version === maybeCurrent.value.source.version);
        return read(Option.map(maybeLive, (saved) => ({ ...saved, offers: permittedOffers(definition.graph, local, saved.offers) })));
      },
    }),
    counts: internalQuery({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        const { workflow } = args;
        const {
          component,
          definition: { graph },
        } = installed(workflow);
        const counts = await ctx.runQuery(component.workflows.counts, args);
        const namesOf = (id: string): ReadonlyArray<string> =>
          Option.getOrElse(
            Option.map(
              Option.filter(declarations.findStep(workflow, id), (step) => Option.isNone(Option.fromUndefinedOr(step.modelGroup))),
              (step) => generativeResourceNames(graph, step),
            ),
            () => [],
          );
        if (Option.isNone(Option.fromUndefinedOr(graph.modelGroups)) && !graph.steps.some(({ id }) => namesOf(id).length > 0)) return counts;
        const local = declarations.workerResources(workflow);
        const requirements = await resources.requirementsFor(ctx, workflow);
        const bound = Object.fromEntries(requirements.flatMap((one) => (one.status === "bound" ? [[one.name, one.binding] as const] : [])));
        const isAllBound = requirements.every((one) => one.status === "bound" || local.includes(one.name));
        const waiting = new Set(counts.lines.filter((line) => line.tasks > 0).map((line) => line.line));
        const isHeld = (await readSpendingLimit(ctx)).holds;
        const blockedReason = "Waiting for model account capacity";
        const steps = await Promise.all(
          counts.steps.map(async (row) => {
            const maybeGroup = Option.flatMap(declarations.findStep(workflow, row.step), (step) => findGroup(graph, step));
            const isQueued = graph.lines.some((line) => "step" in line.to && line.to.step === row.step && waiting.has(line.id));
            if (Option.isSome(maybeGroup)) {
              const group = maybeGroup.value;
              if (!isQueued || (isHeld && group.kind === "agent") || group.choices.some(({ resource }) => local.includes(resource))) return row;
              return Option.isSome(await models.selectModel(ctx, workflow, group, bound, Option.none())) ? row : { ...row, blockedReason };
            }
            const names = namesOf(row.step);
            const instances = Array.getSomes(names.map((name) => Option.map(Record.get(bound, name), ({ instance }) => instance)));
            if (names.length === 0 || instances.length < names.length) return row;
            const isBlocked = isQueued && isAllBound && !isHeld && Option.isNone(await models.findAvailableModel(ctx, workflow, names, bound));
            return { ...row, modelPriority: instances, ...(isBlocked ? { blockedReason } : {}) };
          }),
        );
        return { ...counts, steps };
      },
    }),
    /**
     * Every installed workflow, in install order, for an overview of them all: whether it has agent steps and code steps
     * (which its agent and CPU budgets limit), and, once registered, its version, its tasks queued on lines and in steps,
     * its tasks at each end state and its budgets with what runs on them now. A task waiting at an end state counts only
     * there, never also on the line out of it.
     */
    installedWorkflows: internalQuery({
      args: {},
      handler: (ctx) => readInstalledOverview(ctx, list),
    }),
    /** The tasks at one place of a workflow's diagram (a line, a step or an end state), oldest first, a page at a time. */
    tasksAt: internalQuery({
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.places.tasksAt, args),
    }),
    /** One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`. */
    stepStats: internalQuery({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.steps.stepStats, args),
    }),
    /** The graph a workflow runs now and its `version`, as registered, so a diagram can be matched to the version running. */
    workflow: internalQuery({
      args: { workflow: v.string() },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.workflows.get, args),
    }),
    /**
     * Each installed workflow's budget limits, or null for one not registered, so a worker asks `take` only for steps a
     * budget can admit (`@jive-sh/workflow-platform`'s `WorkerFunctions.budgets`). It reads only the workflow rows, which
     * change only on registration and `setBudgets`, so Convex answers it from its cache; `installedWorkflows` reads the
     * task counts too, which every timer tick changes.
     */
    budgets: internalQuery({
      args: {},
      handler: async (ctx) => {
        const rows = [];
        for (const {
          component,
          definition: { name },
        } of list) {
          const maybeRegistered = Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow: name }));
          rows.push({ workflow: name, ...Option.match(maybeRegistered, { onNone: () => NO_BUDGETS, onSome: ({ budgets }) => ({ budgets }) }) });
        }
        return rows;
      },
    }),
    /** The organization's spending limit against its newest reading (`SpendingLimit`), for the organization's own code. */
    spendingLimit: internalQuery({
      args: {},
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: (ctx) => readSpendingLimit(ctx),
    }),
    /** Records a reading of what the organization has spent, or a read that failed, for the spending limit to judge. */
    recordSpendingReading: internalMutation({
      args: spendingReadArgs,
      returns: v.null(),
      handler: async (ctx, args) => {
        await recordSpendingReading(ctx, args);
        return answerNull();
      },
    }),
    /**
     * Gives a worker the task that has waited longest in front of any of its steps, across every installed workflow: each
     * component says when its candidate entered its queue, and the oldest is taken, in one transaction. A workflow with an
     * unbound resource is passed over rather than refused, so the others' tasks are still taken. While the organization's
     * spending limit holds, no agent step is given out, so only code steps are taken; a step already running goes on.
     */
    take: internalMutation({ args: takeArguments, handler: (ctx, args) => take(ctx, args).then(Option.getOrNull) }),
    complete: internalMutation({
      args: {
        workflow: v.string(),
        run: v.string(),
        endState: v.string(),
        fields: v.optional(v.any()),
        files: v.optional(v.array(taskFileValidator)),
        measurements: v.optional(stepMeasurementsValidator),
        note: v.optional(v.string()),
        /** From a step that syncs a declared item list: every item on it, each checked like a task's fields. */
        listed: v.optional(v.array(v.any())),
        /** Writes to other tasks (`StepOutcome.others`), applied with the run's own result in this one transaction. */
        others: v.optional(v.array(otherWriteValidator)),
      },
      returns: v.null(),
      handler: async (ctx, args) => {
        const own = Struct.omit(args, ["fields", "listed", "others"]);
        const { workflow } = own;
        const skippedOthers = await write(
          ctx,
          own,
          Option.getOrElse(Option.fromUndefinedOr(args.others), () => []),
        );
        return ctx.runMutation(installed(workflow).component.worker.complete, {
          ...own,
          ...Record.getSomes({ fields: Option.map(Option.fromUndefinedOr<unknown>(args.fields), (given) => checkedFields(workflow, given)) }),
          ...Record.getSomes({
            listed: Option.map(Option.fromUndefinedOr(args.listed), (items) => items.map((item: unknown) => checkedFields(workflow, item))),
          }),
          ...(skippedOthers.length > 0 ? { skippedOthers } : {}),
        });
      },
    }),
    /**
     * Tasks of `in` that a running step's run asks for (`Tasks.find`): those whose fields equal `where`, narrowed by
     * `at`, at most `limit`, with their fields, files, notes and place. Refused unless the step's access lists `in`.
     */
    findTasks: internalQuery({
      args: { workflow: v.string(), run: v.string(), in: v.string(), where: v.optional(v.any()), at: v.optional(placeRefValidator), limit: v.number() },
      handler: async (ctx, { workflow, run, in: of, ...wanted }) => {
        await refuseReading(ctx, { workflow, run, of });
        const found = await ctx.runQuery(installed(of).component.tasks.find, { workflow: of, ...wanted });
        return found.map((task) => ({ ...task, workflow: of }));
      },
    }),
    /**
     * A retention pass over every workflow now, or as if at `now` (unix milliseconds): each deletes the records it no
     * longer keeps (`retentionOf`). The same pass runs on its own once a day; this one is for a person or a test.
     */
    prune: internalAction({
      args: { now: v.optional(v.number()) },
      handler: async (ctx, args) => {
        const passes = [];
        for (const {
          component,
          definition: { name },
        } of list)
          passes.push({ workflow: name, ...(await ctx.runAction(component.retention.pruneNow, { workflow: name, ...args })) });
        return passes;
      },
    }),
    /** One step's runs, newest first, a page at a time, from `since` when given: each with its task, try, times, end, agent, spend and transcripts. */
    stepRuns: internalQuery({
      args: { workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator },
      handler: (ctx, args) => ctx.runQuery(installed(args.workflow).component.steps.stepRuns, args),
    }),
    fail: internalMutation({
      args: {
        workflow: v.string(),
        run: v.string(),
        error: v.string(),
        measurements: v.optional(stepMeasurementsValidator),
        outside: v.optional(outsideFailureValidator),
      },
      returns: v.null(),
      handler: (ctx, { workflow, ...failure }) => ctx.runMutation(installed(workflow).component.worker.fail, failure),
    }),
    heartbeat: internalMutation({
      args: { workflow: v.string(), run: v.string(), leaseMs: v.number() },
      returns: v.null(),
      handler: (ctx, { workflow, run, leaseMs }) => ctx.runMutation(installed(workflow).component.worker.heartbeat, { run, leaseMs }),
    }),
    /**
     * Scheduled by a parent's component when a task enters a sub-workflow step: creates one task in the sub-workflow's
     * component per entry and records each one's id on the parent. A few entries per transaction, the rest scheduled
     * after them: each entry costs two component calls, and a parent listing every function of a game (2,779 on
     * 2026-11-29) would pass Convex's one-second limit in one, so none would ever be made.
     */
    startSubWorkflowTasks: internalMutation({
      args: {
        parent: v.object({ workflow: v.string(), step: v.string(), task: v.string(), flow: v.string() }),
        workflow: v.string(),
        entries: v.array(v.object({ entryIndex: v.number(), fields: v.any(), files: v.array(taskFileValidator) })),
      },
      returns: v.null(),
      handler: async (ctx, args) => {
        const { workflow, entries } = args;
        const { flow } = args.parent;
        const child = installed(workflow).component;
        const parent = installed(args.parent.workflow).component;
        for (const { entryIndex, fields, files } of entries.slice(0, SUB_WORKFLOW_TASKS_PER_TRANSACTION)) {
          // The sweep schedules a hook again for an entry it thinks lost (`sweepSubWorkflowTasks`). Read in this
          // transaction, the record says whether the first one made the task after all, or the parent has left the step.
          const maybeRecorded = Option.fromNullOr(await ctx.runQuery(parent.tasks.subWorkflowTaskOf, { flow, entryIndex }));
          if (!Option.exists(maybeRecorded, (recorded) => Option.isNone(Option.fromUndefinedOr(recorded.task)))) continue;
          const task = await ctx.runMutation(child.tasks.create, {
            workflow,
            fields: checkedFields(workflow, fields),
            files,
            parent: { ...args.parent, entryIndex },
          });
          await ctx.runMutation(parent.tasks.recordSubWorkflowTask, { flow, entryIndex, task });
        }
        const rest = entries.slice(SUB_WORKFLOW_TASKS_PER_TRANSACTION);
        if (rest.length > 0) await ctx.scheduler.runAfter(0, workflowHook("startSubWorkflowTasks"), { ...args, entries: rest });
        return answerNull();
      },
    }),
    /**
     * Scheduled by a sub-workflow's component when one of its tasks ends: tells the parent's component, which collects
     * its fields or copies the ones it `returns`, and ends its step once every child has ended. A child at an end state
     * one of its change events resumes is parked, not done, so the parent's step waits on and hears of it only when it
     * ends for good.
     */
    subWorkflowTaskEnded: internalMutation({
      args: { parent: parentRefValidator, task: v.string(), workflow: v.string(), endState: v.string(), fields: v.any() },
      returns: v.null(),
      handler: async (ctx, { parent, ...ended }) => {
        if (resumableEndsOf(installed(ended.workflow).definition.graph).has(ended.endState)) return answerNull();
        await ctx.runMutation(installed(parent.workflow).component.tasks.subWorkflowTaskEnded, { ...ended, flow: parent.flow, entryIndex: parent.entryIndex });
        return answerNull();
      },
    }),
    /**
     * Sends again what a sub-workflow step lost, in every workflow with one, each in a transaction of its own: an entry
     * whose task a timed-out hook never made, or a fan-out whose next batch was lost (the component's
     * `sweepSubWorkflowSteps`). Only what has waited `olderThanMs` is sent, and nothing is made twice.
     */
    sweepSubWorkflowTasks: internalAction({
      args: { olderThanMs: v.number() },
      returns: v.array(v.object({ workflow: v.string(), restarted: v.number(), continued: v.number() })),
      handler: async (ctx, { olderThanMs }) => {
        const swept = [];
        for (const {
          component,
          definition: { name },
        } of list.filter(({ definition }) => runsSubWorkflows(definition.graph))) {
          swept.push({ workflow: name, ...(await ctx.runMutation(component.tasks.sweepSubWorkflowSteps, { workflow: name, olderThanMs, upTo: 100 })) });
        }
        return swept;
      },
    }),
  };
};
