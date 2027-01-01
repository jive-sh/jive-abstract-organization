import { describe, expect, test } from "bun:test";
import { TaskSchema, Workflow, resourceTables, spendingLimitTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import type { ConvexHttpClient } from "convex/browser";
import { componentsGeneric, defineSchema, getFunctionName, makeFunctionReference } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { componentFunction } from "../app/connectors/component-function";
import * as appIndex from "../app/index";
import {
  ADMIN_TEAM,
  DEFAULT_WORKFLOW_VIEW_MODULE,
  MoveTaskToResultSchema,
  ORGANIZATION_DEFAULTS,
  TEAM_DEFAULTS,
  WORKFLOW_VIEW_CLIENT_DEFAULTS,
  WORKFLOW_VIEW_COUNTS_QUERY,
  WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
  WORKFLOW_VIEW_CREATE_TASK_MUTATION,
  WORKFLOW_VIEW_MOVE_TASK_TO_MUTATION,
  WORKFLOW_VIEW_TASKS_CALL_DEFAULTS,
  WORKFLOW_VIEW_TASKS_QUERY,
  WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
  WORKFLOW_VIEW_TASK_NOTES_QUERY,
  WORKFLOW_VIEW_TASK_QUERY,
  WorkflowCountsResultSchema,
  WorkflowPaginationOptsSchema,
  WorkflowTaskLocationSchema,
  WorkflowViewCreateTaskArgsSchema,
  WorkflowViewCreateTaskResultSchema,
  WorkflowViewTaskNotesArgsSchema,
  WorkflowViewTaskNotesResultSchema,
  WorkflowViewTaskResultSchema,
  WorkflowViewTasksArgsSchema,
  WorkflowViewTasksResultSchema,
  createOrganization,
  createWorkflowViewClient,
  defineTeam,
  encodeWorkflowPaginationOpts,
  encodeWorkflowViewCreateTaskArgs,
  encodeWorkflowViewTaskNotesArgs,
  encodeWorkflowViewTasksArgs,
  orgPermissions,
  sessionSyncFunctions,
  sessionSyncTables,
  teamAuth,
  teamFunctions,
  teamTables,
  workflowFunctions,
  workflowViewCounts,
  workflowViewCountsReference,
  workflowViewCreateTask,
  workflowViewCreateTaskArgsFields,
  workflowViewCreateTaskArgsValidator,
  workflowViewCreateTaskReference,
  workflowViewFunctions,
  workflowViewMoveTaskTo,
  workflowViewMoveTaskToReference,
  workflowViewReferences,
  workflowViewTask,
  workflowViewTaskNotes,
  workflowViewTaskNotesArgsFields,
  workflowViewTaskNotesArgsValidator,
  workflowViewTaskNotesReference,
  workflowViewTaskReference,
  workflowViewTasks,
  workflowViewTasksArgsFields,
  workflowViewTasksArgsValidator,
  workflowViewTasksReference,
  type WorkflowViewClient,
  type WorkflowViewMutationArgs,
  type WorkflowViewMutationReference,
  type WorkflowViewQueryArgs,
  type WorkflowViewQueryReference,
  type WorkflowViewRunner,
} from "../app/index";
import * as viewClient from "../app/workflows/view-client";
import * as rootIndex from "../src/index";
import { NULL, ORGANIZATION } from "./callers";
import { platformModules, platformSchema } from "./platform-component";
import { SEED_SYNCED_SESSION_DEFAULTS, seedSyncedSession } from "./synced-session-fixture";

const alpha = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "alpha",
  task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.NonEmptyString }) }),
  endStates: ["done", "cancelled"],
  budgets: { agents: 0, cpu: 2 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    triage: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["fast", "deep"],
      run: function* () {
        return Workflow.outcome("fast");
      },
    }),
    review: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
    merge: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "triage" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "triage", endState: "fast" }, to: { step: "merge" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "triage", endState: "deep" }, to: { step: "review" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "review", endState: "done" }, to: { step: "merge" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "merge", endState: "done" }, to: { end: "done" } },
  ],
});

const beta = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "beta",
  task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.NonEmptyString }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
  steps: (step) => ({
    work: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "work" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
  ],
});

const multiEvent = Workflow.make({
  ...Workflow.WORKFLOW_DEFAULTS,
  name: "multiEvent",
  task: TaskSchema.make({ fields: Schema.Struct({ title: Schema.NonEmptyString }) }),
  endStates: ["done"],
  budgets: { agents: 0, cpu: 1 },
  events: {
    direct: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
    imported: { ...Workflow.EVENT_DEFAULTS, kind: "task" },
  },
  steps: (step) => ({
    work: step.code({
      ...Workflow.STEP_DEFAULTS,
      endStates: ["done"],
      run: function* () {
        return Workflow.outcome("done");
      },
    }),
  }),
  lines: [
    { ...Workflow.LINE_DEFAULTS, from: { event: "direct" }, to: { step: "work" } },
    { ...Workflow.LINE_DEFAULTS, from: { event: "imported" }, to: { step: "work" } },
    { ...Workflow.LINE_DEFAULTS, from: { step: "work", endState: "done" }, to: { end: "done" } },
  ],
});

const TakenRunSchema = Schema.Struct({
  run: Schema.String,
  step: Schema.String,
  task: Schema.Struct({ id: Schema.String }),
});

const refused = (tag: string) => ({ data: expect.objectContaining({ tag }) });

const startRealOrganization = async () => {
  const workflows = [alpha, beta, multiEvent];
  const workflowNames = workflows.map(({ name }) => name);
  const adminTeam = defineTeam({ ...TEAM_DEFAULTS, name: ADMIN_TEAM, permissions: [orgPermissions.all] });
  const readerTeam = defineTeam({ ...TEAM_DEFAULTS, name: "readers", permissions: [orgPermissions.workflows.read] });
  const operatorTeam = defineTeam({
    ...TEAM_DEFAULTS,
    name: "operators",
    permissions: [orgPermissions.workflows.read, orgPermissions.workflows.manage],
  });
  const spectatorTeam = defineTeam({ ...TEAM_DEFAULTS, name: "spectators", permissions: [] });
  const orgDef = createOrganization({
    ...ORGANIZATION_DEFAULTS,
    name: ORGANIZATION,
    teams: [adminTeam, readerTeam, operatorTeam, spectatorTeam],
  });

  const schema = defineSchema({
    ...resourceTables,
    ...workflowAdmissionTables,
    ...spendingLimitTables,
    ...sessionSyncTables,
    ...teamTables,
  });

  const app = convexTest(schema, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => ({ default: schema }),
    "./convex/sessionSync.ts": async () => sessionSyncFunctions({ organization: ORGANIZATION }),
    "./convex/teams.ts": async () => teamFunctions({ organization: orgDef }),
    "./convex/workflows.ts": async () =>
      workflowFunctions(
        {
          workflowNames,
          workflows,
          components: componentsGeneric(),
          connectors: { organization: ORGANIZATION, installed: [] },
          workerModelResources: {},
          otherUses: [],
        },
        teamAuth(orgDef.policy),
      ),
    "./convex/workflowView.ts": async () =>
      workflowViewFunctions({ organization: ORGANIZATION, workflows, components: componentsGeneric() }, teamAuth(orgDef.policy)),
  });

  for (const name of workflowNames) {
    app.registerComponent<ComponentApi>(name, platformSchema, platformModules);
  }

  await app.action(makeFunctionReference<"action">("workflows:register"), {});
  await app.finishAllScheduledFunctions(() => {});

  const ownerToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-owner",
    isAdmin: true,
  });
  const readerToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-reader",
  });
  const operatorToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-operator",
  });
  const spectatorToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: ORGANIZATION,
    accountId: "acct-spectator",
  });
  const otherOrgToken = await seedSyncedSession(app.run.bind(app), {
    ...SEED_SYNCED_SESSION_DEFAULTS,
    organization: "other-org",
    accountId: "acct-other-owner",
    isAdmin: true,
  });

  await app.mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), {
    sessionToken: ownerToken,
    account: "acct-reader",
    teams: ["readers"],
  });
  await app.mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), {
    sessionToken: ownerToken,
    account: "acct-operator",
    teams: ["operators"],
  });
  await app.mutation(makeFunctionReference<"mutation">("teams:setMemberTeams"), {
    sessionToken: ownerToken,
    account: "acct-spectator",
    teams: ["spectators"],
  });

  const client = createWorkflowViewClient(app);

  const take = async (workflow: string, step: string) =>
    Schema.decodeUnknownSync(TakenRunSchema)(
      await app.mutation(makeFunctionReference<"mutation">("workflows:take"), {
        worker: "worker-1",
        steps: [{ workflow, step }],
        leaseMs: 60_000,
      }),
    );

  const complete = async (workflow: string, run: string, endState: string, note: string) => {
    await app.mutation(makeFunctionReference<"mutation">("workflows:complete"), { workflow, run, endState, note });
    await app.finishAllScheduledFunctions(() => {});
  };

  return { app, client, ownerToken, readerToken, operatorToken, spectatorToken, otherOrgToken, take, complete };
};

describe("typed workflowView client contract and codecs", () => {
  test("exports identical constants, validators, schemas, references, and helpers from root, app/index, and app/workflows/view-client", () => {
    expect(DEFAULT_WORKFLOW_VIEW_MODULE).toBe("workflowView");
    expect(WORKFLOW_VIEW_COUNTS_QUERY).toBe("workflowView:counts");
    expect(WORKFLOW_VIEW_TASK_QUERY).toBe("workflowView:task");
    expect(WORKFLOW_VIEW_TASKS_QUERY).toBe("workflowView:tasks");
    expect(WORKFLOW_VIEW_TASK_NOTES_QUERY).toBe("workflowView:taskNotes");
    expect(WORKFLOW_VIEW_CREATE_TASK_MUTATION).toBe("workflowView:createTask");
    expect(WORKFLOW_VIEW_MOVE_TASK_TO_MUTATION).toBe("workflowView:moveTaskTo");
    expect(WORKFLOW_VIEW_CLIENT_DEFAULTS).toEqual({ module: "workflowView" });

    expect(getFunctionName(workflowViewCounts)).toBe(WORKFLOW_VIEW_COUNTS_QUERY);
    expect(getFunctionName(workflowViewTask)).toBe(WORKFLOW_VIEW_TASK_QUERY);
    expect(getFunctionName(workflowViewTasks)).toBe(WORKFLOW_VIEW_TASKS_QUERY);
    expect(getFunctionName(workflowViewTaskNotes)).toBe(WORKFLOW_VIEW_TASK_NOTES_QUERY);
    expect(getFunctionName(workflowViewCreateTask)).toBe(WORKFLOW_VIEW_CREATE_TASK_MUTATION);
    expect(getFunctionName(workflowViewMoveTaskTo)).toBe(WORKFLOW_VIEW_MOVE_TASK_TO_MUTATION);

    const custom = workflowViewReferences("customView");
    expect(getFunctionName(custom.counts)).toBe("customView:counts");
    expect(getFunctionName(custom.task)).toBe("customView:task");
    expect(getFunctionName(custom.tasks)).toBe("customView:tasks");
    expect(getFunctionName(custom.taskNotes)).toBe("customView:taskNotes");
    expect(getFunctionName(custom.createTask)).toBe("customView:createTask");
    expect(getFunctionName(custom.moveTaskTo)).toBe("customView:moveTaskTo");

    expect(getFunctionName(workflowViewCountsReference("customView"))).toBe("customView:counts");
    expect(getFunctionName(workflowViewTaskReference("customView"))).toBe("customView:task");
    expect(getFunctionName(workflowViewTasksReference("customView"))).toBe("customView:tasks");
    expect(getFunctionName(workflowViewTaskNotesReference("customView"))).toBe("customView:taskNotes");
    expect(getFunctionName(workflowViewCreateTaskReference("customView"))).toBe("customView:createTask");
    expect(getFunctionName(workflowViewMoveTaskToReference("customView"))).toBe("customView:moveTaskTo");

    expect(rootIndex.workflowViewCounts).toBe(viewClient.workflowViewCounts);
    expect(rootIndex.workflowViewTask).toBe(viewClient.workflowViewTask);
    expect(rootIndex.workflowViewTasks).toBe(viewClient.workflowViewTasks);
    expect(rootIndex.workflowViewTaskNotes).toBe(viewClient.workflowViewTaskNotes);
    expect(rootIndex.workflowViewCreateTask).toBe(viewClient.workflowViewCreateTask);
    expect(rootIndex.workflowViewMoveTaskTo).toBe(viewClient.workflowViewMoveTaskTo);
    expect(appIndex.workflowViewTasks).toBe(viewClient.workflowViewTasks);
    expect(appIndex.MoveTaskToResultSchema).toBe(viewClient.MoveTaskToResultSchema);
    expect(rootIndex.WorkflowTaskLocationSchema).toBe(viewClient.WorkflowTaskLocationSchema);
    expect(rootIndex.createWorkflowViewClient).toBe(viewClient.createWorkflowViewClient);

    expect(Object.keys(workflowViewTasksArgsValidator.fields).sort()).toEqual(Object.keys(WorkflowViewTasksArgsSchema.fields).sort());
    expect(Object.keys(workflowViewTasksArgsFields).sort()).toEqual(Object.keys(workflowViewTasksArgsValidator.fields).sort());
    expect(Object.keys(workflowViewTaskNotesArgsValidator.fields).sort()).toEqual(Object.keys(WorkflowViewTaskNotesArgsSchema.fields).sort());
    expect(Object.keys(workflowViewTaskNotesArgsFields).sort()).toEqual(Object.keys(workflowViewTaskNotesArgsValidator.fields).sort());
    expect(Object.keys(workflowViewCreateTaskArgsValidator.fields).sort()).toEqual(Object.keys(WorkflowViewCreateTaskArgsSchema.fields).sort());
    expect(Object.keys(workflowViewCreateTaskArgsFields).sort()).toEqual(Object.keys(workflowViewCreateTaskArgsValidator.fields).sort());
  });

  test("arg encoders and Effect Schemas round-trip exact 7.3.0 wire shapes", () => {
    const firstPage = encodeWorkflowPaginationOpts(20, Option.none());
    expect<unknown>(firstPage).toEqual({ numItems: 20, cursor: NULL });
    expect(Schema.decodeUnknownSync(WorkflowPaginationOptsSchema)(firstPage)).toEqual({ numItems: 20, cursor: Option.none() });

    const nextPage = encodeWorkflowPaginationOpts(20, Option.some("cursor-1"));
    expect(nextPage).toEqual({ numItems: 20, cursor: "cursor-1" });
    expect(Schema.decodeUnknownSync(WorkflowPaginationOptsSchema)(nextPage)).toEqual({ numItems: 20, cursor: Option.some("cursor-1") });

    const tasksWire = encodeWorkflowViewTasksArgs({
      ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS,
      workflow: "alpha",
      numItems: 10,
      sessionToken: "jive_org_tok",
    });
    expect<unknown>(tasksWire).toEqual({ workflow: "alpha", paginationOpts: { numItems: 10, cursor: NULL }, sessionToken: "jive_org_tok" });
    expect(Schema.decodeUnknownSync(WorkflowViewTasksArgsSchema)(tasksWire)).toEqual({
      workflow: "alpha",
      paginationOpts: { numItems: 10, cursor: Option.none() },
      sessionToken: "jive_org_tok",
    });

    const notesWire = encodeWorkflowViewTaskNotesArgs({
      ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
      workflow: "alpha",
      task: "t1",
      numItems: 5,
      maybeCursor: Option.some("c2"),
      sessionToken: "jive_org_tok",
    });
    expect(notesWire).toEqual({ workflow: "alpha", task: "t1", paginationOpts: { numItems: 5, cursor: "c2" }, sessionToken: "jive_org_tok" });

    const createWithoutEvent = encodeWorkflowViewCreateTaskArgs({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "hello" },
      sessionToken: "jive_org_tok",
    });
    expect(createWithoutEvent).toEqual({ workflow: "alpha", fields: { title: "hello" }, sessionToken: "jive_org_tok" });
    expect(Object.keys(createWithoutEvent).sort()).toEqual(["fields", "sessionToken", "workflow"]);

    const createWithEvent = encodeWorkflowViewCreateTaskArgs({
      workflow: "multiEvent",
      fields: { title: "hello" },
      maybeEvent: Option.some("imported"),
      sessionToken: "jive_org_tok",
    });
    expect(createWithEvent).toEqual({ workflow: "multiEvent", fields: { title: "hello" }, event: "imported", sessionToken: "jive_org_tok" });
    expect(Schema.decodeUnknownSync(WorkflowViewCreateTaskResultSchema)({ task: "task-1" })).toEqual({ task: "task-1" });

    for (const location of [{ line: "event.arrive>step.triage" }, { step: "review" }, { end: "done" }, { manual: "merge" }] as const) {
      expect(Schema.decodeUnknownSync(WorkflowTaskLocationSchema)(location)).toEqual(location);
    }

    const decodedCounts = Schema.decodeUnknownSync(WorkflowCountsResultSchema)({
      lines: [{ line: "event.arrive>step.triage", tasks: 2 }],
      steps: [{ step: "triage", tasks: 1, blockedReason: "Waiting for model account capacity", modelPriority: ["opus"] }],
      ends: [{ end: "done", tasks: 3 }],
      budgets: { agents: { inUse: 0, limit: 1 }, cpu: { inUse: 1, limit: 2 } },
      runLimit: { inProgress: 1, limit: NULL, overridden: false, per: NULL },
      manual: [{ step: "merge", tasks: 1 }],
    });
    expect(decodedCounts.manual).toEqual(Option.some([{ step: "merge", tasks: 1 }]));
    expect(decodedCounts.runLimit.limit).toEqual(Option.none());
    expect(decodedCounts.runLimit.per).toEqual(Option.none());

    const decodedTasks = Schema.decodeUnknownSync(WorkflowViewTasksResultSchema)({
      page: [
        { id: "t2", createdAt: 200, fields: { title: "two" }, at: { manual: "merge" } },
        { id: "t1", fields: { title: "one" }, endedAs: "done", at: { end: "done" } },
      ],
      isDone: true,
      continueCursor: "",
    });
    expect(decodedTasks.page).toEqual([
      { id: "t2", createdAt: Option.some(200), fields: { title: "two" }, endedAs: Option.none(), at: { manual: "merge" } },
      { id: "t1", createdAt: Option.none(), fields: { title: "one" }, endedAs: Option.some("done"), at: { end: "done" } },
    ]);

    expect(Schema.decodeUnknownSync(WorkflowViewTaskResultSchema)(NULL)).toEqual(Option.none());
    expect(Option.fromNullOr(Schema.encodeSync(WorkflowViewTaskResultSchema)(Option.none()))).toEqual(Option.none());

    expect(Schema.decodeUnknownSync(WorkflowViewTaskNotesResultSchema)(NULL)).toEqual(Option.none());
    expect(Option.fromNullOr(Schema.encodeSync(WorkflowViewTaskNotesResultSchema)(Option.none()))).toEqual(Option.none());

    const maybeDecodedNotes = Schema.decodeUnknownSync(WorkflowViewTaskNotesResultSchema)({
      page: [
        { workflow: "alpha", step: "triage", note: "step note", at: 10 },
        { workflow: "alpha", note: "cross-task note", at: 20, by: { workflow: "beta", step: "work", task: "b1" } },
      ],
      isDone: true,
      continueCursor: "end",
    });
    expect(maybeDecodedNotes).toEqual(
      Option.some({
        page: [
          { workflow: "alpha", step: Option.some("triage"), note: "step note", at: 10, by: Option.none() },
          {
            workflow: "alpha",
            step: Option.none(),
            note: "cross-task note",
            at: 20,
            by: Option.some({ workflow: "beta", step: "work", task: "b1" }),
          },
        ],
        isDone: true,
        continueCursor: "end",
        splitCursor: Option.none(),
        pageStatus: Option.none(),
      }),
    );

    // Pagination metadata (`pageStatus` and `splitCursor`) is preserved on both `tasks` and `taskNotes`, never stripped.
    expect(decodedTasks.splitCursor).toEqual(Option.none());
    expect(decodedTasks.pageStatus).toEqual(Option.none());

    const splitTasks = Schema.decodeUnknownSync(WorkflowViewTasksResultSchema)({
      page: [{ id: "t3", fields: { title: "three" }, at: { line: "triage" } }],
      isDone: false,
      continueCursor: "cur-1",
      splitCursor: "split-tasks-1",
      pageStatus: "SplitRequired",
    });
    expect(splitTasks.pageStatus).toEqual(Option.some("SplitRequired"));
    expect(splitTasks.splitCursor).toEqual(Option.some("split-tasks-1"));

    const recommendedTasks = Schema.decodeUnknownSync(WorkflowViewTasksResultSchema)({
      page: [],
      isDone: false,
      continueCursor: "cur-2",
      splitCursor: NULL,
      pageStatus: "SplitRecommended",
    });
    expect(recommendedTasks.pageStatus).toEqual(Option.some("SplitRecommended"));
    expect(recommendedTasks.splitCursor).toEqual(Option.none());

    const nullStatusTasks = Schema.decodeUnknownSync(WorkflowViewTasksResultSchema)({
      page: [],
      isDone: true,
      continueCursor: "",
      splitCursor: NULL,
      pageStatus: NULL,
    });
    expect(nullStatusTasks.pageStatus).toEqual(Option.none());
    expect(nullStatusTasks.splitCursor).toEqual(Option.none());

    const maybeSplitNotes = Schema.decodeUnknownSync(WorkflowViewTaskNotesResultSchema)({
      page: [{ workflow: "alpha", note: "note-1", at: 10 }],
      isDone: false,
      continueCursor: "nc-1",
      splitCursor: "split-notes-1",
      pageStatus: "SplitRequired",
    });
    expect(maybeSplitNotes).toEqual(
      Option.some({
        page: [{ workflow: "alpha", step: Option.none(), note: "note-1", at: 10, by: Option.none() }],
        isDone: false,
        continueCursor: "nc-1",
        splitCursor: Option.some("split-notes-1"),
        pageStatus: Option.some("SplitRequired"),
      }),
    );

    const maybeRecommendedNotes = Schema.decodeUnknownSync(WorkflowViewTaskNotesResultSchema)({
      page: [],
      isDone: false,
      continueCursor: "nc-2",
      splitCursor: NULL,
      pageStatus: "SplitRecommended",
    });
    expect(maybeRecommendedNotes).toEqual(
      Option.some({
        page: [],
        isDone: false,
        continueCursor: "nc-2",
        splitCursor: Option.none(),
        pageStatus: Option.some("SplitRecommended"),
      }),
    );

    const invalidStatusPage = { page: [], isDone: false, continueCursor: "c", pageStatus: "UnknownStatus" };
    expect(() => Schema.decodeUnknownSync(WorkflowViewTasksResultSchema)(invalidStatusPage)).toThrow();
    expect(() => Schema.decodeUnknownSync(WorkflowViewTaskNotesResultSchema)(invalidStatusPage)).toThrow();

    for (const answer of [
      { status: "moved", step: "merge" },
      { status: "running", step: "triage" },
      { status: "notFound" },
      { status: "refused", reason: "withdrawn" },
    ] as const) {
      expect(Schema.decodeUnknownSync(MoveTaskToResultSchema)(answer)).toEqual(answer);
    }
    expect(() => Schema.decodeUnknownSync(MoveTaskToResultSchema)({ status: "bogus" })).toThrow();
  });

  test("accepts ConvexHttpClient and minimal proxy runners", async () => {
    const acceptConvexHttpClient = (httpClient: ConvexHttpClient): WorkflowViewClient => createWorkflowViewClient(httpClient);
    expect(typeof acceptConvexHttpClient).toBe("function");

    const seen: Array<{ readonly kind: "query" | "mutation"; readonly name: string; readonly args: unknown }> = [];
    const proxy: WorkflowViewRunner = {
      query: async (reference: WorkflowViewQueryReference, args: WorkflowViewQueryArgs) => {
        const name = getFunctionName(reference);
        seen.push({ kind: "query", name, args });
        if (name.endsWith(":tasks")) return { page: [], isDone: true, continueCursor: "" };
        return NULL;
      },
      mutation: async (reference: WorkflowViewMutationReference, args: WorkflowViewMutationArgs) => {
        const name = getFunctionName(reference);
        seen.push({ kind: "mutation", name, args });
        if (name.endsWith(":createTask")) return { task: "t-proxy" };
        return { status: "moved", step: "review" };
      },
    };
    const client = createWorkflowViewClient(proxy, { module: "customView" });
    expect(await client.tasks({ ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS, workflow: "alpha", numItems: 10, sessionToken: "tok" })).toEqual({
      page: [],
      isDone: true,
      continueCursor: "",
      splitCursor: Option.none(),
      pageStatus: Option.none(),
    });
    expect(await client.task({ workflow: "alpha", task: "missing", sessionToken: "tok" })).toEqual(Option.none());
    expect(await client.createTask({ ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS, workflow: "alpha", fields: { title: "a" }, sessionToken: "tok" })).toEqual({
      task: "t-proxy",
    });
    expect(await client.moveTaskTo({ workflow: "alpha", task: "t-proxy", step: "review", sessionToken: "tok" })).toEqual({
      status: "moved",
      step: "review",
    });
    expect(seen.map(({ kind, name }) => `${kind}:${name}`)).toEqual([
      "query:customView:tasks",
      "query:customView:task",
      "mutation:customView:createTask",
      "mutation:customView:moveTaskTo",
    ]);

    const splitProxy: WorkflowViewRunner = {
      query: async (reference: WorkflowViewQueryReference) => {
        const name = getFunctionName(reference);
        if (name.endsWith(":tasks")) {
          return { page: [], isDone: false, continueCursor: "c-t", splitCursor: "s-t", pageStatus: "SplitRequired" };
        }
        if (name.endsWith(":taskNotes")) {
          return { page: [], isDone: false, continueCursor: "c-n", splitCursor: "s-n", pageStatus: "SplitRequired" };
        }
        return NULL;
      },
      mutation: async () => ({ status: "notFound" }),
    };
    const splitClient = createWorkflowViewClient(splitProxy);
    expect(await splitClient.tasks({ ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS, workflow: "alpha", numItems: 10, sessionToken: "tok" })).toEqual({
      page: [],
      isDone: false,
      continueCursor: "c-t",
      splitCursor: Option.some("s-t"),
      pageStatus: Option.some("SplitRequired"),
    });
    const maybeSplitNotesPage = await splitClient.taskNotes({
      ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
      workflow: "alpha",
      task: "t1",
      numItems: 10,
      sessionToken: "tok",
    });
    expect(maybeSplitNotesPage).toEqual(
      Option.some({
        page: [],
        isDone: false,
        continueCursor: "c-n",
        splitCursor: Option.some("s-n"),
        pageStatus: Option.some("SplitRequired"),
      }),
    );
  });
});

describe("authorized workflow task reads, creation, and step moves over real workflow-platform 7.3.0 component", () => {
  test("enforces workflows:read for reads, workflows:manage for writes, and refuses unauthorized, stranger, and compute tokens", async () => {
    const { client, ownerToken, readerToken, operatorToken, spectatorToken, otherOrgToken } = await startRealOrganization();

    const created = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "First task" },
      sessionToken: ownerToken,
    });

    // Reader (`workflows:read`) can call counts, task, tasks, and taskNotes.
    const counts = await client.counts({ workflow: "alpha", sessionToken: readerToken });
    expect(counts.lines.some((line) => line.tasks === 1)).toBe(true);
    const maybeTask = await client.task({ workflow: "alpha", task: created.task, sessionToken: readerToken });
    expect(Option.isSome(maybeTask)).toBe(true);
    const page = await client.tasks({ ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS, workflow: "alpha", numItems: 10, sessionToken: readerToken });
    expect(page.page.map(({ id }) => id)).toEqual([created.task]);
    const maybeNotes = await client.taskNotes({
      ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
      workflow: "alpha",
      task: created.task,
      numItems: 10,
      sessionToken: readerToken,
    });
    expect(maybeNotes).toEqual(Option.some({ page: [], isDone: true, continueCursor: "", splitCursor: Option.none(), pageStatus: Option.none() }));

    // Reader (`workflows:read` without `workflows:manage`) is refused on createTask and moveTaskTo.
    await expect(
      client.createTask({
        ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
        workflow: "alpha",
        fields: { title: "Blocked" },
        sessionToken: readerToken,
      }),
    ).rejects.toMatchObject(refused("WorkflowAccessRefused"));
    await expect(
      client.moveTaskTo({
        workflow: "alpha",
        task: created.task,
        step: "review",
        sessionToken: readerToken,
      }),
    ).rejects.toMatchObject(refused("WorkflowAccessRefused"));

    // Operator (`workflows:manage`) can create and move tasks.
    const operatorTask = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "Operator task" },
      sessionToken: operatorToken,
    });
    expect(await client.moveTaskTo({ workflow: "alpha", task: operatorTask.task, step: "review", sessionToken: operatorToken })).toEqual({
      status: "moved",
      step: "review",
    });

    // Spectator (no workflow capabilities), other-org session, invalid token, and compute worker token are refused on every operation.
    for (const badToken of [spectatorToken, otherOrgToken, "invalid-token", "jive_compute_fake_worker_token"]) {
      await expect(client.counts({ workflow: "alpha", sessionToken: badToken })).rejects.toMatchObject(refused("WorkflowAccessRefused"));
      await expect(client.task({ workflow: "alpha", task: created.task, sessionToken: badToken })).rejects.toMatchObject(refused("WorkflowAccessRefused"));
      await expect(
        client.tasks({
          ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS,
          workflow: "alpha",
          numItems: 10,
          sessionToken: badToken,
        }),
      ).rejects.toMatchObject(refused("WorkflowAccessRefused"));
      await expect(
        client.taskNotes({
          ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
          workflow: "alpha",
          task: created.task,
          numItems: 10,
          sessionToken: badToken,
        }),
      ).rejects.toMatchObject(refused("WorkflowAccessRefused"));
      await expect(
        client.createTask({
          ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
          workflow: "alpha",
          fields: { title: "Nope" },
          sessionToken: badToken,
        }),
      ).rejects.toMatchObject(refused("WorkflowAccessRefused"));
      await expect(
        client.moveTaskTo({
          workflow: "alpha",
          task: created.task,
          step: "review",
          sessionToken: badToken,
        }),
      ).rejects.toMatchObject(refused("WorkflowAccessRefused"));
    }
  });

  test("isolates tasks across workflows and refuses unregistered workflows", async () => {
    const { client, ownerToken, readerToken } = await startRealOrganization();

    const alphaTask = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "Only in alpha" },
      sessionToken: ownerToken,
    });

    // Cross-workflow task ID reads as absent and moves as notFound.
    expect(await client.task({ workflow: "beta", task: alphaTask.task, sessionToken: readerToken })).toEqual(Option.none());
    expect(
      await client.taskNotes({
        ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
        workflow: "beta",
        task: alphaTask.task,
        numItems: 10,
        sessionToken: readerToken,
      }),
    ).toEqual(Option.none());
    expect(await client.moveTaskTo({ workflow: "beta", task: alphaTask.task, step: "work", sessionToken: ownerToken })).toEqual({
      status: "notFound",
    });

    // Unregistered workflow is refused on every operation.
    await expect(client.counts({ workflow: "unknown", sessionToken: readerToken })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(client.task({ workflow: "unknown", task: alphaTask.task, sessionToken: readerToken })).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(
      client.tasks({
        ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS,
        workflow: "unknown",
        numItems: 10,
        sessionToken: readerToken,
      }),
    ).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(
      client.taskNotes({
        ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS,
        workflow: "unknown",
        task: alphaTask.task,
        numItems: 10,
        sessionToken: readerToken,
      }),
    ).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(
      client.createTask({
        ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
        workflow: "unknown",
        fields: { title: "x" },
        sessionToken: ownerToken,
      }),
    ).rejects.toMatchObject(refused("WorkflowNotRegistered"));
    await expect(
      client.moveTaskTo({
        workflow: "unknown",
        task: alphaTask.task,
        step: "work",
        sessionToken: ownerToken,
      }),
    ).rejects.toMatchObject(refused("WorkflowNotRegistered"));
  });

  test("validates createTask fields and event selection, and paginates tasks newest-first", async () => {
    const { client, ownerToken, readerToken } = await startRealOrganization();

    // Invalid task fields are rejected without creating a task.
    await expect(
      client.createTask({
        ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
        workflow: "alpha",
        fields: { title: "" },
        sessionToken: ownerToken,
      }),
    ).rejects.toMatchObject(refused("InvalidTaskFields"));
    await expect(
      client.createTask({
        ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
        workflow: "alpha",
        fields: {},
        sessionToken: ownerToken,
      }),
    ).rejects.toMatchObject(refused("InvalidTaskFields"));

    // Multi-event workflow refuses omitted event with EventNeeded naming the events, and succeeds when named.
    await expect(
      client.createTask({
        ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
        workflow: "multiEvent",
        fields: { title: "Ambiguous" },
        sessionToken: ownerToken,
      }),
    ).rejects.toMatchObject({ data: { tag: "EventNeeded", message: expect.stringContaining("direct, imported") } });
    const explicit = await client.createTask({
      workflow: "multiEvent",
      fields: { title: "Explicit event" },
      maybeEvent: Option.some("imported"),
      sessionToken: ownerToken,
    });
    expect(explicit.task.length).toBeGreaterThan(0);

    // Create three tasks in alpha and paginate 2 + 1 newest-first.
    const first = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "First" },
      sessionToken: ownerToken,
    });
    const second = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "Second" },
      sessionToken: ownerToken,
    });
    const third = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "Third" },
      sessionToken: ownerToken,
    });

    const page1 = await client.tasks({ ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS, workflow: "alpha", numItems: 2, sessionToken: readerToken });
    expect(page1.isDone).toBe(false);
    expect(page1.page.map(({ id }) => id)).toEqual([third.task, second.task]);
    expect(page1.page.map(({ fields }) => fields)).toEqual([{ title: "Third" }, { title: "Second" }]);

    const page2 = await client.tasks({
      workflow: "alpha",
      numItems: 2,
      maybeCursor: Option.some(page1.continueCursor),
      sessionToken: readerToken,
    });
    expect(page2.isDone).toBe(true);
    expect(page2.page).toMatchObject([{ id: first.task, at: { line: "event.arrive>step.triage" } }]);
  });

  test("preserves running-step refusal, supports manual-entry queue moves, rejects unknown steps and withdrawn tasks, and paginates taskNotes", async () => {
    const { app, client, ownerToken, readerToken, take, complete } = await startRealOrganization();

    const { task } = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "Move me" },
      sessionToken: ownerToken,
    });

    // Unknown step throws UnknownStep naming the workflow's steps.
    await expect(client.moveTaskTo({ workflow: "alpha", task, step: "nonexistent", sessionToken: ownerToken })).rejects.toMatchObject({
      data: { tag: "UnknownStep", message: expect.stringContaining("triage, review, merge") },
    });

    // While a step is running, moveTaskTo returns { status: "running", step } and leaves the task untouched.
    const taken = await take("alpha", "triage");
    expect(taken.task.id).toBe(task);
    expect(await client.moveTaskTo({ workflow: "alpha", task, step: "merge", sessionToken: ownerToken })).toEqual({
      status: "running",
      step: "triage",
    });
    const whileRunning = await client.tasks({ ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS, workflow: "alpha", numItems: 10, sessionToken: readerToken });
    expect(whileRunning.page).toMatchObject([{ id: task, at: { step: "triage" } }]);

    // Complete triage with a note; task is now waiting on the line into `review`.
    await complete("alpha", taken.run, "deep", "triage decided deep review");

    // Move to `merge`, which has two incoming lines (`triage.fast` and `review.done`), so it enters `manual:merge`.
    expect(await client.moveTaskTo({ workflow: "alpha", task, step: "merge", sessionToken: ownerToken })).toEqual({
      status: "moved",
      step: "merge",
    });
    const afterMove = await client.tasks({ ...WORKFLOW_VIEW_TASKS_CALL_DEFAULTS, workflow: "alpha", numItems: 10, sessionToken: readerToken });
    expect(afterMove.page).toMatchObject([{ id: task, at: { manual: "merge" } }]);
    const countsAfterMove = await client.counts({ workflow: "alpha", sessionToken: readerToken });
    expect(countsAfterMove.manual).toEqual(Option.some([{ step: "merge", tasks: 1 }]));

    // Paginate taskNotes 1 note per page: run note first, then manual-move note.
    const notes1 = Option.getOrThrow(
      await client.taskNotes({ ...WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS, workflow: "alpha", task, numItems: 1, sessionToken: readerToken }),
    );
    expect(notes1.isDone).toBe(false);
    expect(notes1.page).toMatchObject([{ workflow: "alpha", step: Option.some("triage"), note: "triage decided deep review" }]);

    const notes2 = Option.getOrThrow(
      await client.taskNotes({
        workflow: "alpha",
        task,
        numItems: 1,
        maybeCursor: Option.some(notes1.continueCursor),
        sessionToken: readerToken,
      }),
    );
    expect(notes2.isDone).toBe(true);
    expect(notes2.page).toMatchObject([{ workflow: "alpha", step: Option.none(), note: expect.stringContaining("moved by hand to step merge") }]);

    // Withdrawn task refuses moveTaskTo with { status: "refused", reason }.
    const withdrawn = await client.createTask({
      ...WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS,
      workflow: "alpha",
      fields: { title: "Cancel me" },
      sessionToken: ownerToken,
    });
    await app.mutation(componentFunction<"mutation">(componentsGeneric(), { mount: "alpha", module: "tasks", name: "withdraw" }), {
      task: withdrawn.task,
      endState: "cancelled",
      note: "cancelled by test",
    });
    expect(await client.moveTaskTo({ workflow: "alpha", task: withdrawn.task, step: "merge", sessionToken: ownerToken })).toEqual({
      status: "refused",
      reason: expect.stringContaining("withdrawn to cancelled"),
    });
  });
});
