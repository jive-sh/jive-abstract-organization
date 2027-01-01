import { makeFunctionReference, paginationOptsValidator, type FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Schema } from "effect";

/** Default Convex module name exporting `workflowViewFunctions` (matches generated `convex/workflowView.ts`). */
export const DEFAULT_WORKFLOW_VIEW_MODULE = "workflowView";

/** Canonical public Convex query/mutation paths for the six CLI workflow view operations. */
export const WORKFLOW_VIEW_COUNTS_QUERY = `${DEFAULT_WORKFLOW_VIEW_MODULE}:counts` as const;
export const WORKFLOW_VIEW_TASK_QUERY = `${DEFAULT_WORKFLOW_VIEW_MODULE}:task` as const;
export const WORKFLOW_VIEW_TASKS_QUERY = `${DEFAULT_WORKFLOW_VIEW_MODULE}:tasks` as const;
export const WORKFLOW_VIEW_TASK_NOTES_QUERY = `${DEFAULT_WORKFLOW_VIEW_MODULE}:taskNotes` as const;
export const WORKFLOW_VIEW_CREATE_TASK_MUTATION = `${DEFAULT_WORKFLOW_VIEW_MODULE}:createTask` as const;
export const WORKFLOW_VIEW_MOVE_TASK_TO_MUTATION = `${DEFAULT_WORKFLOW_VIEW_MODULE}:moveTaskTo` as const;

export type WorkflowPaginationOpts = Infer<typeof paginationOptsValidator>;

/** Effect Schema codec for Convex `paginationOpts`, representing a null initial cursor as `Option.none()`. */
export const WorkflowPaginationOptsSchema = Schema.Struct({
  numItems: Schema.Number,
  cursor: Schema.OptionFromNullOr(Schema.String),
});
export type DecodedWorkflowPaginationOpts = typeof WorkflowPaginationOptsSchema.Type;

export const workflowViewCountsArgsFields = {
  workflow: v.string(),
  sessionToken: v.string(),
};
export const workflowViewCountsArgsValidator = v.object(workflowViewCountsArgsFields);
export type WorkflowViewCountsArgs = Infer<typeof workflowViewCountsArgsValidator>;

export const WorkflowViewCountsArgsSchema = Schema.Struct({
  workflow: Schema.String,
  sessionToken: Schema.String,
});
export type DecodedWorkflowViewCountsArgs = typeof WorkflowViewCountsArgsSchema.Type;

export const workflowCountsStepValidator = v.object({
  step: v.string(),
  tasks: v.number(),
  blockedReason: v.optional(v.string()),
  modelPriority: v.optional(v.array(v.string())),
});
export type WorkflowCountsStep = Infer<typeof workflowCountsStepValidator>;

export const workflowCountsResultValidator = v.object({
  lines: v.array(v.object({ line: v.string(), tasks: v.number() })),
  steps: v.array(workflowCountsStepValidator),
  ends: v.array(v.object({ end: v.string(), tasks: v.number() })),
  budgets: v.object({
    agents: v.object({ inUse: v.number(), limit: v.number() }),
    cpu: v.object({ inUse: v.number(), limit: v.number() }),
  }),
  runLimit: v.object({
    inProgress: v.number(),
    limit: v.union(v.number(), v.null()),
    overridden: v.boolean(),
    per: v.union(v.object({ field: v.string(), limit: v.number() }), v.null()),
  }),
  manual: v.optional(v.array(v.object({ step: v.string(), tasks: v.number() }))),
});
export type WorkflowCountsResult = Infer<typeof workflowCountsResultValidator>;

export const WorkflowCountsStepSchema = Schema.Struct({
  step: Schema.String,
  tasks: Schema.Number,
  blockedReason: Schema.OptionFromOptionalKey(Schema.String),
  modelPriority: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
});
export type DecodedWorkflowCountsStep = typeof WorkflowCountsStepSchema.Type;

/** Effect Schema codec for `workflowView:counts` responses. */
export const WorkflowCountsResultSchema = Schema.Struct({
  lines: Schema.Array(Schema.Struct({ line: Schema.String, tasks: Schema.Number })),
  steps: Schema.Array(WorkflowCountsStepSchema),
  ends: Schema.Array(Schema.Struct({ end: Schema.String, tasks: Schema.Number })),
  budgets: Schema.Struct({
    agents: Schema.Struct({ inUse: Schema.Number, limit: Schema.Number }),
    cpu: Schema.Struct({ inUse: Schema.Number, limit: Schema.Number }),
  }),
  runLimit: Schema.Struct({
    inProgress: Schema.Number,
    limit: Schema.OptionFromNullOr(Schema.Number),
    overridden: Schema.Boolean,
    per: Schema.OptionFromNullOr(Schema.Struct({ field: Schema.String, limit: Schema.Number })),
  }),
  manual: Schema.OptionFromOptionalKey(Schema.Array(Schema.Struct({ step: Schema.String, tasks: Schema.Number }))),
});
export type DecodedWorkflowCountsResult = typeof WorkflowCountsResultSchema.Type;

export const workflowViewTaskArgsFields = {
  workflow: v.string(),
  task: v.string(),
  sessionToken: v.string(),
};
export const workflowViewTaskArgsValidator = v.object(workflowViewTaskArgsFields);
export type WorkflowViewTaskArgs = Infer<typeof workflowViewTaskArgsValidator>;

export const WorkflowViewTaskArgsSchema = Schema.Struct({
  workflow: Schema.String,
  task: Schema.String,
  sessionToken: Schema.String,
});
export type DecodedWorkflowViewTaskArgs = typeof WorkflowViewTaskArgsSchema.Type;

export const workflowTaskFileValidator = v.object({ name: v.string(), ref: v.string() });
export type WorkflowTaskFile = Infer<typeof workflowTaskFileValidator>;

export const workflowTaskWithdrawalValidator = v.object({ endState: v.string(), at: v.number(), note: v.string() });
export type WorkflowTaskWithdrawal = Infer<typeof workflowTaskWithdrawalValidator>;

export const workflowTaskParentValidator = v.object({
  workflow: v.string(),
  step: v.string(),
  task: v.string(),
  flow: v.string(),
  entryIndex: v.number(),
});
export type WorkflowTaskParent = Infer<typeof workflowTaskParentValidator>;

export const workflowTaskAffinityBranchValidator = v.object({ repo: v.string(), branch: v.string() });
export type WorkflowTaskAffinityBranch = Infer<typeof workflowTaskAffinityBranchValidator>;

export const workflowTaskStepSpendValidator = v.object({
  fresh: v.number(),
  cacheWrite: v.number(),
  cacheRead: v.number(),
  output: v.number(),
  requests: v.number(),
  costUsd: v.number(),
  compiles: v.number(),
});
export type WorkflowTaskStepSpend = Infer<typeof workflowTaskStepSpendValidator>;

export const workflowTaskStepUsedValidator = v.object({
  ownCpuSeconds: v.number(),
  childCpuSeconds: v.number(),
  peakMemoryMb: v.number(),
  filesWritten: v.number(),
});
export type WorkflowTaskStepUsed = Infer<typeof workflowTaskStepUsedValidator>;

export const workflowTaskModelChoiceValidator = v.object({ model: v.string(), connector: v.string() });
export type WorkflowTaskModelChoice = Infer<typeof workflowTaskModelChoiceValidator>;

export const workflowTaskSkippedOtherValidator = v.object({ workflow: v.string(), task: v.string(), reason: v.string() });
export type WorkflowTaskSkippedOther = Infer<typeof workflowTaskSkippedOtherValidator>;

export const workflowTaskStepRunValidator = v.object({
  step: v.string(),
  status: v.string(),
  worker: v.optional(v.string()),
  startedAt: v.number(),
  endedAt: v.optional(v.number()),
  endState: v.optional(v.string()),
  error: v.optional(v.string()),
  call: v.number(),
  version: v.string(),
  spend: workflowTaskStepSpendValidator,
  used: workflowTaskStepUsedValidator,
  agent: v.optional(v.string()),
  modelChoice: v.optional(workflowTaskModelChoiceValidator),
  files: v.array(v.string()),
  note: v.optional(v.string()),
  transcripts: v.array(workflowTaskFileValidator),
  skippedOthers: v.optional(v.array(workflowTaskSkippedOtherValidator)),
});
export type WorkflowTaskStepRun = Infer<typeof workflowTaskStepRunValidator>;

export const workflowTaskRecordValidator = v.object({
  id: v.string(),
  createdAt: v.optional(v.number()),
  workflow: v.string(),
  fields: v.any(),
  files: v.array(workflowTaskFileValidator),
  endedAs: v.optional(v.string()),
  withdrawn: v.optional(workflowTaskWithdrawalValidator),
  parent: v.optional(workflowTaskParentValidator),
  affinityBranch: v.optional(workflowTaskAffinityBranchValidator),
  places: v.array(v.object({ startedBy: v.string(), place: v.string() })),
  stepRuns: v.array(workflowTaskStepRunValidator),
  olderStepRunsLeftOut: v.optional(v.literal(true)),
});
export type WorkflowTaskRecord = Infer<typeof workflowTaskRecordValidator>;

export const workflowViewTaskResultValidator = v.union(v.null(), workflowTaskRecordValidator);
export type WorkflowViewTaskResult = Infer<typeof workflowViewTaskResultValidator>;

export const WorkflowTaskFileSchema = Schema.Struct({ name: Schema.String, ref: Schema.String });
export const WorkflowTaskWithdrawalSchema = Schema.Struct({ endState: Schema.String, at: Schema.Number, note: Schema.String });
export const WorkflowTaskParentSchema = Schema.Struct({
  workflow: Schema.String,
  step: Schema.String,
  task: Schema.String,
  flow: Schema.String,
  entryIndex: Schema.Number,
});
export const WorkflowTaskAffinityBranchSchema = Schema.Struct({ repo: Schema.String, branch: Schema.String });
export const WorkflowTaskStepSpendSchema = Schema.Struct({
  fresh: Schema.Number,
  cacheWrite: Schema.Number,
  cacheRead: Schema.Number,
  output: Schema.Number,
  requests: Schema.Number,
  costUsd: Schema.Number,
  compiles: Schema.Number,
});
export const WorkflowTaskStepUsedSchema = Schema.Struct({
  ownCpuSeconds: Schema.Number,
  childCpuSeconds: Schema.Number,
  peakMemoryMb: Schema.Number,
  filesWritten: Schema.Number,
});
export const WorkflowTaskModelChoiceSchema = Schema.Struct({ model: Schema.String, connector: Schema.String });
export const WorkflowTaskSkippedOtherSchema = Schema.Struct({ workflow: Schema.String, task: Schema.String, reason: Schema.String });

export const WorkflowTaskStepRunSchema = Schema.Struct({
  step: Schema.String,
  status: Schema.String,
  worker: Schema.OptionFromOptionalKey(Schema.String),
  startedAt: Schema.Number,
  endedAt: Schema.OptionFromOptionalKey(Schema.Number),
  endState: Schema.OptionFromOptionalKey(Schema.String),
  error: Schema.OptionFromOptionalKey(Schema.String),
  call: Schema.Number,
  version: Schema.String,
  spend: WorkflowTaskStepSpendSchema,
  used: WorkflowTaskStepUsedSchema,
  agent: Schema.OptionFromOptionalKey(Schema.String),
  modelChoice: Schema.OptionFromOptionalKey(WorkflowTaskModelChoiceSchema),
  files: Schema.Array(Schema.String),
  note: Schema.OptionFromOptionalKey(Schema.String),
  transcripts: Schema.Array(WorkflowTaskFileSchema),
  skippedOthers: Schema.OptionFromOptionalKey(Schema.Array(WorkflowTaskSkippedOtherSchema)),
});
export type DecodedWorkflowTaskStepRun = typeof WorkflowTaskStepRunSchema.Type;

export const WorkflowTaskRecordSchema = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.OptionFromOptionalKey(Schema.Number),
  workflow: Schema.String,
  fields: Schema.Unknown,
  files: Schema.Array(WorkflowTaskFileSchema),
  endedAs: Schema.OptionFromOptionalKey(Schema.String),
  withdrawn: Schema.OptionFromOptionalKey(WorkflowTaskWithdrawalSchema),
  parent: Schema.OptionFromOptionalKey(WorkflowTaskParentSchema),
  affinityBranch: Schema.OptionFromOptionalKey(WorkflowTaskAffinityBranchSchema),
  places: Schema.Array(Schema.Struct({ startedBy: Schema.String, place: Schema.String })),
  stepRuns: Schema.Array(WorkflowTaskStepRunSchema),
  olderStepRunsLeftOut: Schema.OptionFromOptionalKey(Schema.Literal(true)),
});
export type DecodedWorkflowTaskRecord = typeof WorkflowTaskRecordSchema.Type;

/** Effect Schema codec for `workflowView:task` responses (`Option.none()` when no such task exists in `workflow`). */
export const WorkflowViewTaskResultSchema = Schema.OptionFromNullOr(WorkflowTaskRecordSchema);
export type DecodedWorkflowViewTaskResult = typeof WorkflowViewTaskResultSchema.Type;

/** Where a task currently sits (`line`, `step`, `end`, or `manual` entry queue of a multi-input step). */
export const workflowTaskLocationValidator = v.union(
  v.object({ line: v.string() }),
  v.object({ step: v.string() }),
  v.object({ end: v.string() }),
  v.object({ manual: v.string() }),
);
export type WorkflowTaskLocation = Infer<typeof workflowTaskLocationValidator>;

export const WorkflowTaskLocationSchema = Schema.Union([
  Schema.Struct({ line: Schema.String }),
  Schema.Struct({ step: Schema.String }),
  Schema.Struct({ end: Schema.String }),
  Schema.Struct({ manual: Schema.String }),
]);
export type DecodedWorkflowTaskLocation = typeof WorkflowTaskLocationSchema.Type;

export const workflowViewTasksArgsFields = {
  workflow: v.string(),
  paginationOpts: paginationOptsValidator,
  sessionToken: v.string(),
};
export const workflowViewTasksArgsValidator = v.object(workflowViewTasksArgsFields);
export type WorkflowViewTasksArgs = Infer<typeof workflowViewTasksArgsValidator>;

export const WorkflowViewTasksArgsSchema = Schema.Struct({
  workflow: Schema.String,
  paginationOpts: WorkflowPaginationOptsSchema,
  sessionToken: Schema.String,
});
export type DecodedWorkflowViewTasksArgs = typeof WorkflowViewTasksArgsSchema.Type;

export const workflowTaskSummaryValidator = v.object({
  id: v.string(),
  createdAt: v.optional(v.number()),
  fields: v.any(),
  endedAs: v.optional(v.string()),
  at: workflowTaskLocationValidator,
});
export type WorkflowTaskSummary = Infer<typeof workflowTaskSummaryValidator>;

/** Convex pagination split status preserved on paginated query results (`SplitRecommended` or `SplitRequired`). */
export const workflowPaginationStatusValidator = v.union(v.literal("SplitRecommended"), v.literal("SplitRequired"));
export type WorkflowPaginationStatus = Infer<typeof workflowPaginationStatusValidator>;

/** Effect Schema codec for Convex pagination split status (`SplitRecommended` or `SplitRequired`). */
export const WorkflowPaginationStatusSchema = Schema.Union([Schema.Literal("SplitRecommended"), Schema.Literal("SplitRequired")]);

export const workflowViewTasksResultValidator = v.object({
  page: v.array(workflowTaskSummaryValidator),
  isDone: v.boolean(),
  continueCursor: v.string(),
  splitCursor: v.optional(v.union(v.string(), v.null())),
  pageStatus: v.optional(v.union(workflowPaginationStatusValidator, v.null())),
});
export type WorkflowViewTasksResult = Infer<typeof workflowViewTasksResultValidator>;

export const WorkflowTaskSummarySchema = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.OptionFromOptionalKey(Schema.Number),
  fields: Schema.Unknown,
  endedAs: Schema.OptionFromOptionalKey(Schema.String),
  at: WorkflowTaskLocationSchema,
});
export type DecodedWorkflowTaskSummary = typeof WorkflowTaskSummarySchema.Type;

/** Effect Schema codec for `workflowView:tasks` paginated responses (newest first), preserving Convex split metadata. */
export const WorkflowViewTasksResultSchema = Schema.Struct({
  page: Schema.Array(WorkflowTaskSummarySchema),
  isDone: Schema.Boolean,
  continueCursor: Schema.String,
  splitCursor: Schema.OptionFromOptionalNullOr(Schema.String),
  pageStatus: Schema.OptionFromOptionalNullOr(WorkflowPaginationStatusSchema),
});
export type DecodedWorkflowViewTasksResult = typeof WorkflowViewTasksResultSchema.Type;

export const workflowViewTaskNotesArgsFields = {
  workflow: v.string(),
  task: v.string(),
  paginationOpts: paginationOptsValidator,
  sessionToken: v.string(),
};
export const workflowViewTaskNotesArgsValidator = v.object(workflowViewTaskNotesArgsFields);
export type WorkflowViewTaskNotesArgs = Infer<typeof workflowViewTaskNotesArgsValidator>;

export const WorkflowViewTaskNotesArgsSchema = Schema.Struct({
  workflow: Schema.String,
  task: Schema.String,
  paginationOpts: WorkflowPaginationOptsSchema,
  sessionToken: Schema.String,
});
export type DecodedWorkflowViewTaskNotesArgs = typeof WorkflowViewTaskNotesArgsSchema.Type;

export const workflowNoteWriterValidator = v.object({
  workflow: v.string(),
  step: v.string(),
  task: v.string(),
});
export type WorkflowNoteWriter = Infer<typeof workflowNoteWriterValidator>;

export const workflowTaskNoteValidator = v.object({
  workflow: v.string(),
  step: v.optional(v.string()),
  note: v.string(),
  at: v.number(),
  by: v.optional(workflowNoteWriterValidator),
});
export type WorkflowTaskNote = Infer<typeof workflowTaskNoteValidator>;

export const workflowTaskNotesPageValidator = v.object({
  page: v.array(workflowTaskNoteValidator),
  isDone: v.boolean(),
  continueCursor: v.string(),
  splitCursor: v.optional(v.union(v.string(), v.null())),
  pageStatus: v.optional(v.union(workflowPaginationStatusValidator, v.null())),
});
export type WorkflowTaskNotesPage = Infer<typeof workflowTaskNotesPageValidator>;

export const workflowViewTaskNotesResultValidator = v.union(v.null(), workflowTaskNotesPageValidator);
export type WorkflowViewTaskNotesResult = Infer<typeof workflowViewTaskNotesResultValidator>;

export const WorkflowNoteWriterSchema = Schema.Struct({
  workflow: Schema.String,
  step: Schema.String,
  task: Schema.String,
});
export type DecodedWorkflowNoteWriter = typeof WorkflowNoteWriterSchema.Type;

export const WorkflowTaskNoteSchema = Schema.Struct({
  workflow: Schema.String,
  step: Schema.OptionFromOptionalKey(Schema.String),
  note: Schema.String,
  at: Schema.Number,
  by: Schema.OptionFromOptionalKey(WorkflowNoteWriterSchema),
});
export type DecodedWorkflowTaskNote = typeof WorkflowTaskNoteSchema.Type;

/**
 * Effect Schema codec for a page of notes from `workflowView:taskNotes`. Notes page in record creation order
 * (run notes where their run started, left notes where they were left), preserving Convex split metadata.
 */
export const WorkflowTaskNotesPageSchema = Schema.Struct({
  page: Schema.Array(WorkflowTaskNoteSchema),
  isDone: Schema.Boolean,
  continueCursor: Schema.String,
  splitCursor: Schema.OptionFromOptionalNullOr(Schema.String),
  pageStatus: Schema.OptionFromOptionalNullOr(WorkflowPaginationStatusSchema),
});
export type DecodedWorkflowTaskNotesPage = typeof WorkflowTaskNotesPageSchema.Type;

/** Effect Schema codec for `workflowView:taskNotes` responses (`Option.none()` when no such task exists in `workflow`). */
export const WorkflowViewTaskNotesResultSchema = Schema.OptionFromNullOr(WorkflowTaskNotesPageSchema);
export type DecodedWorkflowViewTaskNotesResult = typeof WorkflowViewTaskNotesResultSchema.Type;

export const workflowViewCreateTaskArgsFields = {
  workflow: v.string(),
  fields: v.any(),
  event: v.optional(v.string()),
  sessionToken: v.string(),
};
export const workflowViewCreateTaskArgsValidator = v.object(workflowViewCreateTaskArgsFields);
export type WorkflowViewCreateTaskArgs = Infer<typeof workflowViewCreateTaskArgsValidator>;

export const WorkflowViewCreateTaskArgsSchema = Schema.Struct({
  workflow: Schema.String,
  fields: Schema.Unknown,
  event: Schema.OptionFromOptionalKey(Schema.String),
  sessionToken: Schema.String,
});
export type DecodedWorkflowViewCreateTaskArgs = typeof WorkflowViewCreateTaskArgsSchema.Type;

export const workflowViewCreateTaskResultValidator = v.object({ task: v.string() });
export type WorkflowViewCreateTaskResult = Infer<typeof workflowViewCreateTaskResultValidator>;

/** Effect Schema codec for `workflowView:createTask` responses. */
export const WorkflowViewCreateTaskResultSchema = Schema.Struct({ task: Schema.String });
export type DecodedWorkflowViewCreateTaskResult = typeof WorkflowViewCreateTaskResultSchema.Type;

export const workflowViewMoveTaskToArgsFields = {
  workflow: v.string(),
  task: v.string(),
  step: v.string(),
  sessionToken: v.string(),
};
export const workflowViewMoveTaskToArgsValidator = v.object(workflowViewMoveTaskToArgsFields);
export type WorkflowViewMoveTaskToArgs = Infer<typeof workflowViewMoveTaskToArgsValidator>;

export const WorkflowViewMoveTaskToArgsSchema = Schema.Struct({
  workflow: Schema.String,
  task: Schema.String,
  step: Schema.String,
  sessionToken: Schema.String,
});
export type DecodedWorkflowViewMoveTaskToArgs = typeof WorkflowViewMoveTaskToArgsSchema.Type;

export const moveTaskToResultValidator = v.union(
  v.object({ status: v.literal("moved"), step: v.string() }),
  v.object({ status: v.literal("running"), step: v.string() }),
  v.object({ status: v.literal("notFound") }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
export type MoveTaskToResult = Infer<typeof moveTaskToResultValidator>;

export const MoveTaskToMovedResultSchema = Schema.Struct({ status: Schema.Literal("moved"), step: Schema.String });
export const MoveTaskToRunningResultSchema = Schema.Struct({ status: Schema.Literal("running"), step: Schema.String });
export const MoveTaskToNotFoundResultSchema = Schema.Struct({ status: Schema.Literal("notFound") });
export const MoveTaskToRefusedResultSchema = Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String });

/** Effect Schema codec for `workflowView:moveTaskTo` responses (`moved`, `running`, `notFound`, `refused`). */
export const MoveTaskToResultSchema = Schema.Union([
  MoveTaskToMovedResultSchema,
  MoveTaskToRunningResultSchema,
  MoveTaskToNotFoundResultSchema,
  MoveTaskToRefusedResultSchema,
]);
export type DecodedMoveTaskToResult = typeof MoveTaskToResultSchema.Type;

/** Typed Convex public function references for the six CLI workflow view operations. */
export type WorkflowViewCountsReference = FunctionReference<"query", "public", WorkflowViewCountsArgs, WorkflowCountsResult>;
export type WorkflowViewTaskReference = FunctionReference<"query", "public", WorkflowViewTaskArgs, WorkflowViewTaskResult>;
export type WorkflowViewTasksReference = FunctionReference<"query", "public", WorkflowViewTasksArgs, WorkflowViewTasksResult>;
export type WorkflowViewTaskNotesReference = FunctionReference<"query", "public", WorkflowViewTaskNotesArgs, WorkflowViewTaskNotesResult>;
export type WorkflowViewCreateTaskReference = FunctionReference<"mutation", "public", WorkflowViewCreateTaskArgs, WorkflowViewCreateTaskResult>;
export type WorkflowViewMoveTaskToReference = FunctionReference<"mutation", "public", WorkflowViewMoveTaskToArgs, MoveTaskToResult>;

export type WorkflowViewQueryReference = WorkflowViewCountsReference | WorkflowViewTaskReference | WorkflowViewTasksReference | WorkflowViewTaskNotesReference;
export type WorkflowViewQueryArgs = WorkflowViewCountsArgs | WorkflowViewTaskArgs | WorkflowViewTasksArgs | WorkflowViewTaskNotesArgs;
export type WorkflowViewMutationReference = WorkflowViewCreateTaskReference | WorkflowViewMoveTaskToReference;
export type WorkflowViewMutationArgs = WorkflowViewCreateTaskArgs | WorkflowViewMoveTaskToArgs;

export interface WorkflowViewReferences {
  readonly counts: WorkflowViewCountsReference;
  readonly task: WorkflowViewTaskReference;
  readonly tasks: WorkflowViewTasksReference;
  readonly taskNotes: WorkflowViewTaskNotesReference;
  readonly createTask: WorkflowViewCreateTaskReference;
  readonly moveTaskTo: WorkflowViewMoveTaskToReference;
}

export const workflowViewCountsReference = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewCountsReference =>
  makeFunctionReference<"query", WorkflowViewCountsArgs, WorkflowCountsResult>(`${module}:counts`);

export const workflowViewTaskReference = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewTaskReference =>
  makeFunctionReference<"query", WorkflowViewTaskArgs, WorkflowViewTaskResult>(`${module}:task`);

export const workflowViewTasksReference = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewTasksReference =>
  makeFunctionReference<"query", WorkflowViewTasksArgs, WorkflowViewTasksResult>(`${module}:tasks`);

export const workflowViewTaskNotesReference = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewTaskNotesReference =>
  makeFunctionReference<"query", WorkflowViewTaskNotesArgs, WorkflowViewTaskNotesResult>(`${module}:taskNotes`);

export const workflowViewCreateTaskReference = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewCreateTaskReference =>
  makeFunctionReference<"mutation", WorkflowViewCreateTaskArgs, WorkflowViewCreateTaskResult>(`${module}:createTask`);

export const workflowViewMoveTaskToReference = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewMoveTaskToReference =>
  makeFunctionReference<"mutation", WorkflowViewMoveTaskToArgs, MoveTaskToResult>(`${module}:moveTaskTo`);

/** Builds typed Convex function references for all six CLI workflow view operations under `module` (default `"workflowView"`). */
export const workflowViewReferences = (module = DEFAULT_WORKFLOW_VIEW_MODULE): WorkflowViewReferences => ({
  counts: workflowViewCountsReference(module),
  task: workflowViewTaskReference(module),
  tasks: workflowViewTasksReference(module),
  taskNotes: workflowViewTaskNotesReference(module),
  createTask: workflowViewCreateTaskReference(module),
  moveTaskTo: workflowViewMoveTaskToReference(module),
});

/** Default typed Convex function references under `DEFAULT_WORKFLOW_VIEW_MODULE` (`"workflowView"`). */
export const workflowViewCounts: WorkflowViewCountsReference = workflowViewCountsReference();
export const workflowViewTask: WorkflowViewTaskReference = workflowViewTaskReference();
export const workflowViewTasks: WorkflowViewTasksReference = workflowViewTasksReference();
export const workflowViewTaskNotes: WorkflowViewTaskNotesReference = workflowViewTaskNotesReference();
export const workflowViewCreateTask: WorkflowViewCreateTaskReference = workflowViewCreateTaskReference();
export const workflowViewMoveTaskTo: WorkflowViewMoveTaskToReference = workflowViewMoveTaskToReference();

/**
 * Minimal Convex query/mutation runner accepted by `createWorkflowViewClient`.
 * Compatible with `ConvexHttpClient`, `convex-test`, and `jive-daemon` proxies.
 */
export interface WorkflowViewRunner {
  query(reference: WorkflowViewCountsReference, args: WorkflowViewCountsArgs): Promise<unknown>;
  query(reference: WorkflowViewTaskReference, args: WorkflowViewTaskArgs): Promise<unknown>;
  query(reference: WorkflowViewTasksReference, args: WorkflowViewTasksArgs): Promise<unknown>;
  query(reference: WorkflowViewTaskNotesReference, args: WorkflowViewTaskNotesArgs): Promise<unknown>;
  mutation(reference: WorkflowViewCreateTaskReference, args: WorkflowViewCreateTaskArgs): Promise<unknown>;
  mutation(reference: WorkflowViewMoveTaskToReference, args: WorkflowViewMoveTaskToArgs): Promise<unknown>;
}

export interface WorkflowViewCountsCall {
  readonly workflow: string;
  readonly sessionToken: string;
}

export interface WorkflowViewTaskCall {
  readonly workflow: string;
  readonly task: string;
  readonly sessionToken: string;
}

export interface WorkflowViewTasksCall {
  readonly workflow: string;
  readonly numItems: number;
  readonly maybeCursor: Option.Option<string>;
  readonly sessionToken: string;
}

export const WORKFLOW_VIEW_TASKS_CALL_DEFAULTS: Pick<WorkflowViewTasksCall, "maybeCursor"> = {
  maybeCursor: Option.none(),
};

export interface WorkflowViewTaskNotesCall {
  readonly workflow: string;
  readonly task: string;
  readonly numItems: number;
  readonly maybeCursor: Option.Option<string>;
  readonly sessionToken: string;
}

export const WORKFLOW_VIEW_TASK_NOTES_CALL_DEFAULTS: Pick<WorkflowViewTaskNotesCall, "maybeCursor"> = {
  maybeCursor: Option.none(),
};

export interface WorkflowViewCreateTaskCall {
  readonly workflow: string;
  readonly fields: unknown;
  readonly maybeEvent: Option.Option<string>;
  readonly sessionToken: string;
}

export const WORKFLOW_VIEW_CREATE_TASK_CALL_DEFAULTS: Pick<WorkflowViewCreateTaskCall, "maybeEvent"> = {
  maybeEvent: Option.none(),
};

export interface WorkflowViewMoveTaskToCall {
  readonly workflow: string;
  readonly task: string;
  readonly step: string;
  readonly sessionToken: string;
}

export interface WorkflowViewClientOptions {
  /** Convex module exporting `workflowViewFunctions` (defaults to `DEFAULT_WORKFLOW_VIEW_MODULE`, `"workflowView"`). */
  readonly module: string;
}

export const WORKFLOW_VIEW_CLIENT_DEFAULTS: WorkflowViewClientOptions = {
  module: DEFAULT_WORKFLOW_VIEW_MODULE,
};

export interface WorkflowViewClient {
  readonly references: WorkflowViewReferences;
  readonly counts: (call: WorkflowViewCountsCall) => Promise<DecodedWorkflowCountsResult>;
  readonly task: (call: WorkflowViewTaskCall) => Promise<DecodedWorkflowViewTaskResult>;
  readonly tasks: (call: WorkflowViewTasksCall) => Promise<DecodedWorkflowViewTasksResult>;
  readonly taskNotes: (call: WorkflowViewTaskNotesCall) => Promise<DecodedWorkflowViewTaskNotesResult>;
  readonly createTask: (call: WorkflowViewCreateTaskCall) => Promise<DecodedWorkflowViewCreateTaskResult>;
  readonly moveTaskTo: (call: WorkflowViewMoveTaskToCall) => Promise<DecodedMoveTaskToResult>;
}

/** Encodes a page size and optional cursor into Convex `paginationOpts` (sending `null` for `Option.none()`). */
export const encodeWorkflowPaginationOpts = (numItems: number, maybeCursor: Option.Option<string>): WorkflowPaginationOpts =>
  Schema.encodeSync(WorkflowPaginationOptsSchema)({
    numItems,
    cursor: maybeCursor,
  });

/** Encodes a `WorkflowViewTasksCall` into wire `WorkflowViewTasksArgs`. */
export const encodeWorkflowViewTasksArgs = (call: WorkflowViewTasksCall): WorkflowViewTasksArgs =>
  Schema.encodeSync(WorkflowViewTasksArgsSchema)({
    workflow: call.workflow,
    paginationOpts: { numItems: call.numItems, cursor: call.maybeCursor },
    sessionToken: call.sessionToken,
  });

/** Encodes a `WorkflowViewTaskNotesCall` into wire `WorkflowViewTaskNotesArgs`. */
export const encodeWorkflowViewTaskNotesArgs = (call: WorkflowViewTaskNotesCall): WorkflowViewTaskNotesArgs =>
  Schema.encodeSync(WorkflowViewTaskNotesArgsSchema)({
    workflow: call.workflow,
    task: call.task,
    paginationOpts: { numItems: call.numItems, cursor: call.maybeCursor },
    sessionToken: call.sessionToken,
  });

/** Encodes a `WorkflowViewCreateTaskCall` into wire `WorkflowViewCreateTaskArgs`, omitting `event` when absent. */
export const encodeWorkflowViewCreateTaskArgs = (call: WorkflowViewCreateTaskCall): WorkflowViewCreateTaskArgs =>
  Schema.encodeSync(WorkflowViewCreateTaskArgsSchema)({
    workflow: call.workflow,
    fields: call.fields,
    event: call.maybeEvent,
    sessionToken: call.sessionToken,
  });

/**
 * Creates a reusable typed client for the six CLI workflow view operations (`counts`, `task`, `tasks`, `taskNotes`,
 * `createTask`, `moveTaskTo`) over any minimal Convex runner (`ConvexHttpClient`, `convex-test`, or a proxy).
 */
export const createWorkflowViewClient = (
  runner: WorkflowViewRunner,
  options: WorkflowViewClientOptions = WORKFLOW_VIEW_CLIENT_DEFAULTS,
): WorkflowViewClient => {
  const references = workflowViewReferences(options.module);
  return {
    references,
    counts: async (call) => {
      const raw = await runner.query(references.counts, { workflow: call.workflow, sessionToken: call.sessionToken });
      return Schema.decodeUnknownSync(WorkflowCountsResultSchema)(raw);
    },
    task: async (call) => {
      const raw = await runner.query(references.task, { workflow: call.workflow, task: call.task, sessionToken: call.sessionToken });
      return Schema.decodeUnknownSync(WorkflowViewTaskResultSchema)(raw);
    },
    tasks: async (call) => {
      const raw = await runner.query(references.tasks, encodeWorkflowViewTasksArgs(call));
      return Schema.decodeUnknownSync(WorkflowViewTasksResultSchema)(raw);
    },
    taskNotes: async (call) => {
      const raw = await runner.query(references.taskNotes, encodeWorkflowViewTaskNotesArgs(call));
      return Schema.decodeUnknownSync(WorkflowViewTaskNotesResultSchema)(raw);
    },
    createTask: async (call) => {
      const raw = await runner.mutation(references.createTask, encodeWorkflowViewCreateTaskArgs(call));
      return Schema.decodeUnknownSync(WorkflowViewCreateTaskResultSchema)(raw);
    },
    moveTaskTo: async (call) => {
      const raw = await runner.mutation(references.moveTaskTo, {
        workflow: call.workflow,
        task: call.task,
        step: call.step,
        sessionToken: call.sessionToken,
      });
      return Schema.decodeUnknownSync(MoveTaskToResultSchema)(raw);
    },
  };
};
