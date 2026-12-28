import { afterAll, expect, test } from "bun:test";
import { Effect, Option, Result, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { GitHubActionsIdTokenRequester } from "../src/deploy/github-actions-id-token";
import { DirectOrganizationDirectory } from "../src/deploy/organization-directory";

const audiences: Array<string> = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/oidc") {
      audiences.push(...url.searchParams.getAll("audience"));
      expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some("Bearer request-secret"));
      return Response.json({ value: "job-secret" });
    }
    throw new Error(`Unexpected request to ${request.url}`);
  },
});
afterAll(() => server.stop(true));

const read = (input: {
  readonly maybeEnvUrl?: Option.Option<string>;
  readonly maybeManifestUrl?: Option.Option<string>;
  readonly maybeSelfHostedUrl?: Option.Option<string>;
}) =>
  Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const directory = new DirectOrganizationDirectory({
          maybeEnvUrl: input.maybeEnvUrl ?? Option.none(),
          maybeManifestUrl: input.maybeManifestUrl ?? Option.none(),
          maybeSelfHostedUrl: input.maybeSelfHostedUrl ?? Option.none(),
        });
        return yield* Effect.gen(() => directory.convexServerUrl("acme"));
      }),
      Effect.result,
    ),
  );

test("deploy-plan resolves the organization server URL directly from env, manifest, or self-hosted URL without calling @jive-sh/server", async () => {
  expect(
    await read({
      maybeEnvUrl: Option.some("https://env.convex.cloud"),
      maybeManifestUrl: Option.some("https://manifest.convex.cloud"),
      maybeSelfHostedUrl: Option.some("https://self-hosted.example"),
    }),
  ).toEqual(Result.succeed("https://env.convex.cloud"));

  expect(
    await read({
      maybeManifestUrl: Option.some("https://manifest.convex.cloud"),
      maybeSelfHostedUrl: Option.some("https://self-hosted.example"),
    }),
  ).toEqual(Result.succeed("https://manifest.convex.cloud"));

  expect(await read({ maybeSelfHostedUrl: Option.some("http://127.0.0.1:3210") })).toEqual(Result.succeed("http://127.0.0.1:3210"));
});

test("missing or malformed URLs fail closed without network calls", async () => {
  const missing = await read({});
  expect(Result.isFailure(missing)).toBe(true);
  expect(String(Result.isFailure(missing) ? missing.failure : missing)).toContain("set JIVE_ORGANIZATION_URL");

  for (const bad of ["http://insecure.example.com", "https://user:pass@acme.convex.cloud", "https://acme.convex.cloud/path", "not-a-url"]) {
    const rejected = await read({ maybeEnvUrl: Option.some(bad) });
    expect(Result.isFailure(rejected)).toBe(true);
  }
});

test("the job's ID token is asked for the audience the caller names", async () => {
  const token = await Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const idTokens = new GitHubActionsIdTokenRequester({
          client: yield* HttpClient.HttpClient,
          maybeRequest: Option.some({ url: `${server.url.origin}/oidc`, token: "request-secret" }),
        });
        return yield* Effect.gen(() => idTokens.idToken("jive-organization:acme"));
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
  expect(audiences.slice(-1)).toEqual(["jive-organization:acme"]);
  expect(String(token)).not.toContain("job-secret");
});
