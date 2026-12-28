import {
  makeFunctionReference,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
  type FunctionReturnType,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import { budgetsValidator, generativeResourceNames, placeRefValidator, SpendingLimit, type activityModelGroups } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { Option, Predicate, Record } from "effect";
import { WORKFLOW_FUNCTIONS_MODULE } from "../../src/shared/organization-workflows";
import type { SessionSyncAuthCtx, SessionSyncModel } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, type TeamAuthCtx, type TeamAuthSettings, type TeamModel } from "../teams/index";
import { workflowsPaused, writeWorkflowPause, type AdmissionModel } from "./admission";
import { installedWorkflowsOf, readInstalledOverview, type OrganizationWorkflow } from "./installed";
import { requireWorkflowPerson } from "./person";
import { readSpendingLimit, setSpendingLimit, type SpendingModel } from "./spending-limit";

type BaseModel = TeamModel & SessionSyncModel;

const query: QueryBuilder<BaseModel, "public"> = queryGeneric;
const mutation: MutationBuilder<BaseModel, "public"> = mutationGeneric;
const admissionQuery: QueryBuilder<AdmissionModel & BaseModel, "public"> = queryGeneric;
const admissionMutation: MutationBuilder<AdmissionModel & BaseModel, "public"> = mutationGeneric;
const spendingQuery: QueryBuilder<SpendingModel & BaseModel, "public"> = queryGeneric;
const spendingMutation: MutationBuilder<SpendingModel & BaseModel, "public"> = mutationGeneric;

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
  modelGroups: makeFunctionReference<
    "query",
    { workflow: string; account?: string },
    ReturnType<typeof Option.getOrNull<ReturnType<typeof activityModelGroups>>>
  >(`${WORKFLOW_FUNCTIONS_MODULE}:modelGroups`),
};

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/**
 * WHAT A MEMBER SEES of the organization's workflows: the reads `@jive-sh/workflow-platform`'s dashboard makes
 * (`workflow`, `activityRuntime`, `counts`, `tasksAt`, `stepStats`, `stepRuns`, `task`), each under the same name and
 * arguments (plus `sessionToken`), and `list`, every installed workflow with its counts. Each authenticates the person
 * via `syncedSessions` and checks local `organizationTeamMemberships`.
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
  const member = (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken?: string) =>
    requireWorkflowPerson(ctx, { organization, ownerOnly: false, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) }, teams);
  const owner = (ctx: TeamAuthCtx & SessionSyncAuthCtx, sessionToken?: string) =>
    requireWorkflowPerson(ctx, { organization, ownerOnly: true, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) }, teams);

  return {
    workflowPause: admissionQuery({
      args: { sessionToken: v.optional(v.string()) },
      returns: v.boolean(),
      handler: async (ctx, { sessionToken }) => {
        await member(ctx, sessionToken);
        return workflowsPaused(ctx);
      },
    }),
    /** The flag and all registered component gates change in the same transaction. */
    setWorkflowPause: admissionMutation({
      args: { paused: v.boolean(), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { paused, sessionToken }) => {
        await owner(ctx, sessionToken);
        await writeWorkflowPause(ctx, paused);
        for (const { component, definition } of list) {
          await ctx.runMutation(component.workflows.setPaused, { workflow: definition.name, paused });
        }
        return answerNull();
      },
    }),
    /** Every installed workflow, in install order, with its version, its tasks queued, in steps and at each end state, and its budgets. */
    list: query({
      args: { sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken }) => {
        await member(ctx, sessionToken);
        return readInstalledOverview(ctx, list);
      },
    }),
    /** The graph a workflow runs now and its version, as registered. */
    workflow: query({
      args: { workflow: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken, ...args }) => {
        await member(ctx, sessionToken);
        return ctx.runQuery(componentOf(args.workflow).workflows.get, args);
      },
    }),
    activityRuntime: query({
      args: { workflow: v.string(), asOf: v.number(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken, ...args }) => {
        const caller = await member(ctx, sessionToken);
        const { component, definition } = installed(args.workflow);
        const runtime: unknown = await ctx.runQuery(component.steps.activityRuntime, args);
        const maybeRuntime = Option.liftPredicate(Predicate.isObject)(runtime);
        if (Option.isNone(maybeRuntime) || Option.isNone(Option.fromUndefinedOr(definition.graph.modelGroups))) return runtime;
        const maybeGroups = Option.fromNullOr(await ctx.runQuery(own.modelGroups, { workflow: args.workflow, account: caller.account }));
        return { ...maybeRuntime.value, ...Record.getSomes({ modelGroups: maybeGroups }) };
      },
    }),
    /** The tasks on each line, in each step and at each end state of a workflow. */
    counts: query({
      args: { workflow: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken, ...args }) => {
        await member(ctx, sessionToken);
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
      args: { workflow: v.string(), place: placeRefValidator, paginationOpts: paginationOptsValidator, sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken, ...args }) => {
        await member(ctx, sessionToken);
        return ctx.runQuery(componentOf(args.workflow).places.tasksAt, args);
      },
    }),
    /** One step's runs, spend, end states and per-task time over the runs that started in `[since, until)`. */
    stepStats: query({
      args: { workflow: v.string(), step: v.string(), since: v.number(), until: v.optional(v.number()), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken, ...args }) => {
        await member(ctx, sessionToken);
        return ctx.runQuery(componentOf(args.workflow).steps.stepStats, args);
      },
    }),
    /** One step's runs, newest first, a page at a time. */
    stepRuns: query({
      args: {
        workflow: v.string(),
        step: v.string(),
        since: v.optional(v.number()),
        paginationOpts: paginationOptsValidator,
        sessionToken: v.optional(v.string()),
      },
      handler: async (ctx, { sessionToken, ...args }) => {
        await member(ctx, sessionToken);
        const runs = await ctx.runQuery(componentOf(args.workflow).steps.stepRuns, args);
        return { ...runs, page: runs.page.map(memberRun) };
      },
    }),
    /** Controls how many tasks can be admitted to one workflow at once; an owner's call only. */
    setRunLimit: mutation({
      args: { workflow: v.string(), limit: v.union(v.number(), v.null()), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { sessionToken, ...args }) => {
        await owner(ctx, sessionToken);
        await ctx.runMutation(componentOf(args.workflow).workflows.setRunLimit, args);
        return answerNull();
      },
    }),
    /** Sets how many of a workflow's agent steps and code steps may run at once; an owner's call only. */
    setBudgets: mutation({
      args: { workflow: v.string(), budgets: budgetsValidator, sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { sessionToken, ...args }) => {
        await owner(ctx, sessionToken);
        if (!(Number.isInteger(args.budgets.agents) && Number.isInteger(args.budgets.cpu) && args.budgets.agents >= 0 && args.budgets.cpu >= 0)) {
          throw new ConvexError({ tag: "InvalidBudgets", message: "Each limit is a whole number, 0 or more." });
        }
        await ctx.runMutation(componentOf(args.workflow).workflows.setBudgets, args);
        return answerNull();
      },
    }),
    /** The organization's spending limit, its newest reading and whether it holds every agent step back now. */
    spendingLimit: spendingQuery({
      args: { sessionToken: v.optional(v.string()) },
      returns: SpendingLimit.spendingLimitStateValidator,
      handler: async (ctx, { sessionToken }) => {
        await member(ctx, sessionToken);
        return readSpendingLimit(ctx);
      },
    }),
    setSpendingLimit: spendingMutation({
      args: { limit: v.number(), sessionToken: v.optional(v.string()) },
      returns: v.null(),
      handler: async (ctx, { sessionToken, ...args }) => {
        await owner(ctx, sessionToken);
        if (!SpendingLimit.isValidSpendingLimit(args.limit)) {
          throw new ConvexError({ tag: "InvalidSpendingLimit", message: "The spending limit is a number, 0 or more." });
        }
        await setSpendingLimit(ctx, { limit: args.limit, at: Date.now() });
        return answerNull();
      },
    }),
    /** One task's record, for its name in a panel. */
    task: query({
      args: { workflow: v.string(), task: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken, ...args }) => {
        await member(ctx, sessionToken);
        const maybeTask = Option.fromNullOr(await ctx.runQuery(componentOf(args.workflow).tasks.get, { task: args.task }));
        if (Option.isNone(maybeTask)) return answerNull();
        const { stepRuns, ...task } = maybeTask.value;
        return { ...task, stepRuns: stepRuns.map(memberRun) };
      },
    }),
  };
};
