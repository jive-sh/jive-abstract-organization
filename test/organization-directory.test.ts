import { afterAll, expect, test } from "bun:test";
import { Effect, Option, Result, Schema, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { GitHubActionsIdTokenRequester } from "../src/deploy/github-actions-id-token";
import {
  DirectOrganizationDirectory,
  type IOrganizationDirectory,
  JiveServerOrganizationDirectory,
  resolveDirectOrganizationUrl,
} from "../src/deploy/organization-directory";

const decodeRequest = Schema.decodeUnknownSync(Schema.Struct({ path: Schema.String, args: Schema.Unknown, format: Schema.String }));
const requests: Array<ReturnType<typeof decodeRequest> & { readonly maybeAuthorization: Option.Option<string> }> = [];
const audiences: Array<string> = [];
let recorded = JSON.stringify("https://configured.convex.cloud");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/oidc") {
      audiences.push(...url.searchParams.getAll("audience"));
      expect(Option.fromNullOr(request.headers.get("authorization"))).toEqual(Option.some("Bearer request-secret"));
      return Response.json({ value: "job-secret" });
    }
    requests.push({ ...decodeRequest(await request.json()), maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")) });
    return new Response(`{"status":"success","value":${recorded}}`, { headers: { "content-type": "application/json" } });
  },
});
afterAll(() => server.stop(true));

const read = (signed: boolean) =>
  Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const idTokens = new GitHubActionsIdTokenRequester({
          client: yield* HttpClient.HttpClient,
          maybeRequest: signed ? Option.some({ url: `${server.url.origin}/oidc`, token: "request-secret" }) : Option.none(),
        });
        const directory = new JiveServerOrganizationDirectory({ serverUrl: server.url.origin, idTokens });
        return yield* Effect.gen(() => directory.convexServerUrl("acme"));
      }),
      Effect.result,
      Effect.provide(FetchHttpClient.layer),
    ),
  );

test("deploy-plan authenticates the read-only build-plan query with the job's token for Jive's API, without a token argument", async () => {
  expect(await read(true)).toEqual(Result.succeed("https://configured.convex.cloud"));
  expect(audiences).toEqual(["https://api.jive.sh"]);
  expect(requests).toEqual([
    {
      path: "organizationBuildPlan:authenticatedUrl",
      args: [{ name: "acme" }],
      format: "convex_encoded_json",
      maybeAuthorization: Option.some("Bearer job-secret"),
    },
  ]);
});

test("no identity or a refused read fails closed, without an anonymous fallback or secrets in errors", async () => {
  const before = requests.length;
  const unsigned = await read(false);
  expect(Result.isFailure(unsigned)).toBe(true);
  expect(requests).toHaveLength(before);
  recorded = "null";
  const rejected = await read(true);
  expect(String(Result.isFailure(rejected) ? rejected.failure : rejected)).toContain("the organization acme has no Convex server on Jive: none is recorded");
  recorded = JSON.stringify("");
  expect(String(Result.merge(await read(true)))).toContain("the authenticated build-plan read was refused or unavailable");
  for (const result of [unsigned, rejected]) {
    expect(JSON.stringify(result)).not.toContain("job-secret");
    expect(JSON.stringify(result)).not.toContain("request-secret");
  }
  expect(requests.every(({ path }) => path === "organizationBuildPlan:authenticatedUrl")).toBe(true);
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

test("DirectOrganizationDirectory resolves JIVE_ORGANIZATION_URL > jive.organization.url > CONVEX_SELF_HOSTED_URL without calling fallback", async () => {
  let fallbackCalls = 0;
  const fallback: IOrganizationDirectory = {
    *convexServerUrl() {
      fallbackCalls += 1;
      return "https://fallback.convex.cloud";
    },
  };

  const fromEnv = await Effect.runPromise(
    Effect.gen(() =>
      new DirectOrganizationDirectory({
        maybeEnvUrl: Option.some("https://from-env.convex.cloud/"),
        maybeManifestUrl: Option.some("https://from-manifest.convex.cloud"),
        maybeSelfHostedUrl: Option.some("https://from-self-hosted.example"),
        maybeFallback: Option.some(fallback),
      }).convexServerUrl("acme"),
    ),
  );
  expect(fromEnv).toBe("https://from-env.convex.cloud");

  const fromManifest = await Effect.runPromise(
    Effect.gen(() =>
      new DirectOrganizationDirectory({
        maybeEnvUrl: Option.some("   "),
        maybeManifestUrl: Option.some("https://from-manifest.convex.cloud"),
        maybeSelfHostedUrl: Option.some("https://from-self-hosted.example"),
        maybeFallback: Option.some(fallback),
      }).convexServerUrl("acme"),
    ),
  );
  expect(fromManifest).toBe("https://from-manifest.convex.cloud");

  const fromSelfHosted = await Effect.runPromise(
    Effect.gen(() =>
      new DirectOrganizationDirectory({
        maybeEnvUrl: Option.none(),
        maybeManifestUrl: Option.none(),
        maybeSelfHostedUrl: Option.some("http://127.0.0.1:3210"),
        maybeFallback: Option.some(fallback),
      }).convexServerUrl("acme"),
    ),
  );
  expect(fromSelfHosted).toBe("http://127.0.0.1:3210");
  expect(fallbackCalls).toBe(0);

  const viaFallback = await Effect.runPromise(
    Effect.gen(() =>
      new DirectOrganizationDirectory({
        maybeEnvUrl: Option.none(),
        maybeManifestUrl: Option.none(),
        maybeSelfHostedUrl: Option.none(),
        maybeFallback: Option.some(fallback),
      }).convexServerUrl("acme"),
    ),
  );
  expect(viaFallback).toBe("https://fallback.convex.cloud");
  expect(fallbackCalls).toBe(1);
});

test("DirectOrganizationDirectory fails closed on malformed direct URLs without invoking fallback, and guides when unconfigured", async () => {
  let fallbackCalls = 0;
  const fallback: IOrganizationDirectory = {
    *convexServerUrl() {
      fallbackCalls += 1;
      return "https://fallback.convex.cloud";
    },
  };
  for (const badUrl of [
    "http://remote.example",
    "https://user:pass@acme.convex.cloud",
    "https://acme.convex.cloud/extra",
    "https://acme.convex.cloud?a=1",
    "not-a-url",
  ]) {
    const direct = resolveDirectOrganizationUrl({ maybeEnvUrl: Option.some(badUrl), maybeManifestUrl: Option.none(), maybeSelfHostedUrl: Option.none() });
    expect(Result.isFailure(direct)).toBe(true);
    const outcome = await Effect.runPromise(
      Effect.result(
        Effect.gen(() =>
          new DirectOrganizationDirectory({
            maybeEnvUrl: Option.some(badUrl),
            maybeManifestUrl: Option.none(),
            maybeSelfHostedUrl: Option.none(),
            maybeFallback: Option.some(fallback),
          }).convexServerUrl("acme"),
        ),
      ),
    );
    expect(Result.isFailure(outcome)).toBe(true);
  }
  expect(fallbackCalls).toBe(0);

  const unconfigured = await Effect.runPromise(
    Effect.result(
      Effect.gen(() =>
        new DirectOrganizationDirectory({
          maybeEnvUrl: Option.none(),
          maybeManifestUrl: Option.none(),
          maybeSelfHostedUrl: Option.none(),
          maybeFallback: Option.none(),
        }).convexServerUrl("acme"),
      ),
    ),
  );
  expect(Result.isFailure(unconfigured)).toBe(true);
  expect(Result.isFailure(unconfigured) ? unconfigured.failure.message : "").toContain("JIVE_ORGANIZATION_URL");
});
