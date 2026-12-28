import type { DefaultFunctionArgs, FunctionReference, FunctionType, FunctionVisibility } from "convex/server";
import { Option } from "effect";
import { TEAM_AUTH_DEFAULTS, type TeamAuthSettings } from "../teams/index";
import type { WorkerModelResources } from "../workflows/model-offers";
import type { WorkerPurpose } from "./claims";

/** A function by its app's generated API, or by `makeFunctionReference`, whose type calls every function public. */
export type Reference<Type extends FunctionType> = FunctionReference<Type, FunctionVisibility, DefaultFunctionArgs, unknown>;

/** The organization's own workflow functions (`workflowFunctions`), as its app's generated `internal` names them. */
export interface WorkflowReferences {
  readonly take: Reference<"mutation">;
  readonly complete: Reference<"mutation">;
  readonly fail: Reference<"mutation">;
  readonly heartbeat: Reference<"mutation">;
  readonly findTasks: Reference<"query">;
  readonly budgets: Reference<"query">;
  readonly createTask: Reference<"mutation">;
  readonly workflow: Reference<"query">;
  readonly task: Reference<"query">;
  /**
   * One resource function of the connector a run's resource is bound to (`workflowFunctions`' `callResource`). With none,
   * `resourceCall` refuses every call, and no step of these workers may use `Resources`.
   */
  readonly maybeCallResource: Option.Option<Reference<"action">>;
}

/** The workflow a feedback item becomes a task of, and the fields and files that task starts with. */
export interface FeedbackSettings {
  readonly workflow: string;
  readonly fieldsOf: (input: { readonly item: string; readonly machine: string; readonly earlierTries: boolean }) => Readonly<Record<string, unknown>>;
  /** The name of the file holding the item's text. */
  readonly textFile: string;
  readonly earlierTriesFile: string;
}

export interface WorkerAccessInput extends Partial<TeamAuthSettings> {
  /** The one pool this organization's compute workers may belong to, or none where any may work. Trusted connector setting, never supplied by the worker. */
  readonly maybeWorkerScopedPool: Option.Option<string>;
  /** The Jive organization whose server this is. */
  readonly organization: string;
  /** The app module that exports these functions, so its own references can be made. */
  readonly module: string;
  readonly workflows: WorkflowReferences;
  /** Workflow names for which a worker must report the exact registered package version on every take: `[]` lets a worker of any version take steps. */
  readonly requirePackageVersionFor: ReadonlyArray<string>;
  /** Managed worker resources allowed on each package-version-gated workflow. */
  readonly workerModelResources: WorkerModelResources;
  /** With none, no feedback item is taken. */
  readonly maybeFeedback: Option.Option<FeedbackSettings>;
  /** Optional per-purpose workflow allowlist for synced-session local workers; when absent, authorized local workers may serve any installed workflow. */
  readonly maybeWorkerWorkflows?: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
}

/**
 * What an organization that says nothing else gives its workers: no feedback items and no models of their own. Spread it
 * first: `{ ...WORKER_ACCESS_DEFAULTS, organization, … }`. It leaves out `maybeWorkerScopedPool` and
 * `requirePackageVersionFor`, since a worker may do more without them: an organization always says which it means.
 */
export const WORKER_ACCESS_DEFAULTS: Pick<WorkerAccessInput, "workerModelResources" | "maybeFeedback" | "maybeTeams" | "teamsModule"> = {
  workerModelResources: {},
  maybeFeedback: Option.none(),
  ...TEAM_AUTH_DEFAULTS,
};
