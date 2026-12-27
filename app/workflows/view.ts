import {
  makeFunctionReference,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
  type Auth,
  type FunctionReturnType,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import { budgetsValidator, generativeResourceNames, placeRefValidator, SpendingLimit, type activityModelGroups } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { Option, Predicate, Record } from "effect";
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows";
import { TEAM_AUTH_DEFAULTS, type TeamAuthCtx, type TeamAuthSettings, type TeamModel } from "../teams/index";
import { workflowsPaused, writeWorkflowPause, type AdmissionModel } from "./admission";
import { installedWorkflowsOf, readInstalledOverview, type OrganizationWorkflow } from "./installed";
import { requireWorkflowPerson } from "./person";
import { readSpendingLimit, setSpendingLimit, type SpendingModel } from "./spending-limit";

const query: QueryBuilder<TeamModel, "public"> = queryGeneric;
const mutation: MutationBuilder<TeamModel, "public"> = mutationGeneric;
const admissionQuery: QueryBuilder<AdmissionModel & TeamModel, "public"> = queryGeneric;
const admissionMutation: MutationBuilder<AdmissionModel & TeamModel, "public"> = mutationGeneric;
const spendingQuery: QueryBuilder<SpendingModel & TeamModel, "public"> = queryGeneric;
const spendingMutation: MutationBuilder<SpendingModel & TeamModel, "public"> = mutationGeneric;

/** A run as the component lists it, of a step or of a task. */
type Run =
  FunctionReturnType<ComponentApi["steps"]["stepRuns"]>["page"][number] | NonNullable<FunctionReturnType<ComponentApi["tasks"]["get"]>>["stepRuns"][number];
/** Historical labels come from the claim. Keep the private resource reference inside the component. */
const memberRun = <One extends Run>(run: One) => {
  const { modelChoice: _modelChoice, ...shown } = run;
  return {
    ...shown,
    ...Record.getSomes({ modelChoice: Option.map(Option.fromUndefinedOr(run.modelChoice), ({ model, connector }) => ({ model, connector })) }),
  };
};

type Counts = FunctionReturnType<ComponentApi["workflows"]["counts"]>;
/** The organization's own readings of a workflow, which know the accounts its connectors have: `workflowFunctions` makes both. */
const own = {
  counts: makeFunctionReference<"query", { workflow: string }, Counts>(`${WORKFLOW_FUNCTIONS_MODULE}:counts`),
  modelGroups: makeFunctionReference<"query", { workflow: string }, ReturnType<typeof Option.getOrNull<ReturnType<typeof activityModelGroups>>>>(
    `${WORKFLOW_FUNCTIONS_MODULE}:modelGroups`,
  ),
};

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/**
 * WHAT A MEMBER SEES of the organization's workflows: the reads `@jive-sh/workflow-platform`'s dashboard makes
 * (`workflow`, `activityRuntime`, `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`), each under the same name and
 * arguments, and `list`, every installed workflow with its counts. The app exports them from its `workflowView` module
 * and hands that module's references to `mountWorkflowView` as they are. Each answers only a person of this
 * organization, by the token Jive's server signed for them; a worker's or a CI job's token reads nothing. They change
 * nothing, except the owner controls that change run limits, budgets, spending limits, or pause workflow admission.
 *
 * `workflows` and `components` are the ones `workflowFunctions` is given: the organization's workflow definitions
 * (`installedWorkflows.ts`), and the app's components, each found under its workflow's name.
 */
export const workflowViewFunctions = (
  input: {
    readonly organization: string;
    readonly workflows: ReadonlyArray<OrganizationWorkflow>;
    readonly components: Readonly<Record<string, object>>;
  },
  teams: TeamAuthSettings = TEAM_AUTH_DEFAULTS,
) => {
  const { organization } = input;
  const { list, installed } = installedWorkflowsOf(input);
  const componentOf = (name: string): ComponentApi => installed(name).component;
  const member = (ctx: TeamAuthCtx & { readonly auth: Auth }) => requireWorkflowPerson(ctx, { organization, ownerOnly: false }, teams);
  const owner = (ctx: TeamAuthCtx & { readonly auth: Auth }) => requireWorkflowPerson(ctx, { organization, ownerOnly: true }, teams);

  return {
    workflowPause: admissionQuery({
      args: {},
      returns: v.boolean(),
      handler: async (ctx) => {
        await member(ctx);
        return workflowsPaused(ctx);
      },
    }),
    /** The flag and all registered component gates change in the same transaction. */
    setWorkflowPause: admissionMutation({
      args: { paused: v.boolean() },
      returns: v.null(),
      handler: async (ctx, { paused }) => {
        await owner(ctx);
        await writeWorkflowPause(ctx, paused);
        for (const { component, definition } of list) {
          await ctx.runMutation(component.workflows.setPaused, { workflow: definition.name, paused });
        }
        return answerNull();
      },
    }),
    /** Every installed workflow, in install order, with its version, its tasks queued, in steps and at each end state, and its budgets. */
    list: query({
      args: {},
      handler: async (ctx) => {
        await member(ctx);
        return readInstalledOverview(ctx, list);
      },
    }),
    /** The graph a workflow runs now and its version, as registered. */
    workflow: query({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        await member(ctx);
        return ctx.runQuery(componentOf(args.workflow).workflows.get, args);
      },
    }),
    activityRuntime: query({
      args: { workflow: v.string(), asOf: v.number() },
      handler: async (ctx, args) => {
        await member(ctx);
        const { component, definition } = installed(args.workflow);
        const runtime: unknown = await ctx.runQuery(component.steps.activityRuntime, args);
        const maybeRuntime = Option.liftPredicate(Predicate.isObject)(runtime);
        if (Option.isNone(maybeRuntime) || Option.isNone(Option.fromUndefinedOr(definition.graph.modelGroups))) return runtime;
        const maybeGroups = Option.fromNullOr(await ctx.runQuery(own.modelGroups, { workflow: args.workflow }));
        return { ...maybeRuntime.value, ...Record.getSomes({ modelGroups: maybeGroups }) };
      },
    }),
    /** The tasks on each line, in each step and at each end state of a workflow. */
    counts: query({
      args: { workflow: v.string() },
      handler: async (ctx, args) => {
        await member(ctx);
        const {
          component,
          definition: { graph },
        } = installed(args.workflow);
        const usesModels = graph.steps.some(
          (step) => Option.isSome(Option.fromUndefinedOr(step.modelGroup)) || generativeResourceNames(graph, step).length > 0,
        );
        return usesModels ? await ctx.runQuery(own.counts, args) : await ctx.runQuery(component.workflows.counts, args);
      },
    }),
    /** The tasks at one place of a workflow's diagram (a line, a step, the queue in front of a step or an end state), oldest first, a page at a time. */
    tasksAt: query({
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator },
      handler: async (ctx, args) => {
        await member(ctx);
        return ctx.runQuery(componentOf(args.workflow).places.tasksAt, args);
      },
    }),
    /** One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`. */
    stepStats: query({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()) },
      handler: async (ctx, args) => {
        await member(ctx);
        return ctx.runQuery(componentOf(args.workflow).steps.stepStats, args);
      },
    }),
    /** One step's runs, newest first, a page at a time. */
    stepRuns: query({
      args: { workflow: v.string(), step: v.string(), since: v.optional(v.number()), paginationOpts: paginationOptsValidator },
      handler: async (ctx, args) => {
        await member(ctx);
        const runs = await ctx.runQuery(componentOf(args.workflow).steps.stepRuns, args);
        return { ...runs, page: runs.page.map(memberRun) };
      },
    }),
    /** Controls how many tasks can be admitted to one workflow at once; an owner's call only. */
    setRunLimit: mutation({
      args: { workflow: v.string(), limit: v.union(v.number(), v.null()) },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx);
        await ctx.runMutation(componentOf(args.workflow).workflows.setRunLimit, args);
        return answerNull();
      },
    }),
    /** Sets how many of a workflow's agent steps and code steps may run at once; an owner's call only. */
    setBudgets: mutation({
      args: { workflow: v.string(), budgets: budgetsValidator },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx);
        if (!(Number.isInteger(args.budgets.agents) && Number.isInteger(args.budgets.cpu) && args.budgets.agents >= 0 && args.budgets.cpu >= 0)) {
          throw new ConvexError({ tag: "InvalidBudgets", message: "Each limit is a whole number, 0 or more." });
        }
        await ctx.runMutation(componentOf(args.workflow).workflows.setBudgets, args);
        return answerNull();
      },
    }),
    /** The organization's spending limit, its newest reading and whether it holds every agent step back now. */
    spendingLimit: spendingQuery({
      args: {},
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: async (ctx) => {
        await member(ctx);
        return readSpendingLimit(ctx);
      },
    }),
    setSpendingLimit: spendingMutation({
      args: { limit: v.number() },
      returns: v.null(),
      handler: async (ctx, args) => {
        await owner(ctx);
        if (!SpendingLimit.isValidSpendingLimit(args.limit)) {
          throw new ConvexError({ tag: "InvalidSpendingLimit", message: "The spending limit is a number, 0 or more." });
        }
        await setSpendingLimit(ctx, { limit: args.limit, at: Date.now() });
        return answerNull();
      },
    }),
    /** One task's record, for its name in a panel. */
    task: query({
      args: { workflow: v.string(), task: v.string() },
      handler: async (ctx, args) => {
        await member(ctx);
        const maybeTask = Option.fromNullOr(await ctx.runQuery(componentOf(args.workflow).tasks.get, { task: args.task }));
        if (Option.isNone(maybeTask)) return answerNull();
        const { stepRuns, ...task } = maybeTask.value;
        return { ...task, stepRuns: stepRuns.map(memberRun) };
      },
    }),
  };
};
