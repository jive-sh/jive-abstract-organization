import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Context, Data, Effect, Option, pipe, Redacted, Result, Schema } from "effect";
import type { IGitHubActionsIdTokens } from "./github-actions-id-token";

export class NoConvexServer extends Data.TaggedError("NoConvexServer")<{ readonly organization: string; readonly cause: unknown }> {
  override get message() {
    return `the organization ${this.organization} has no Convex server on Jive: ${String(this.cause)}`;
  }
}

/** Reads where the organization's Convex server is, from direct CI/manifest configuration or `@jive-sh/server`. */
export interface IOrganizationDirectory {
  convexServerUrl(organization: string): Effect.fn.Return<string, NoConvexServer>;
}

export class OrganizationDirectory extends Context.Service<OrganizationDirectory, IOrganizationDirectory>()("OrganizationDirectory") {}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

const nonEmptyTrimmed = (maybeValue: Option.Option<string>): Option.Option<string> =>
  pipe(
    maybeValue,
    Option.map((value) => value.trim()),
    Option.filter((value) => value !== ""),
  );

/**
 * Validates and normalizes an explicitly configured Convex server URL: accepts a bare `https://` origin or a loopback
 * `http://` origin (`127.0.0.1`, `localhost`, `[::1]`) with no credentials, path, query, or fragment.
 */
const validateServerUrl = (raw: string): Result.Result<string, string> => {
  try {
    const parsed = new URL(raw);
    const validProtocol = parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname));
    if (!validProtocol || parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
      return Result.fail("expected a bare https:// origin (or loopback http:// for local development)");
    }
    return Result.succeed(parsed.origin);
  } catch {
    return Result.fail("expected a bare https:// origin (or loopback http:// for local development)");
  }
};

export interface DirectOrganizationUrlInput {
  readonly maybeEnvUrl: Option.Option<string>;
  readonly maybeManifestUrl: Option.Option<string>;
  readonly maybeSelfHostedUrl: Option.Option<string>;
}

/**
 * Resolves the organization's Convex server URL directly from `JIVE_ORGANIZATION_URL`, `jive.organization.url` in
 * `package.json`, or `CONVEX_SELF_HOSTED_URL` (in that priority order). Returns `Result.succeed(Option.none())` when
 * none is configured, and fails closed if a configured URL is malformed.
 */
export const resolveDirectOrganizationUrl = (input: DirectOrganizationUrlInput): Result.Result<Option.Option<string>, string> => {
  const maybeRaw = pipe(
    nonEmptyTrimmed(input.maybeEnvUrl),
    Option.orElse(() => nonEmptyTrimmed(input.maybeManifestUrl)),
    Option.orElse(() => nonEmptyTrimmed(input.maybeSelfHostedUrl)),
  );
  if (Option.isNone(maybeRaw)) return Result.succeed(Option.none());
  return Result.map(validateServerUrl(maybeRaw.value), Option.some);
};

export interface DirectOrganizationDirectoryInput extends DirectOrganizationUrlInput {
  readonly maybeFallback: Option.Option<IOrganizationDirectory>;
}

/**
 * Resolves the organization's Convex server URL directly from `JIVE_ORGANIZATION_URL`, `jive.organization.url`, or
 * `CONVEX_SELF_HOSTED_URL` with zero calls to `@jive-sh/server`. When none is configured and a transitional
 * `maybeFallback` directory is provided, delegates to it without minting any deploy key.
 */
export class DirectOrganizationDirectory implements IOrganizationDirectory {
  constructor(private readonly input: DirectOrganizationDirectoryInput) {}

  *convexServerUrl(organization: string) {
    const resolved = resolveDirectOrganizationUrl(this.input);
    if (Result.isFailure(resolved)) {
      return yield* Effect.fail(new NoConvexServer({ organization, cause: resolved.failure }));
    }
    if (Option.isSome(resolved.success)) {
      return resolved.success.value;
    }
    if (Option.isSome(this.input.maybeFallback)) {
      const fallback = this.input.maybeFallback.value;
      return yield* Effect.gen(() => fallback.convexServerUrl(organization));
    }
    return yield* Effect.fail(
      new NoConvexServer({
        organization,
        cause: "set JIVE_ORGANIZATION_URL, jive.organization.url in package.json, or CONVEX_SELF_HOSTED_URL",
      }),
    );
  }
}

/** What Jive's server answers: the address it recorded, or null for none. */
const RecordedUrl = Schema.OptionFromNullOr(Schema.NonEmptyString);

/** The audience a job asks GitHub for when it calls Jive's server. */
export const JIVE_API_AUDIENCE = "https://api.jive.sh";

/**
 * @deprecated Transitional fallback directory querying `@jive-sh/server` (`organizationBuildPlan:authenticatedUrl`).
 * Prefer configuring `JIVE_ORGANIZATION_URL` or `jive.organization.url` so CI reaches the organization server directly;
 * scheduled for removal once `jive-sh/server#13` rolls out everywhere.
 */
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
