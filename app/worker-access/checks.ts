import type { Auth, DataModelFromSchemaDefinition, QueryInitializer, SchemaDefinition } from "convex/server";
import { ConvexError } from "convex/values";
import { Option } from "effect";
import type { LauncherModel } from "@jive-sh/workflow-platform";
import { findLiveLaunch, type LaunchReader } from "../compute/launcher-tables";
import { resolveSyncedSession, type SessionSyncModel } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings, type TeamModel } from "../teams/index";
import { REFUSED, refuseWorkflow, workerOf, type Worker, type WorkerPurpose } from "./claims";
import { ownIssuerOfServer } from "./own-issuer";
import type { workerTables } from "./tables";

type WorkerTables = DataModelFromSchemaDefinition<SchemaDefinition<typeof workerTables, true>>;
/** The tables the worker functions keep, synced sessions, team memberships, and the launcher's compute workers. */
export type WorkerModel = WorkerTables & Pick<LauncherModel, "computeLaunches"> & SessionSyncModel & TeamModel;

/** What the checks read: the caller's identity, synced sessions, team memberships, runs taken, and compute launches. */
export interface WorkerCtx {
  readonly auth: Auth;
  readonly db: LaunchReader & {
    query(table: "workerRuns"): QueryInitializer<WorkerTables["workerRuns"]>;
    query(table: "syncedSessions"): QueryInitializer<SessionSyncModel["syncedSessions"]>;
    query(table: "revokedSyncedSessions"): QueryInitializer<SessionSyncModel["revokedSyncedSessions"]>;
    query(table: "sessionSyncState"): QueryInitializer<SessionSyncModel["sessionSyncState"]>;
    query(table: "organizationTeamMemberships"): QueryInitializer<TeamModel["organizationTeamMemberships"]>;
  };
}

/** A run as `workerRuns` records it when a device takes it. */
export interface WorkerRun {
  readonly run: string;
  readonly device: string;
  readonly workflow: string;
  readonly step: string;
  readonly task: string;
}

/** Whether a worker is a machine the organization's launcher started, by the device its token names. */
export const isComputeWorker = ({ device }: Worker): boolean => device.startsWith("compute:");

const refuseWorker = (): never => {
  throw new ConvexError({ tag: "WorkerRefused", message: REFUSED });
};

/**
 * The two checks every function a worker calls makes before it reads or writes anything:
 * 1. `worker`: authenticates either a local worker proxied through `jive-daemon` (via `sessionToken` -> `syncedSessions`
 *    + local `organizationTeamMemberships` check for `workflows:work` or `workflows:intake`) OR an organization-signed
 *    compute worker JWT (verified against live `computeLaunches`).
 * 2. `ownRun`: ensures the run named is one this device took.
 */
export const workerChecks = ({
  organization,
  teams = TEAM_AUTH_DEFAULTS,
  maybeWorkerWorkflows = Option.none(),
}: {
  readonly organization: string;
  readonly teams?: TeamAuthSettings;
  readonly maybeWorkerWorkflows?: Option.Option<Readonly<Record<WorkerPurpose, ReadonlyArray<string>>>>;
}) => {
  const worker = async (ctx: WorkerCtx, purpose: WorkerPurpose, maybeSessionToken: Option.Option<string> = Option.none()): Promise<Worker> => {
    if (Option.isSome(maybeSessionToken)) {
      const resolved = await resolveSyncedSession(ctx, { organization, maybeSessionToken });
      if (resolved.status !== "authenticated") return refuseWorker();
      const { accountId, maybeDeviceId } = resolved.session;
      const allowed = await authorizePersonCapability(ctx, {
        organization,
        person: { account: accountId },
        teams,
        capability: purpose === "work" ? "workflows:work" : "workflows:intake",
        ownerOnlyFallback: true,
      });
      if (!allowed) return refuseWorker();
      const device = Option.getOrElse(maybeDeviceId, () => `account:${accountId}`);
      if (device.startsWith("compute:")) return refuseWorker();
      const workflows = Option.match(maybeWorkerWorkflows, {
        onNone: () => ["*"],
        onSome: (byPurpose) => byPurpose[purpose],
      });
      if (workflows.length === 0) return refuseWorker();
      return {
        issuedBy: "session",
        device,
        deviceName: device,
        workflows,
        maybeAccount: Option.some(accountId),
      };
    }

    const who = workerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization, purpose, maybeOwnIssuer: ownIssuerOfServer() });
    if (who.issuedBy === "organization" && isComputeWorker(who)) {
      const isAnothers = (maybeOwner: Option.Option<string>) => Option.exists(maybeOwner, (owner) => owner !== organization);
      const maybeLaunch = Option.filter(
        await findLiveLaunch(ctx.db, who.device, who.workflows),
        (launch) => !isAnothers(Option.map(Option.fromUndefinedOr(launch.receipt), (receipt) => receipt.organization)),
      );
      if (Option.isNone(maybeLaunch)) return refuseWorker();
    }
    return who;
  };

  /** The run's row when this device took it, or a refusal: a run without a row is refused too. */
  const ownRun = async (ctx: WorkerCtx, who: Worker, run: string): Promise<WorkerRun> => {
    const maybeRow = Option.fromNullOr(
      await ctx.db
        .query("workerRuns")
        .withIndex("by_run", (q) => q.eq("run", run))
        .unique(),
    );
    const taken = Option.getOrThrowWith(
      Option.filter(maybeRow, ({ device }) => device === who.device),
      () => new ConvexError({ tag: "RunNotYours", message: "that run isn't this device's" }),
    );
    refuseWorkflow(who, taken.workflow);
    return taken;
  };

  return { worker, ownRun };
};
