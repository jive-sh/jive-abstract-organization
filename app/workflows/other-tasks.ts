import { taskFileValidator } from "@jive-sh/workflow-platform";
import type { GenericMutationCtx, GenericQueryCtx } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { Array, Option, Record } from "effect";
import type { Installation, WorkflowModel } from "./installation";

/** A write to another task (`StepOutcome.others`): the fields it changes, the files it adds or replaces, why, and the event to send it back through. */
export const otherWriteValidator = v.object({
  workflow: v.string(),
  task: v.string(),
  fields: v.optional(v.any()),
  files: v.optional(v.array(taskFileValidator)),
  note: v.string(),
  requeue: v.optional(v.object({ event: v.string() })),
});
type OtherWrite = Infer<typeof otherWriteValidator>;
type Reads = Pick<GenericQueryCtx<WorkflowModel>, "runQuery">;
type Writes = Pick<GenericMutationCtx<WorkflowModel>, "runQuery" | "runMutation">;

/** A running run, and the workflows whose tasks its step's access lets it read and write. */
interface RunningStep {
  readonly workflow: string;
  readonly step: string;
  readonly task: string;
  readonly read: ReadonlyArray<string>;
  readonly write: ReadonlyArray<string>;
}

/** What a run may do with the tasks of the organization's workflows beside its own, by its step's declared access. */
export const otherTasks = ({ installed, declarations, checkedFields }: Installation) => {
  /** A running run of `workflow`. Its step's access is what the workflow's definition states, or what is registered where the workflow's own workers provide models. */
  const runningStep = async (ctx: Reads, { workflow, run: id }: { readonly workflow: string; readonly run: string }): Promise<RunningStep> => {
    const { component, definition } = installed(workflow);
    const maybeRun = Option.fromNullOr(await ctx.runQuery(component.worker.runOf, { run: id }));
    const { step, task } = Option.getOrThrowWith(
      Option.filter(maybeRun, ({ status }) => status === "running"),
      () => {
        const state = Option.getOrElse(
          Option.map(maybeRun, ({ status }) => status),
          () => "missing",
        );
        return new ConvexError({ tag: "StepRunNotRunning", message: `run ${id} of ${workflow} is ${state}, not running` });
      },
    );
    const maybeGraph =
      declarations.workerResources(workflow).length > 0
        ? Option.map(Option.fromNullOr(await ctx.runQuery(component.workflows.get, { workflow })), ({ graph }) => graph)
        : Option.some(definition.graph);
    const maybeTasks = Option.flatMap(maybeGraph, ({ steps }) =>
      Option.flatMap(
        Array.findFirst(steps, (one) => one.id === step),
        (declared) => Option.flatMap(Option.fromUndefinedOr(declared.access), (access) => Option.fromUndefinedOr(access.tasks)),
      ),
    );
    return { workflow, step, task, ...Option.getOrElse(maybeTasks, () => ({ read: [], write: [] })) };
  };

  /** Refuses a read or write of `workflow`'s tasks that the run's step does not declare, saying which step and which workflow. */
  const refuseOutsideAccess = (run: RunningStep, verb: "read" | "write", workflow: string): void => {
    const allowed = run[verb];
    if (allowed.includes(workflow)) return;
    const lists = allowed.length === 0 ? `lists no workflow to ${verb}` : `lets it ${verb} only ${allowed.join(", ")}`;
    throw new ConvexError({ tag: "AccessRefused", message: `step ${run.step} of ${run.workflow} may not ${verb} tasks of ${workflow}: its access ${lists}` });
  };

  /** Writes to one other task, or says why it was skipped. */
  const findSkipReason = async (ctx: Writes, run: RunningStep, other: OtherWrite): Promise<Option.Option<string>> => {
    const { workflow, task, note } = other;
    if (workflow === run.workflow && task === run.task) return Option.some("it is the run's own task, whose result is the run's own outcome");
    const { tasks } = installed(workflow).component;
    const maybeCurrent = Option.fromNullOr(await ctx.runQuery(tasks.get, { task }));
    if (Option.isNone(maybeCurrent)) return Option.some(`there is no such task in ${workflow}`);
    const current = maybeCurrent.value;
    const maybeFields = Option.map(Option.fromUndefinedOr<unknown>(other.fields), (fields) =>
      checkedFields(workflow, Object.assign({}, current.fields, fields)),
    );
    const maybeFiles = Option.map(Option.fromUndefinedOr(other.files), (files) => [
      ...current.files.filter(({ name }) => !files.some((added) => added.name === name)),
      ...files,
    ]);
    return Option.fromNullOr(
      await ctx.runMutation(tasks.writeOther, {
        task,
        note,
        by: { workflow: run.workflow, step: run.step, task: run.task },
        ...Record.getSomes({ fields: maybeFields }),
        ...Record.getSomes({ files: maybeFiles }),
        ...Record.getSomes({ requeue: Option.fromUndefinedOr(other.requeue) }),
      }),
    );
  };

  return {
    /** Refuses a run that asks for tasks of a workflow its step may not read. */
    refuseReading: async (ctx: Reads, { workflow, run, of }: { readonly workflow: string; readonly run: string; readonly of: string }): Promise<void> =>
      refuseOutsideAccess(await runningStep(ctx, { workflow, run }), "read", of),
    /** Makes a run's writes to other tasks, all of them allowed or none made, and answers those it skipped, each with why. */
    write: async (ctx: Writes, own: { readonly workflow: string; readonly run: string }, others: ReadonlyArray<OtherWrite>) => {
      if (others.length === 0) return [];
      const run = await runningStep(ctx, own);
      for (const { workflow } of others) refuseOutsideAccess(run, "write", workflow);
      const skipped: Array<{ workflow: string; task: string; reason: string }> = [];
      for (const other of others) {
        const maybeReason = await findSkipReason(ctx, run, other);
        if (Option.isSome(maybeReason)) skipped.push({ workflow: other.workflow, task: other.task, reason: maybeReason.value });
      }
      return skipped;
    },
  };
};
