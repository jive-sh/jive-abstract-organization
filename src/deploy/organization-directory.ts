import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"
import { Context, Data, Effect, Option, Schema, pipe } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"

export class NoConvexServer extends Data.TaggedError("NoConvexServer")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `the organization ${this.organization} has no Convex server on Jive: ${String(this.cause)}`
  }
}

/** Reads only the authenticated pipeline repository's organization's recorded address. */
export interface IOrganizationDirectory {
  convexServerUrl(organization: string): Effect.fn.Return<string, NoConvexServer>
}

export class OrganizationDirectory extends Context.Service<OrganizationDirectory, IOrganizationDirectory>()("OrganizationDirectory") {}

const IdToken = Schema.Struct({ value: Schema.NonEmptyString })

export class JiveServerOrganizationDirectory implements IOrganizationDirectory {
  constructor(private readonly input: {
    readonly serverUrl: string
    readonly client: HttpClient.HttpClient
    readonly maybeIdTokenRequest: Option.Option<{ readonly url: string; readonly token: string }>
  }) {}

  *convexServerUrl(organization: string) {
    const failed = () => new NoConvexServer({ organization, cause: "the authenticated build-plan read was refused or unavailable" })
    if (Option.isNone(this.input.maybeIdTokenRequest)) return yield* Effect.fail(failed())
    const request = this.input.maybeIdTokenRequest.value
    const requestUrl = yield* Effect.try({ try: () => new URL(request.url), catch: failed })
    requestUrl.searchParams.set("audience", "https://api.jive.sh")
    const response = yield* pipe(
      this.input.client.execute(pipe(HttpClientRequest.get(requestUrl.href), HttpClientRequest.bearerToken(request.token))),
      Effect.mapError(failed),
    )
    if (response.status !== 200) return yield* Effect.fail(failed())
    const { value: githubActionsIdToken } = yield* pipe(
      response.json,
      Effect.flatMap(Schema.decodeUnknownEffect(IdToken)),
      Effect.mapError(failed),
    )
    const client = new ConvexHttpClient(this.input.serverUrl)
    client.setAuth(githubActionsIdToken)
    const url = yield* Effect.tryPromise({
      try: () => client.query(
        makeFunctionReference<"query", { name: string }, string | null>("organizationBuildPlan:authenticatedUrl"),
        { name: organization },
      ),
      catch: failed,
    })
    if (url === null) return yield* Effect.fail(new NoConvexServer({ organization, cause: "none is recorded" }))
    return url
  }
}
