import { computeDevice, findLiveLaunch, type LauncherModel, type WorkerSessionCtx } from "@jive-sh/workflow-platform";
import { internalQueryGeneric, makeFunctionReference, type QueryBuilder } from "convex/server";
import { v } from "convex/values";
import { Option, Schema } from "effect";
import { COMPUTE_SESSION_PREFIX, constantTimeEqual, decodeWorkerScope, getWorkerSessionToken, sha256Hex } from "./crypto";
import { DEFAULT_SESSION_SYNC_MODULE } from "./tables";

const internalQuery: QueryBuilder<LauncherModel, "internal"> = internalQueryGeneric;

/** Re-derive the credential from the live launch. Ending or replacing the launch invalidates it immediately. */
export const resolveWorkerSessionQuery = (organization: string) =>
  internalQuery({
    args: { organization: v.string(), worker: v.string(), workflow: v.string(), tokenHash: v.string() },
    returns: v.boolean(),
    handler: async (ctx, { organization: requestedOrganization, worker, workflow, tokenHash }) => {
      if (requestedOrganization !== organization) return false;
      const maybeLaunch = await findLiveLaunch(ctx.db, computeDevice(worker), [workflow]);
      if (Option.isNone(maybeLaunch) || !Option.exists(Option.fromUndefinedOr(maybeLaunch.value.receipt), (receipt) => receipt.organization === organization))
        return false;
      const token = await getWorkerSessionToken({
        organization,
        worker,
        workflow,
        expiresAt: maybeLaunch.value.deadline,
      });
      return constantTimeEqual(await sha256Hex(token), tokenHash);
    },
  });

const scope = Schema.Tuple([Schema.NonEmptyString, Schema.NonEmptyString]);

export const findWorkerSession = async (ctx: WorkerSessionCtx, organization: string, sessionToken: string, module = DEFAULT_SESSION_SYNC_MODULE) => {
  if (!sessionToken.startsWith(COMPUTE_SESSION_PREFIX) || sessionToken.length > 4096) return Option.none();
  try {
    const [encoded = ""] = sessionToken.slice(COMPUTE_SESSION_PREFIX.length).split(".");
    const [worker, workflow] = Schema.decodeUnknownSync(scope)(decodeWorkerScope(encoded));
    if (workflow === "*" || workflow.length > 200 || computeDevice(worker).length > 200) return Option.none();
    const ref = makeFunctionReference<"query", { organization: string; worker: string; workflow: string; tokenHash: string }, boolean>(
      `${module}:_resolveWorkerSession`,
    );
    const valid = await ctx.runQuery(ref, {
      organization,
      worker,
      workflow,
      tokenHash: await sha256Hex(sessionToken),
    });
    return valid === true ? Option.some({ worker, workflow }) : Option.none();
  } catch {
    return Option.none();
  }
};
