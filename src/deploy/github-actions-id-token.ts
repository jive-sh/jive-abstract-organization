import { Context, Data, Effect, Option, pipe, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

export class NoIdToken extends Data.TaggedError("NoIdToken")<{ readonly audience: string; readonly cause: unknown }> {
  override get message() {
    return `GitHub Actions gave the job no ID token for ${this.audience}: ${String(this.cause)}`;
  }
}

/** The job's GitHub Actions ID token for one audience: what proves which job it is to Jive's server and to the organization's. */
export interface IGitHubActionsIdTokens {
  idToken(audience: string): Effect.fn.Return<Redacted.Redacted<string>, NoIdToken>;
}

export class GitHubActionsIdTokens extends Context.Service<GitHubActionsIdTokens, IGitHubActionsIdTokens>()("GitHubActionsIdTokens") {}

const IdTokenAnswer = Schema.Struct({ value: Schema.NonEmptyString });

/**
 * Asks GitHub Actions for the job's ID token, with the request address and bearer GitHub sets for a job granted
 * `id-token: write` (`ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`). Outside such a job there is none.
 */
export class GitHubActionsIdTokenRequester implements IGitHubActionsIdTokens {
  constructor(
    private readonly input: {
      readonly client: HttpClient.HttpClient;
      readonly maybeRequest: Option.Option<{ readonly url: string; readonly token: string }>;
    },
  ) {}

  *idToken(audience: string) {
    const failed = (cause: unknown) => new NoIdToken({ audience, cause });
    if (Option.isNone(this.input.maybeRequest)) return yield* Effect.fail(failed("this is no GitHub Actions job allowed id-token: write"));
    const request = this.input.maybeRequest.value;
    const requestUrl = yield* Effect.try({ try: () => new URL(request.url), catch: () => failed("the request address is not a URL") });
    requestUrl.searchParams.set("audience", audience);
    const response = yield* pipe(
      this.input.client.execute(pipe(HttpClientRequest.get(requestUrl.href), HttpClientRequest.bearerToken(request.token))),
      Effect.mapError(() => failed("the request failed")),
    );
    if (response.status !== 200) return yield* Effect.fail(failed(`GitHub answered ${response.status}`));
    const { value } = yield* pipe(
      response.json,
      Effect.flatMap(Schema.decodeUnknownEffect(IdTokenAnswer)),
      Effect.mapError(() => failed("the answer holds no token")),
    );
    return Redacted.make(value);
  }
}
