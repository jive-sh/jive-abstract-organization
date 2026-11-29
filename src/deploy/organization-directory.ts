import { api, convexUrl } from "@jive-sh/server-client"
import { ConvexHttpClient } from "convex/browser"
import { Context, Data, Effect } from "effect"

export class NoConvexServer extends Data.TaggedError("NoConvexServer")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `the organization ${this.organization} has no Convex server on Jive: ${String(this.cause)}`
  }
}

/** Reads an organization's Convex server address from `@jive-sh/server`, with no session: what `deploy-plan` names. */
export interface IOrganizationDirectory {
  convexServerUrl(organization: string): Effect.fn.Return<string, NoConvexServer>
}

export class OrganizationDirectory extends Context.Service<OrganizationDirectory, IOrganizationDirectory>()("OrganizationDirectory") {}

/** Asks Jive's server over Convex's HTTP API (`organizations:convexServerUrl`). */
export class JiveServerOrganizationDirectory implements IOrganizationDirectory {
  *convexServerUrl(organization: string) {
    const url = yield* Effect.tryPromise({
      try: () => new ConvexHttpClient(convexUrl).query(api.organizations.convexServerUrl, { name: organization }),
      catch: (cause) => new NoConvexServer({ organization, cause }),
    })
    if (url === null) return yield* Effect.fail(new NoConvexServer({ organization, cause: "none is recorded" }))
    return url
  }
}
