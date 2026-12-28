import { ConvexError } from "convex/values";
import { Option } from "effect";

/**
 * WHO A WORKER IS:
 * - A local machine worker proxied through `jive-daemon`, authenticated via push-synced per-organization session
 *   (`syncedSessions`) and authorized locally via `organizationTeamMemberships` (`issuedBy: "session"`).
 * - Or a compute worker the organization's own launcher started (`organization-tokens.ts`), signed by this server's
 *   `WORKER_SIGNING_KEY` (`issuedBy: "organization"`, `device: "compute:..."`).
 *
 * Zero 10-minute Jive worker JWTs and zero `/worker/token` endpoint exist.
 */

export { organizationAudience } from "../../src/shared/organization-ci";

/**
 * What a worker call may do. `work` takes tasks and reports on them; `intake` adds feedback items.
 */
export const WORKER_PURPOSES = ["work", "intake"] as const;
export type WorkerPurpose = (typeof WORKER_PURPOSES)[number];

export interface Worker {
  /** Who authenticated the worker: a push-synced user session (`session`) or this org server's compute JWT (`organization`). */
  readonly issuedBy: "session" | "organization";
  /** The machine: synced session's `deviceId` (or `account:<id>` fallback), or `compute:<id>`. Never caller-supplied. */
  readonly device: string;
  /** Human-readable device label for records. */
  readonly deviceName: string;
  /** The workflows the worker may touch (`["*"]` permits any installed workflow for an authorized synced session). */
  readonly workflows: ReadonlyArray<string>;
  /** Authenticated account ID for synced-session local workers (none for compute workers). */
  readonly maybeAccount: Option.Option<string>;
}

const isName = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200;
const isWorkflowList = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every(isName);

/** What a caller is told it may not do: one answer, so another organization's or purpose's credential learns nothing. */
export const REFUSED = "This worker's credential doesn't allow this.";

const refuse = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: REFUSED });
};

/**
 * Verifies an organization-signed compute worker JWT identity from Convex `ctx.auth.getUserIdentity()`.
 *
 * Strictly accepts ONLY this server's own issuer (`maybeOwnIssuer`) for `compute:` workers with `purpose === "work"`.
 * Local machine workers authenticate via `syncedSessions` (`workerChecks`) instead of JWTs.
 */
export const workerOf = (
  maybeIdentity: Option.Option<Readonly<Record<string, unknown>>>,
  expected: {
    readonly organization: string;
    readonly purpose: WorkerPurpose;
    /** This server's own issuer (`CONVEX_SITE_URL`), whose tokens name only a compute worker; with none, it signs none. */
    readonly maybeOwnIssuer: Option.Option<string>;
  },
): Worker => {
  if (Option.isNone(maybeIdentity)) return refuse();
  const identity = maybeIdentity.value;
  if (!Option.contains(expected.maybeOwnIssuer, identity["issuer"])) return refuse();
  const compute = typeof identity["device"] === "string" && identity["device"].startsWith("compute:");
  const maybeWorkerKind = Option.fromUndefinedOr(identity["workerKind"]);
  if (!compute || expected.purpose !== "work" || Option.isSome(maybeWorkerKind)) return refuse();
  if (identity["organization"] !== expected.organization) return refuse();
  if (identity["purpose"] !== expected.purpose) return refuse();
  const { device, deviceName, workflows } = identity;
  if (!isName(device) || !isName(deviceName) || !isWorkflowList(workflows)) return refuse();
  return { issuedBy: "organization", device, deviceName, workflows, maybeAccount: Option.none() };
};

/** Whether `worker` is allowed to operate on `workflow`. */
export const allowsWorkflow = (worker: Worker, workflow: string): boolean =>
  worker.workflows.includes("*") || worker.workflows.includes(workflow);

/** Refuses a workflow the worker may not touch; used for every workflow a call names, its own and any it reads or writes. */
export const refuseWorkflow = (worker: Worker, workflow: string): void => {
  if (!allowsWorkflow(worker, workflow)) refuse();
};
