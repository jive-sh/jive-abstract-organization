import {
  actionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type GenericDatabaseReader,
  type GenericDataModel,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { ConvexError, v, type GenericId } from "convex/values";
import { Option, Record, Schema } from "effect";
import { outsideFailureValidator } from "@jive-sh/workflow-platform";
import { TEAM_AUTH_DEFAULTS } from "../teams/index";
import { workerChecks, type WorkerCtx, type WorkerModel, type WorkerRun } from "./checks";
import { allowsWorkflow, refuseWorkflow, type Worker } from "./claims";
import {
  MAX_ERROR_BYTES,
  MAX_FEEDBACK_ID,
  MAX_FEEDBACK_PER_HOUR,
  MAX_FIELDS_BYTES,
  MAX_FILE_BYTES,
  MAX_FILE_NAME,
  MAX_FILES,
  MAX_FILTER_BYTES,
  MAX_NOTE_BYTES,
  MAX_OTHERS,
  refuseLease,
  refuseMoreThan,
  refuseOver,
} from "./limits";
import { readsOfStep } from "./registered";
import type { WorkerAccessInput } from "./settings";
import { takeArguments, taskFinder } from "./take";

const query: QueryBuilder<WorkerModel, "public"> = queryGeneric;
const mutation: MutationBuilder<WorkerModel, "public"> = mutationGeneric;
const action: ActionBuilder<GenericDataModel, "public"> = actionGeneric;
const internalQuery: QueryBuilder<WorkerModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<WorkerModel, "internal"> = internalMutationGeneric;

const refusal = (tag: string, message: string) => new ConvexError({ tag, message });
const FOREIGN_FILE = "a file the run reports wasn't stored for its task";

/** A write to another task, as a run reports it: the platform reads the rest of it. */
const OtherWrite = Schema.Struct({ workflow: Schema.String });
const FilesOfWrite = Schema.Struct({ files: Schema.OptionFromOptionalNullOr(Schema.Array(Schema.Struct({ ref: Schema.String }))) });
const isOfWorkflow = Schema.is(Schema.Struct({ workflow: Schema.String }));

interface Reader {
  readonly db: GenericDatabaseReader<WorkerModel>;
}
const findStorageId = ({ db }: Reader, ref: string): Option.Option<GenericId<"_storage">> => Option.fromNullOr(db.system.normalizeId("_storage", ref));
const storageIdOf = (ctx: Reader, ref: string): GenericId<"_storage"> =>
  Option.getOrThrowWith(findStorageId(ctx, ref), () => refusal("WorkerRefused", "that is no stored file"));
/** Which task a stored file was written for, or none for a file no worker stored. */
const findFile = async (ctx: Reader, ref: string) => {
  const maybeId = findStorageId(ctx, ref);
  if (Option.isNone(maybeId)) return Option.none();
  return Option.fromNullOr(
    await ctx.db
      .query("workerFiles")
      .withIndex("by_ref", (q) => q.eq("ref", maybeId.value))
      .first(),
  );
};
const refuseOtherWorkflow = (run: WorkerRun, workflow: string): void => {
  if (run.workflow !== workflow) throw refusal("RunNotYours", "that run isn't of this workflow");
};
const isOfTask = (file: Pick<WorkerRun, "workflow" | "task">, run: WorkerRun): boolean => file.task === run.task && file.workflow === run.workflow;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/**
 * The functions an organization's workers call: `take`, `complete`, `fail`, `heartbeat`, `findTasks`, `budgets` and
 * `resourceCall` (purpose `work`), plus the internal helpers for `workerHttp` (`POST /worker/files`, `GET /worker/files`,
 * `POST /worker/feedback`). Local workers reach these through `jive-daemon` with a derived per-organization
 * `sessionToken` (`syncedSessions` + local team authorization); compute workers authenticate with org-signed JWTs.
 */
export const workerFunctions = (input: WorkerAccessInput) => {
  const { organization, workflows, module, maybeFeedback } = input;
  const teams = {
    maybeTeams: input.maybeTeams ?? TEAM_AUTH_DEFAULTS.maybeTeams,
    teamsModule: input.teamsModule ?? TEAM_AUTH_DEFAULTS.teamsModule,
  };
  const { worker, ownRun } = workerChecks({
    organization,
    teams,
    ...Record.getSomes({ maybeWorkerWorkflows: Option.fromUndefinedOr(input.maybeWorkerWorkflows) }),
  });
  const findTask = taskFinder(input);
  const references = {
    runAllowed: makeFunctionReference<"query", { run: string; sessionToken?: string }, { workflow: string; step: string }>(`${module}:runAllowed`),
    fileAllowed: makeFunctionReference<"query", { run: string; ref: string; sessionToken?: string }>(`${module}:fileAllowed`),
    recordFile: makeFunctionReference<"mutation", { run: string; ref: string; name: string; size: number; sessionToken?: string }>(`${module}:recordFile`),
    recordFeedback: makeFunctionReference<
      "mutation",
      { item: string; contentHash: string; ref: string; size: number; earlierRef?: string; sessionToken?: string }
    >(`${module}:recordFeedback`),
    forgetFile: makeFunctionReference<"mutation", { ref: string }>(`${module}:forgetFile`),
  };

  /** The worker that calls, when the run it names is its own and of the workflow it names. */
  const workerOfRun = async (
    ctx: WorkerCtx,
    { workflow, run, sessionToken }: { readonly workflow: string; readonly run: string; readonly sessionToken?: string },
  ): Promise<Worker> => {
    const who = await worker(ctx, "work", Option.fromUndefinedOr(sessionToken));
    refuseOtherWorkflow(await ownRun(ctx, who, run), workflow);
    return who;
  };

  return {
    /** Takes the oldest task this worker may run, under its device's own name: the `worker` argument of the platform's call is not taken. */
    take: mutation({
      args: takeArguments,
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", Option.fromUndefinedOr(args.sessionToken));
        const maybeTaken = await findTask(ctx, who, args);
        return Option.isNone(maybeTaken) ? answerNull() : maybeTaken.value;
      },
    }),
    complete: mutation({
      args: {
        sessionToken: v.optional(v.string()),
        workflow: v.string(),
        run: v.string(),
        endState: v.string(),
        fields: v.optional(v.any()),
        files: v.optional(v.array(v.object({ name: v.string(), ref: v.string() }))),
        measurements: v.optional(v.any()),
        note: v.optional(v.string()),
        listed: v.optional(v.array(v.any())),
        others: v.optional(v.array(v.any())),
      },
      handler: async (ctx, { sessionToken, ...args }) => {
        const who = await worker(ctx, "work", Option.fromUndefinedOr(sessionToken));
        const run = await ownRun(ctx, who, args.run);
        refuseWorkflow(who, args.workflow);
        refuseOtherWorkflow(run, args.workflow);
        const files = Option.getOrElse(Option.fromUndefinedOr(args.files), () => []);
        const others: ReadonlyArray<unknown> = Option.getOrElse(Option.fromUndefinedOr(args.others), () => []);
        refuseOver("the task's fields", Option.fromUndefinedOr<unknown>(args.fields), MAX_FIELDS_BYTES);
        refuseOver("the note", Option.fromUndefinedOr<unknown>(args.note), MAX_NOTE_BYTES);
        refuseOver("the measurements", Option.fromUndefinedOr<unknown>(args.measurements), MAX_FIELDS_BYTES);
        refuseMoreThan("the file list", files.length, MAX_FILES);
        refuseMoreThan("the other writes", others.length, MAX_OTHERS);
        refuseOver("the items listed", Option.fromUndefinedOr<unknown>(args.listed), MAX_FIELDS_BYTES);
        refuseOver("the other writes", Option.some(others), MAX_FIELDS_BYTES);
        for (const other of others) {
          const { workflow } = Option.getOrThrowWith(Schema.decodeUnknownOption(OtherWrite)(other), () =>
            refusal("WorkerRefused", "another task's write names its workflow"),
          );
          refuseWorkflow(who, workflow);
        }
        const filesOf = (other: unknown) =>
          Option.getOrElse(
            Option.getOrThrowWith(Schema.decodeUnknownOption(FilesOfWrite)(other), () => refusal("WorkerRefused", FOREIGN_FILE)).files,
            () => [],
          );
        // Every file a run reports is one stored for its own task: attaching another's would make it look like this task's.
        for (const { ref } of [...files, ...others.flatMap(filesOf)]) {
          if (!Option.exists(await findFile(ctx, ref), (file) => isOfTask(file, run))) throw refusal("WorkerRefused", FOREIGN_FILE);
        }
        await ctx.runMutation(workflows.complete, args);
        return answerNull();
      },
    }),
    fail: mutation({
      args: {
        sessionToken: v.optional(v.string()),
        workflow: v.string(),
        run: v.string(),
        error: v.string(),
        measurements: v.optional(v.any()),
        outside: v.optional(outsideFailureValidator),
      },
      handler: async (ctx, { sessionToken, ...args }) => {
        await workerOfRun(ctx, { ...args, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) });
        refuseOver("the error", Option.some(args.error), MAX_ERROR_BYTES);
        refuseOver("the outside failure", Option.fromUndefinedOr<unknown>(args.outside), MAX_ERROR_BYTES);
        refuseOver("the measurements", Option.fromUndefinedOr<unknown>(args.measurements), MAX_FIELDS_BYTES);
        await ctx.runMutation(workflows.fail, args);
        return answerNull();
      },
    }),
    heartbeat: mutation({
      args: { sessionToken: v.optional(v.string()), workflow: v.string(), run: v.string(), leaseMs: v.number() },
      handler: async (ctx, { sessionToken, ...args }) => {
        await workerOfRun(ctx, { ...args, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) });
        refuseLease(args.leaseMs);
        await ctx.runMutation(workflows.heartbeat, args);
        return answerNull();
      },
    }),
    findTasks: query({
      args: {
        sessionToken: v.optional(v.string()),
        workflow: v.string(),
        run: v.string(),
        in: v.string(),
        where: v.optional(v.any()),
        at: v.optional(v.any()),
        limit: v.number(),
      },
      handler: async (ctx, { sessionToken, ...args }) => {
        const who = await workerOfRun(ctx, { ...args, ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(sessionToken) }) });
        refuseWorkflow(who, args.in);
        refuseOver("the filter", Option.fromUndefinedOr<unknown>(args.where), MAX_FILTER_BYTES);
        if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500) throw refusal("WorkerRefused", "a limit is from 1 to 500");
        return ctx.runQuery(workflows.findTasks, args);
      },
    }),
    budgets: query({
      args: { sessionToken: v.optional(v.string()) },
      handler: async (ctx, { sessionToken }) => {
        const who = await worker(ctx, "work", Option.fromUndefinedOr(sessionToken));
        const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(await ctx.runQuery(workflows.budgets, {}));
        return rows.filter(isOfWorkflow).filter(({ workflow }) => allowsWorkflow(who, workflow));
      },
    }),

    /**
     * One resource function of the connector the run's resource is bound to, made as the run's workflow: the run must be
     * this device's, and `maybeCallResource` then checks that its step lists the resource and that it is bound. Answers the
     * connector's own answer, or `{ status: "refused", reason }`.
     */
    resourceCall: action({
      args: {
        sessionToken: v.optional(v.string()),
        run: v.string(),
        resource: v.string(),
        module: v.string(),
        function: v.string(),
        args: v.optional(v.any()),
      },
      handler: async (ctx, args): Promise<unknown> => {
        const { workflow, step } = await ctx.runQuery(references.runAllowed, {
          run: args.run,
          ...Record.getSomes({ sessionToken: Option.fromUndefinedOr(args.sessionToken) }),
        });
        if (Option.isNone(workflows.maybeCallResource)) return { status: "refused", reason: "this organization gives its workers no resource calls" };
        refuseOver("the call's arguments", Option.fromUndefinedOr<unknown>(args.args), MAX_FIELDS_BYTES);
        return ctx.runAction(workflows.maybeCallResource.value, {
          run: args.run,
          workflow,
          step,
          resource: args.resource,
          module: args.module,
          function: args.function,
          args: Option.getOrElse(Option.fromNullishOr(args.args), () => ({})),
        });
      },
    }),

    // Internal: the file and feedback routes and `resourceCall` call these, and no client reaches them.

    /** The run's workflow and step, when it is this device's. */
    runAllowed: internalQuery({
      args: { run: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        const { workflow, step } = await ownRun(ctx, await worker(ctx, "work", Option.fromUndefinedOr(args.sessionToken)), args.run);
        return { workflow, step };
      },
    }),

    /** Whether the run is this device's, and whether a stored file may be read by it. */
    fileAllowed: internalQuery({
      args: { run: v.string(), ref: v.string(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        const who = await worker(ctx, "work", Option.fromUndefinedOr(args.sessionToken));
        const run = await ownRun(ctx, who, args.run);
        const isReadable = async (file: Pick<WorkerRun, "workflow" | "task">): Promise<boolean> => {
          if (isOfTask(file, run)) return true;
          const reads = readsOfStep(await ctx.runQuery(workflows.workflow, { workflow: run.workflow }), run.step);
          if (!reads.includes(file.workflow)) return false;
          refuseWorkflow(who, file.workflow);
          return true;
        };
        const maybeFile = await findFile(ctx, args.ref);
        return Option.isSome(maybeFile) && (await isReadable(maybeFile.value)) ? { contentType: "application/octet-stream" } : answerNull();
      },
    }),
    recordFile: internalMutation({
      args: { run: v.string(), ref: v.string(), name: v.string(), size: v.number(), sessionToken: v.optional(v.string()) },
      handler: async (ctx, { run, ref, name, size, sessionToken }) => {
        const who = await worker(ctx, "work", Option.fromUndefinedOr(sessionToken));
        const { workflow, task } = await ownRun(ctx, who, run);
        if (name.length > MAX_FILE_NAME || size > MAX_FILE_BYTES) throw refusal("WorkerRequestTooLarge", "the file is too large");
        await ctx.db.insert("workerFiles", { ref: storageIdOf(ctx, ref), name, size, workflow, task, device: who.device, writtenAt: Date.now() });
        return answerNull();
      },
    }),
    /** Adds one feedback item as a task, once: the same item and text again answers the task it already is, other content is refused. */
    recordFeedback: internalMutation({
      args: {
        item: v.string(),
        contentHash: v.string(),
        ref: v.string(),
        size: v.number(),
        earlierRef: v.optional(v.string()),
        sessionToken: v.optional(v.string()),
      },
      handler: async (ctx, args) => {
        const { item, contentHash, ref, size, sessionToken } = args;
        const who = await worker(ctx, "intake", Option.fromUndefinedOr(sessionToken));
        const { device, deviceName } = who;
        const { workflow, textFile, earlierTriesFile, fieldsOf } = Option.getOrThrowWith(maybeFeedback, () =>
          refusal("WorkerRefused", "this organization takes no feedback items"),
        );
        refuseWorkflow(who, workflow);
        if (item.length > MAX_FEEDBACK_ID || !/^[0-9A-Za-z-]+$/.test(item)) throw refusal("WorkerRefused", "that item's name isn't one of skill-sync's");
        const maybeBefore = Option.fromNullOr(
          await ctx.db
            .query("feedbackItems")
            .withIndex("by_device_item", (q) => q.eq("device", device).eq("item", item))
            .unique(),
        );
        if (Option.isSome(maybeBefore)) {
          if (maybeBefore.value.contentHash !== contentHash) throw refusal("FeedbackDiffers", "this device already added that item with other content");
          return { task: maybeBefore.value.task, added: false };
        }
        const hour = await ctx.db
          .query("feedbackItems")
          .withIndex("by_device_added", (q) => q.eq("device", device).gt("addedAt", Date.now() - 60 * 60_000))
          .take(MAX_FEEDBACK_PER_HOUR);
        refuseMoreThan("this hour's feedback", hour.length + 1, MAX_FEEDBACK_PER_HOUR);
        const maybeEarlier = Option.map(Option.fromUndefinedOr(args.earlierRef), (earlier) => ({ name: earlierTriesFile, ref: storageIdOf(ctx, earlier) }));
        const files = [{ name: textFile, ref: storageIdOf(ctx, ref) }, ...Option.toArray(maybeEarlier)];
        const task = Schema.decodeUnknownSync(Schema.String)(
          await ctx.runMutation(workflows.createTask, {
            workflow,
            event: "task",
            fields: fieldsOf({ item, machine: deviceName, earlierTries: Option.isSome(maybeEarlier) }),
            files,
          }),
        );
        await ctx.db.insert("feedbackItems", { device, item, contentHash, task, addedAt: Date.now() });
        for (const file of files) await ctx.db.insert("workerFiles", { ...file, size, workflow, task, device, writtenAt: Date.now() });
        return { task, added: true };
      },
    }),
    /** Deletes a stored file that became no task's: the routes call it when a feedback item turned out to be added already. */
    forgetFile: internalMutation({
      args: { ref: v.string() },
      handler: async (ctx, { ref }) => {
        await ctx.storage.delete(storageIdOf(ctx, ref));
        return answerNull();
      },
    }),
    /** Where the HTTP routes find the references of the internal functions above. */
    references,
  };
};
