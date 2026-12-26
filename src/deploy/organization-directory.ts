import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Context, Data, Effect, Option, pipe, Redacted, Schema } from "effect";
import type { IGitHubActionsIdTokens } from "./github-actions-id-token";

export class NoConvexServer extends Data.TaggedError("NoConvexServer")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `the organization ${this.organization} has no Convex server on Jive: ${String(this.cause)}`;
  }
}

/** Reads where the authenticated pipeline repository's organization's Convex server is, as Jive's server recorded it. */
export interface IOrganizationDirectory {
  convexServerUrl(organization: string): Effect.fn.Return<string, NoConvexServer>;
}

export class OrganizationDirectory extends Context.Service<OrganizationDirectory, IOrganizationDirectory>()("OrganizationDirectory") {}

/** What Jive's server answers: the address it recorded, or null for none. */
const RecordedUrl = Schema.OptionFromNullOr(Schema.NonEmptyString);

/** The audience a job asks GitHub for when it calls Jive's server. */
export const JIVE_API_AUDIENCE = "https://api.jive.sh";

export class JiveServerOrganizationDirectory implements IOrganizationDirectory {
  constructor(
    private readonly input: {
      readonly serverUrl: string;
      readonly idTokens: IGitHubActionsIdTokens;
    },
  ) {}

  *convexServerUrl(organization: string) {
    const failed = () => new NoConvexServer({ organization, cause: "the authenticated build-plan read was refused or unavailable" });
    const idToken = yield* pipe(
      Effect.gen(() => this.input.idTokens.idToken(JIVE_API_AUDIENCE)),
      Effect.mapError((noIdToken) => new NoConvexServer({ organization, cause: noIdToken.message })),
    );
    const client = new ConvexHttpClient(this.input.serverUrl);
    client.setAuth(Redacted.value(idToken));
    const value = yield* Effect.tryPromise({
      try: () => client.query(makeFunctionReference<"query", { name: string }, unknown>("organizationBuildPlan:authenticatedUrl"), { name: organization }),
      catch: failed,
    });
    const maybeUrl = yield* pipe(Schema.decodeUnknownEffect(RecordedUrl)(value), Effect.mapError(failed));
    if (Option.isNone(maybeUrl)) return yield* Effect.fail(new NoConvexServer({ organization, cause: "none is recorded" }));
    return maybeUrl.value;
  }
}
