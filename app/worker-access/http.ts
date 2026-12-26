import { httpActionGeneric, type Auth } from "convex/server";
import { Option, Record, Result, Schema } from "effect";
import { REFUSED, workerOf, type Worker, type WorkerPurpose } from "./claims";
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
 * reads one, and `POST /worker/feedback` adds a feedback item. The token is the request's `Authorization: Bearer`, checked
 * by Convex before the action runs and again by `workerOf`. No address anywhere works without it, so no file has a URL.
 */
export const workerHttp = ({ organization, maybeFeedback }: Pick<WorkerAccessInput, "organization" | "maybeFeedback">, references: WorkerHttpReferences) => {
  /** The worker that calls, or none. A token Convex refuses outright (a wrong audience, an expired one) makes reading it throw. */
  const findWorker = async ({ auth }: { readonly auth: Auth }, purpose: WorkerPurpose): Promise<Option.Option<Worker>> =>
    Result.getSuccess(
      await attempt(async () => workerOf(Option.fromNullOr(await auth.getUserIdentity()), { organization, purpose, maybeOwnIssuer: ownIssuerOfServer() })),
    );

  return {
    storeFile: httpActionGeneric(async (ctx, request) => {
      if (Option.isNone(await findWorker(ctx, "work"))) return refuseWorker();
      const run = textOfQuery(request, "run");
      const name = textOfQuery(request, "name");
      if (run === "" || name === "" || name.length > MAX_FILE_NAME) return refuse(400, "a file needs a run and a name");
      if (Result.isFailure(await attempt(() => ctx.runQuery(references.runAllowed, { run })))) return refuseWorker();
      const maybeBody = await findBody(request, MAX_FILE_BYTES);
      if (Option.isNone(maybeBody)) return refuse(413, "the file is too large");
      const ref = await ctx.storage.store(new Blob([maybeBody.value]));
      const recorded = await attempt(() => ctx.runMutation(references.recordFile, { run, ref, name, size: maybeBody.value.byteLength }));
      if (Result.isSuccess(recorded)) return answer(200, { name, ref });
      await ctx.runMutation(references.forgetFile, { ref });
      return refuseWorker();
    }),
    readFile: httpActionGeneric(async (ctx, request) => {
      if (Option.isNone(await findWorker(ctx, "work"))) return refuseWorker();
      const run = textOfQuery(request, "run");
      const ref = textOfQuery(request, "ref");
      if (run === "" || ref === "") return refuse(400, "a file read needs a run and a file");
      const allowed = await attempt(() => ctx.runQuery(references.fileAllowed, { run, ref }));
      if (Result.isFailure(allowed) || Option.isNone(Option.fromNullOr(allowed.success))) return refuseWorker();
      return Option.match(Option.fromNullOr(await ctx.storage.get(ref)), {
        onNone: () => refuse(404, "no such file"),
        onSome: (file) => new Response(file, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }),
      });
    }),
    addFeedback: httpActionGeneric(async (ctx, request) => {
      const maybeWorker = await findWorker(ctx, "intake");
      const mayAdd = Option.exists(Option.all({ who: maybeWorker, feedback: maybeFeedback }), ({ who, feedback }) => who.workflows.includes(feedback.workflow));
      if (!mayAdd) return refuseWorker();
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
          await ctx.runMutation(references.recordFeedback, { item, contentHash, ref, size: text.length, ...Record.getSomes({ earlierRef: maybeEarlierRef }) }),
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
