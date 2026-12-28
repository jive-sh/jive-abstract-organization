import { Context, Data, Effect, Option, pipe } from "effect";

export class NoConvexServer extends Data.TaggedError("NoConvexServer")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `the organization ${this.organization} has no Convex server URL configured: ${String(this.cause)}`;
  }
}

/** Reads the organization's Convex server URL directly from CI variables or the organization manifest (never `@jive-sh/server`). */
export interface IOrganizationDirectory {
  convexServerUrl(organization: string): Effect.fn.Return<string, NoConvexServer>;
}

export class OrganizationDirectory extends Context.Service<OrganizationDirectory, IOrganizationDirectory>()("OrganizationDirectory") {}

const nonEmpty = (maybeValue: Option.Option<string>): Option.Option<string> =>
  pipe(
    maybeValue,
    Option.map((value) => value.trim()),
    Option.filter((value) => value !== ""),
  );

function validateServerUrl(raw: string): string {
  const url = new URL(raw);
  const isLoopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  const validProtocol = url.protocol === "https:" || (url.protocol === "http:" && isLoopback);
  if (!validProtocol || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error("expected a clean https:// origin (or loopback http:// for local development)");
  }
  return url.origin;
}

/**
 * Resolves the organization's Convex server URL directly from `JIVE_ORGANIZATION_URL`, `jive.organization.url` in
 * `package.json`, or `CONVEX_SELF_HOSTED_URL` — making zero calls to `@jive-sh/server`.
 */
export class DirectOrganizationDirectory implements IOrganizationDirectory {
  constructor(
    private readonly input: {
      readonly maybeEnvUrl: Option.Option<string>;
      readonly maybeManifestUrl: Option.Option<string>;
      readonly maybeSelfHostedUrl: Option.Option<string>;
    },
  ) {}

  *convexServerUrl(organization: string) {
    const maybeRaw = pipe(
      nonEmpty(this.input.maybeEnvUrl),
      Option.orElse(() => nonEmpty(this.input.maybeManifestUrl)),
      Option.orElse(() => nonEmpty(this.input.maybeSelfHostedUrl)),
    );
    if (Option.isNone(maybeRaw)) {
      return yield* Effect.fail(
        new NoConvexServer({
          organization,
          cause: "set JIVE_ORGANIZATION_URL, jive.organization.url in package.json, or CONVEX_SELF_HOSTED_URL",
        }),
      );
    }
    return yield* Effect.try({
      try: () => validateServerUrl(maybeRaw.value),
      catch: (error) => new NoConvexServer({ organization, cause: error instanceof Error ? error.message : String(error) }),
    });
  }
}
