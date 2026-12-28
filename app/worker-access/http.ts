import { httpActionGeneric, type Auth, type GenericActionCtx, type GenericDataModel } from "convex/server";
import { Option, Record, Result, Schema } from "effect";
import { bearerTokenFromRequest, ORG_SESSION_TOKEN_PREFIX, resolveSyncedSession } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthSettings } from "../teams/index";
import { allowsWorkflow, REFUSED, workerOf, type Worker, type WorkerPurpose } from "./claims";
import { MAX_FEEDBACK_BYTES, MAX_FILE_BYTES, MAX_FILE_NAME } from "./limits";
import { ownIssuerOfServer } from "./own-issuer";
import type { Reference, WorkerAccessInput } from "./settings";
import { sha256 } from "./sha256";

/** The references the HTTP routes call, as an app's generated API or `workerFunctions(...).references` gives them. */
export interface WorkerHttpReferences {
  readonly runAllowed: Reference<"query">;
  readonly fileAllowed: Reference<"query">;
  readonly recordFile: Reference<"mutation">;
  readonly recordFeedback: Reference<"mutation">;
  readonly forgetFile: Reference<"mutation">;
}

/** An HTTP answer with nothing cached and nothing readable by another origin. */
const answer = (status: number, body: object): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (status: number, reason: string): Response => answer(status, { refused: true, reason });
/** One answer to whatever the worker may not do. */
const refuseWorker = (status = 403): Response => refuse(status, REFUSED);

const FeedbackItem = Schema.fromJsonString(
  Schema.Struct({
    item: Schema.String,
    text: Schema.String.check(Schema.isMinLength(1)),
    earlierTries: Schema.OptionFromOptionalKey(Schema.String),
  }),
);
const Recorded = Schema.Struct({ task: Schema.String, added: Schema.Boolean });
/** The status of a feedback item that wasn't recorded, by the tag of its refusal. Every other refusal is the worker's: 403. */
const Refusal = Schema.Struct({ data: Schema.Struct({ tag: Schema.String }) });
const STATUS_OF_REFUSAL: Readonly<Record<string, number>> = { FeedbackDiffers: 409, WorkerRequestTooLarge: 429 };

/** A request's body, or none when it is larger than `limit`, which its declared length may already say. */
const findBody = async (request: Request, limit: number): Promise<Option.Option<ArrayBuffer>> => {
  if (Option.exists(Option.fromNullOr(request.headers.get("content-length")), (declared) => Number(declared) > limit)) return Option.none();
  return Option.filter(Option.some(await request.arrayBuffer()), ({ byteLength }) => byteLength <= limit);
};

const textOfQuery = (request: Request, name: string): string => Option.getOrElse(Option.fromNullOr(new URL(request.url).searchParams.get(name)), () => "");

/** Whether a call is let through: `runAllowed`, `recordFile` and the like refuse by throwing. */
const attempt = async <Answer>(call: () => Promise<Answer>): Promise<Result.Result<Answer, unknown>> => {
  try {
    return Result.succeed(await call());
  } catch (error) {
    return Result.fail(error);
  }
};

/**
 * The HTTP routes a worker uses: `POST /worker/files?run=&name=` keeps a file for the run, `GET /worker/files?run=&ref=`
 * reads one, and `POST /worker/feedback` adds a feedback item.
 *
 * Accepts either:
 * - `Authorization: Bearer jive_org_...` (a derived per-organization session token proxied by local `jive-daemon`,
 *   authenticated via `syncedSessions` and authorized via local `organizationTeamMemberships`), OR
 * - `Authorization: Bearer <computeJwt>` (an org-signed compute worker JWT verified by Convex `auth.config.ts`).
 */
export const workerHttp = (
  input: Pick<WorkerAccessInput, "organization" | "maybeFeedback" | "maybeWorkerWorkflows"> & Partial<TeamAuthSettings>,
  references: WorkerHttpReferences,
) => {
  const { organization, maybeFeedback } = input;
  const teams: TeamAuthSettings = {
    maybeTeams: input.maybeTeams ?? TEAM_AUTH_DEFAULTS.maybeTeams,
    teamsModule: input.teamsModule ?? TEAM_AUTH_DEFAULTS.teamsModule,
  };
  const maybeWorkerWorkflows = input.maybeWorkerWorkflows ?? Option.none();

  const findSessionToken = (request: Request): Option.Option<string> =>
    Option.filter(bearerTokenFromRequest(request), (token) => token.startsWith(ORG_SESSION_TOKEN_PREFIX));

  const findWorker = async (
    ctx: Pick<GenericActionCtx<GenericDataModel>, "runQuery"> & { readonly auth: Auth },
    request: Request,
    purpose: WorkerPurpose,
  ): Promise<Option.Option<{ readonly worker: Worker; readonly maybeSessionToken: Option.Option<string> }>> => {
    const maybeSessionToken = findSessionToken(request);
    if (Option.isSome(maybeSessionToken)) {
      const resolved = await resolveSyncedSession(ctx, { organization, maybeSessionToken });
      if (resolved.status !== "authenticated") return Option.none();
      const { accountId, maybeDeviceId } = resolved.session;
      const allowed = await authorizePersonCapability(ctx, {
        organization,
        person: { account: accountId },
        teams,
        capability: purpose === "work" ? "workflows:work" : "workflows:intake",
        ownerOnlyFallback: true,
      });
      if (!allowed) return Option.none();
      const device = Option.getOrElse(maybeDeviceId, () => `account:${accountId}`);
      if (device.startsWith("compute:")) return Option.none();
      const workflows = Option.match(maybeWorkerWorkflows, {
        onNone: () => ["*"],
        onSome: (byPurpose) => byPurpose[purpose],
      });
      if (workflows.length === 0) return Option.none();
      return Option.some({
        worker: { issuedBy: "session", device, deviceName: device, workflows, maybeAccount: Option.some(accountId) },
        maybeSessionToken,
      });
    }
    const maybeCompute = Result.getSuccess(
      await attempt(async () => workerOf(Option.fromNullOr(await ctx.auth.getUserIdentity()), { organization, purpose, maybeOwnIssuer: ownIssuerOfServer() })),
    );
    return Option.map(maybeCompute, (who) => ({ worker: who, maybeSessionToken: Option.none() }));
  };

  return {
    storeFile: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findWorker(ctx, request, "work");
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
      const run = textOfQuery(request, "run");
      const name = textOfQuery(request, "name");
      if (run === "" || name === "" || name.length > MAX_FILE_NAME) return refuse(400, "a file needs a run and a name");
      if (Result.isFailure(await attempt(() => ctx.runQuery(references.runAllowed, { run, ...sessionArgs })))) return refuseWorker();
      const maybeBody = await findBody(request, MAX_FILE_BYTES);
      if (Option.isNone(maybeBody)) return refuse(413, "the file is too large");
      const ref = await ctx.storage.store(new Blob([maybeBody.value]));
      const recorded = await attempt(() => ctx.runMutation(references.recordFile, { run, ref, name, size: maybeBody.value.byteLength, ...sessionArgs }));
      if (Result.isSuccess(recorded)) return answer(200, { name, ref });
      await ctx.runMutation(references.forgetFile, { ref });
      return refuseWorker();
    }),
    readFile: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findWorker(ctx, request, "work");
      if (Option.isNone(maybeAuth)) return refuseWorker();
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
      const run = textOfQuery(request, "run");
      const ref = textOfQuery(request, "ref");
      if (run === "" || ref === "") return refuse(400, "a file read needs a run and a file");
      const allowed = await attempt(() => ctx.runQuery(references.fileAllowed, { run, ref, ...sessionArgs }));
      if (Result.isFailure(allowed) || Option.isNone(Option.fromNullOr(allowed.success))) return refuseWorker();
      return Option.match(Option.fromNullOr(await ctx.storage.get(ref)), {
        onNone: () => refuse(404, "no such file"),
        onSome: (file) => new Response(file, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }),
      });
    }),
    addFeedback: httpActionGeneric(async (ctx, request) => {
      const maybeAuth = await findWorker(ctx, request, "intake");
      const mayAdd = Option.exists(Option.all({ auth: maybeAuth, feedback: maybeFeedback }), ({ auth, feedback }) =>
        allowsWorkflow(auth.worker, feedback.workflow),
      );
      if (!mayAdd || Option.isNone(maybeAuth)) return refuseWorker();
      const sessionArgs = Record.getSomes({ sessionToken: maybeAuth.value.maybeSessionToken });
      const maybeBody = await findBody(request, MAX_FEEDBACK_BYTES * 2);
      if (Option.isNone(maybeBody)) return refuse(413, "the item is too large");
      const maybeItem = Schema.decodeUnknownOption(FeedbackItem)(new TextDecoder().decode(maybeBody.value));
      if (Option.isNone(maybeItem)) return refuse(400, "not a feedback item");
      const { item, text } = maybeItem.value;
      const maybeEarlier = Option.filter(maybeItem.value.earlierTries, (earlier) => earlier !== "");
      if ([text, ...Option.toArray(maybeEarlier)].some(({ length }) => length > MAX_FEEDBACK_BYTES)) return refuse(413, "the item is too large");
      const contentHash = await sha256(text);
      const ref = await ctx.storage.store(new Blob([text]));
      const maybeEarlierRef = Option.isSome(maybeEarlier) ? Option.some(await ctx.storage.store(new Blob([maybeEarlier.value]))) : Option.none();
      const forget = async (): Promise<void> => {
        for (const stored of [ref, ...Option.toArray(maybeEarlierRef)]) await ctx.runMutation(references.forgetFile, { ref: stored });
      };
      const recorded = await attempt(async () =>
        Schema.decodeUnknownSync(Recorded)(
          await ctx.runMutation(references.recordFeedback, {
            item,
            contentHash,
            ref,
            size: text.length,
            ...Record.getSomes({ earlierRef: maybeEarlierRef }),
            ...sessionArgs,
          }),
        ),
      );
      if (Result.isFailure(recorded)) {
        await forget();
        const maybeStatus = Option.flatMap(Schema.decodeUnknownOption(Refusal)(recorded.failure), ({ data }) => Record.get(STATUS_OF_REFUSAL, data.tag));
        return refuseWorker(Option.getOrElse(maybeStatus, () => 403));
      }
      if (!recorded.success.added) await forget();
      return answer(200, recorded.success);
    }),
  };
};
