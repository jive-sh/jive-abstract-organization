import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Effect, Option, Redacted, Result } from "effect";
import { ConvexOrganizationServer } from "../src/deploy/organization-server";

/** The deploy's own call through the organization's CI gate, with the job's ID token, against servers on this machine. */
const TOKEN = "job-id-token";
const calls: Array<{ readonly server: string; readonly maybeAuthorization: Option.Option<string> }> = [];
const serve = (server: string, answer: () => Response) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      calls.push({ server, maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")) });
      return answer();
    },
  });
let answer = () => Response.json({ status: "allowed", kind: "job", holder: "repository:42" });
const organization = serve("organization", () => answer());
const elsewhere = serve("elsewhere", () => Response.json({ status: "allowed", kind: "job", holder: "repository:1" }));
afterAll(async () => {
  delete process.env["JIVE_ORGANIZATION_HTTP_URL"];
  await Promise.all([organization.stop(true), elsewhere.stop(true)]);
});
afterEach(() => {
  calls.length = 0;
});

const jobHolder = async () => {
  process.env["JIVE_ORGANIZATION_HTTP_URL"] = organization.url.origin;
  return await Effect.runPromise(
    Effect.result(Effect.gen(() => new ConvexOrganizationServer().jobHolder({ url: "https://org.convex.cloud", idToken: Redacted.make(TOKEN) }))),
  );
};
const refusalOf = async () => String(Result.merge(await jobHolder()));

describe("the deploy job's call through the CI gate", () => {
  test("carries the job's token and answers the holder it is let in as", async () => {
    expect(await jobHolder()).toEqual(Result.succeed("repository:42"));
    expect(calls).toEqual([{ server: "organization", maybeAuthorization: Option.some(`Bearer ${TOKEN}`) }]);
  });

  test.each([401, 403])("fails with the gate's own reason when it refuses with %d", async (status) => {
    answer = () => Response.json({ status: "refused", reason: "only a job on the default branch may call" }, { status });
    const refusal = await refusalOf();
    expect(refusal).toContain("did not let this deploy job through its CI gate: only a job on the default branch may call");
    expect(refusal).not.toContain(TOKEN);
  });

  test.each([
    { name: "a failing server", respond: () => Response.json({ status: "allowed", kind: "job", holder: "repository:42" }, { status: 500 }) },
    { name: "an address that isn't the gate's", respond: () => Response.json({ status: "allowed", kind: "job", holder: "repository:42" }, { status: 404 }) },
    {
      name: "a refusal by something that isn't the gate",
      respond: () => Response.json({ status: "allowed", kind: "job", holder: "repository:42" }, { status: 403 }),
    },
    { name: "a page in place of JSON", respond: () => new Response("<html>") },
  ])("takes no answer from $name", async ({ respond }) => {
    answer = respond;
    expect(await refusalOf()).toContain("the HTTP Actions call failed");
  });

  test("takes no answer it can't read", async () => {
    answer = () => Response.json({ status: "allowed", kind: "person", holder: "account:1" });
    expect(await refusalOf()).toContain("its answer is not in the shape this deploy reads");
  });

  test("never follows a redirect, which would hand the job's token to another server", async () => {
    answer = () => Response.redirect(`${elsewhere.url.origin}/ci/caller`, 307);
    expect(await refusalOf()).toContain("the HTTP Actions call failed");
    expect(calls.map(({ server }) => server)).toEqual(["organization"]);
  });
});
