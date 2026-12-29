import { verifiedPipelineIdentity } from "../ci-gate/http";
import { makeFunctionReference, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Option, Predicate, Record } from "effect";
import { findLockAnswer, type LockAnswer } from "./lock-preparation";

const GITHUB_ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * Hands a prepared lockfile to the run that waits for it, or answers nothing for what can't be one, as an operation of
 * `installCiHttp` does. Register it only there, which verifies GitHub's signature, issuer and organization audience.
 */
export const lockCallback = (module: string) => {
  const accept = makeFunctionReference<"mutation", { claims: Record<string, string>; result: LockAnswer }, unknown>(`${module}:acceptLockResult`);
  return async (ctx: GenericActionCtx<GenericDataModel>, args: Readonly<Record<string, unknown>>): Promise<unknown> => {
    const maybeIdentity = Option.filter(verifiedPipelineIdentity(ctx), ({ issuer }) => issuer === GITHUB_ACTIONS_ISSUER);
    const maybeAsked = Option.all({
      identity: maybeIdentity,
      result: findLockAnswer(args),
    });
    if (Option.isNone(maybeAsked)) return;
    const { identity, result } = maybeAsked.value;
    return await ctx.runMutation(accept, { claims: Record.getSomes(Record.map(identity, Option.liftPredicate(Predicate.isString))), result });
  };
};
