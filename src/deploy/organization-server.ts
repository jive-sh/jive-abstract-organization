import { CI_CALLER_PATH, namedHttpBase, organizationHttpBase } from "../shared/organization-ci";
import { Context, Data, Effect, Option, pipe, Redacted, Schema } from "effect";

export class GateRefused extends Data.TaggedError("GateRefused")<{ readonly url: string; readonly cause: unknown }> {
  override get message() {
    return `the organization's server at ${this.url} did not let this deploy job through its CI gate: ${String(this.cause)}`;
  }
}

/** What the organization's server says of the job calling it (`POST /ci/caller`). */
const CallerAnswer = Schema.Union([
  Schema.Struct({ status: Schema.Literal("allowed"), kind: Schema.Literal("job"), holder: Schema.String }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Schema.String }),
]);

const isRefusal = Schema.is(Schema.Struct({ status: Schema.Literal("refused") }));

/** The organization's own server, as a job of the organization calls it through the CI gate. */
export interface IOrganizationServer {
  /** The holder the server's CI gate lets the job in as, or why it refuses: proof, after a deploy, that the gate opens for the organization's own job. */
  jobHolder(input: { readonly url: string; readonly idToken: Redacted.Redacted<string> }): Effect.fn.Return<string, GateRefused>;
}

export class OrganizationServer extends Context.Service<OrganizationServer, IOrganizationServer>()("OrganizationServer") {}

export class ConvexOrganizationServer implements IOrganizationServer {
  *jobHolder(input: { readonly url: string; readonly idToken: Redacted.Redacted<string> }) {
    const refused = (cause: unknown) => new GateRefused({ url: input.url, cause });
    const answer = yield* pipe(
      Effect.tryPromise({
        try: async () => {
          const origin = Option.match(Option.fromUndefinedOr(process.env["JIVE_ORGANIZATION_HTTP_URL"]), {
            onNone: () => organizationHttpBase(input.url),
            onSome: namedHttpBase,
          });
          const response = await fetch(new URL(CI_CALLER_PATH, origin), {
            method: "POST",
            redirect: "error",
            headers: { Authorization: "Bearer " + Redacted.value(input.idToken), "Content-Type": "application/json" },
            body: "{}",
          });
          if (response.status !== 200 && response.status !== 401 && response.status !== 403) throw new Error("The organization CI endpoint did not answer.");
          const result: unknown = await response.json();
          if (!response.ok && !isRefusal(result)) throw new Error("Invalid CI refusal");
          return result;
        },
        catch: () => refused("the HTTP Actions call failed"),
      }),
      Effect.flatMap((value) =>
        pipe(
          Schema.decodeUnknownEffect(CallerAnswer)(value),
          Effect.mapError(() => refused("its answer is not in the shape this deploy reads")),
        ),
      ),
    );
    if (answer.status === "refused") return yield* Effect.fail(refused(answer.reason));
    return answer.holder;
  }
}
