import { afterAll, beforeEach, expect, test } from "bun:test";
import { Array, Option } from "effect";
import { findPublicSourceHead } from "../app/index";

/** The commit Add connector and Add workflow build on: the head of the very repository the deploy recorded, or none. */

const HEAD = "a".repeat(40);
const repository = { id: "jive-sh/organization", immutableId: "1477074706", ownerImmutableId: "84", branch: "main" };
const METADATA = "https://api.github.com/repositories/1477074706";
const REF = "https://api.github.com/repos/jive-sh/organization/git/ref/heads/main";
const metadata = { id: 1477074706, owner: { id: 84 }, full_name: "Jive-sh/organization", default_branch: "main", private: false };
const ref = { object: { type: "commit", sha: HEAD } };

const requests = Array.empty<{ readonly url: string; readonly redirect: string; readonly headers: ReadonlyArray<string> }>();
const HEADERS = ["accept", "user-agent", "authorization", "cookie"];
const original = globalThis.fetch;
beforeEach(() => {
  requests.length = 0;
});
afterAll(() => {
  globalThis.fetch = original;
});

/** GitHub answering with these, in order; past the last, it can't be reached. */
const answering = (...answers: ReadonlyArray<{ readonly status: number; readonly body: string }>) => {
  const left = [...answers];
  globalThis.fetch = Object.assign(
    async (...input: Parameters<typeof fetch>) => {
      const request = new Request(...input);
      requests.push({
        url: request.url,
        redirect: request.redirect,
        headers: Array.getSomes(HEADERS.map((name) => Option.map(Option.fromNullOr(request.headers.get(name)), (value) => `${name}: ${value}`))),
      });
      return Option.match(Array.head(left.splice(0, 1)), {
        onNone: () => {
          throw new Error("unreachable");
        },
        onSome: ({ status, body }) => new Response(body, { status }),
      });
    },
    { preconnect: original.preconnect },
  );
};
const ok = (body: unknown) => ({ status: 200, body: JSON.stringify(body) });
const found = () => findPublicSourceHead(repository);

test("is the head GitHub names for the repository with the recorded id, asked without a credential", async () => {
  answering(ok(metadata), ok(ref));
  expect(await found()).toEqual(Option.some(HEAD));
  const headers = ["accept: application/vnd.github+json", "user-agent: Jive organization"];
  expect(requests).toEqual([
    { url: METADATA, redirect: "error", headers },
    { url: REF, redirect: "error", headers },
  ]);
});

test.each([
  { name: "another repository", changed: { id: 1 } },
  { name: "another owner's repository", changed: { owner: { id: 85 } } },
  { name: "a repository renamed since", changed: { full_name: "jive-sh/other" } },
  { name: "another default branch", changed: { default_branch: "next" } },
  { name: "a repository made private", changed: { private: true } },
])("is none for $name, and its branch isn't asked for", async ({ changed }) => {
  answering(ok({ ...metadata, ...changed }), ok(ref));
  expect(await found()).toEqual(Option.none());
  expect(requests).toHaveLength(1);
});

test.each([
  { name: "GitHub refuses the repository", answers: [{ status: 404, body: JSON.stringify(metadata) }, ok(ref)] },
  { name: "GitHub refuses the branch", answers: [ok(metadata), { status: 404, body: JSON.stringify(ref) }] },
  { name: "the branch is a tag", answers: [ok(metadata), ok({ object: { type: "tag", sha: HEAD } })] },
  { name: "the commit isn't one", answers: [ok(metadata), ok({ object: { type: "commit", sha: "main" } })] },
  { name: "the repository's answer is no JSON", answers: [{ status: 200, body: "<html>" }] },
  { name: "the branch's answer is something else", answers: [ok(metadata), ok({})] },
  { name: "GitHub can't be reached", answers: [] },
])("is none when $name", async ({ answers }) => {
  answering(...answers);
  expect(await found()).toEqual(Option.none());
});
