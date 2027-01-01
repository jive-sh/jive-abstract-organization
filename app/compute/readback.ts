import type { computeLauncherTables } from "@jive-sh/workflow-platform";
import { internalQueryGeneric, type DataModelFromSchemaDefinition, type QueryBuilder, type SchemaDefinition } from "convex/server";
import { v, type Infer } from "convex/values";
import { Array as Arr, Option, Record, Schema } from "effect";

type ComputeLauncherReadbackModel = DataModelFromSchemaDefinition<SchemaDefinition<typeof computeLauncherTables, true>>;

const internalQuery: QueryBuilder<ComputeLauncherReadbackModel, "internal"> = internalQueryGeneric;

const wakeJobStateValidator = v.union(
  v.literal("pending"),
  v.literal("inProgress"),
  v.literal("success"),
  v.literal("failed"),
  v.literal("canceled"),
  v.literal("unknown"),
);

type WakeJobState = Infer<typeof wakeJobStateValidator>;

/** What `computeLauncher:readback` answers after reading `computePreparation`, `computeSchedules`, and the scheduled wake job in one transaction. */
export const computeLauncherReadbackValidator = v.object({
  expected: v.object({
    organization: v.string(),
    mount: v.string(),
    module: v.string(),
    workerScopedPool: v.optional(v.string()),
  }),
  preparation: v.union(
    v.object({ status: v.literal("missing") }),
    v.object({ status: v.literal("multiple") }),
    v.object({
      status: v.literal("present"),
      organization: v.string(),
      mount: v.string(),
      active: v.boolean(),
      workerScopedPool: v.optional(v.string()),
    }),
  ),
  wake: v.union(
    v.object({ status: v.literal("missing") }),
    v.object({ status: v.literal("multiple") }),
    v.object({ status: v.literal("jobAbsent") }),
    v.object({
      status: v.literal("scheduled"),
      nameMatches: v.boolean(),
      generationMatches: v.boolean(),
      state: wakeJobStateValidator,
    }),
  ),
});

export type ComputeLauncherReadback = Infer<typeof computeLauncherReadbackValidator>;

export interface ComputeLauncherReadbackInput {
  readonly organization: string;
  readonly mount: string;
  readonly module: string;
  readonly maybeWorkerScopedPool: Option.Option<string>;
}

const WakeJobArgs = Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]);
const decodeWakeJobArgs = Schema.decodeUnknownOption(WakeJobArgs);

const matchesWakeGeneration = (args: unknown, generation: string): boolean => {
  if (generation.length === 0) return false;
  const maybeDecoded = decodeWakeJobArgs(args);
  if (Option.isNone(maybeDecoded)) return false;
  const [arg] = maybeDecoded.value;
  return Object.keys(arg).length === 1 && Option.contains(Record.get(arg, "generation"), generation);
};

const wakeJobStateOf = (kind: string): WakeJobState => {
  switch (kind) {
    case "pending":
    case "inProgress":
    case "success":
    case "failed":
    case "canceled":
      return kind;
    default:
      return "unknown";
  }
};

/**
 * Atomic post-deploy readback query for a compute launcher installation: reads the single `computePreparation` row,
 * the launcher's `computeSchedules` row, and the `_scheduled_functions` job it references in one Convex query
 * transaction (at most 2 rows from each index plus 1 system point-get; never touches launches, tasks, or history).
 */
export const computeLauncherReadback = (input: ComputeLauncherReadbackInput) => {
  const { organization, mount, module, maybeWorkerScopedPool } = input;
  const expected: ComputeLauncherReadback["expected"] = Option.match(maybeWorkerScopedPool, {
    onNone: () => ({ organization, mount, module }),
    onSome: (workerScopedPool) => ({ organization, mount, module, workerScopedPool }),
  });

  return internalQuery({
    args: {},
    returns: computeLauncherReadbackValidator,
    handler: async (ctx): Promise<ComputeLauncherReadback> => {
      const preparations = await ctx.db.query("computePreparation").withIndex("by_creation_time").take(2);
      const maybeFirstPrep = Arr.get(preparations, 0);
      const maybeSecondPrep = Arr.get(preparations, 1);
      const preparation: ComputeLauncherReadback["preparation"] = Option.isNone(maybeFirstPrep)
        ? { status: "missing" }
        : Option.isSome(maybeSecondPrep)
          ? { status: "multiple" }
          : Option.match(Option.fromUndefinedOr(maybeFirstPrep.value.workerScopedPool), {
              onNone: () => ({
                status: "present" as const,
                organization: maybeFirstPrep.value.organization,
                mount: maybeFirstPrep.value.mount,
                active: maybeFirstPrep.value.active,
              }),
              onSome: (workerScopedPool) => ({
                status: "present" as const,
                organization: maybeFirstPrep.value.organization,
                mount: maybeFirstPrep.value.mount,
                active: maybeFirstPrep.value.active,
                workerScopedPool,
              }),
            });

      const schedules = await ctx.db
        .query("computeSchedules")
        .withIndex("by_module", (q) => q.eq("module", module))
        .take(2);
      const maybeFirstSchedule = Arr.get(schedules, 0);
      const maybeSecondSchedule = Arr.get(schedules, 1);
      if (Option.isNone(maybeFirstSchedule)) {
        return { expected, preparation, wake: { status: "missing" } };
      }
      if (Option.isSome(maybeSecondSchedule)) {
        return { expected, preparation, wake: { status: "multiple" } };
      }
      const schedule = maybeFirstSchedule.value;
      const maybeJob = Option.fromNullOr(await ctx.db.system.get(schedule.job));
      if (Option.isNone(maybeJob)) {
        return { expected, preparation, wake: { status: "jobAbsent" } };
      }
      const job = maybeJob.value;
      const nameMatches = job.name === `${module}:wake` || job.name === `${module}.js:wake`;
      const generationMatches = matchesWakeGeneration(job.args, schedule.generation);
      return {
        expected,
        preparation,
        wake: {
          status: "scheduled",
          nameMatches,
          generationMatches,
          state: wakeJobStateOf(job.state.kind),
        },
      };
    },
  });
};
