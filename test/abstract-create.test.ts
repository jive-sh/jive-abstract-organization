import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { describe, expect, test } from "bun:test";
import { Context, Effect, type FileSystem, Option, type Path, pipe, Result } from "effect";
import { createInputs, JiveAccount, type OrganizationHosting, readAbstractCreate } from "jive-abstract-abstraction";
import * as entrypoint from "../src/index";
import manifest from "../package.json";

/** The create code `jive create organization` imports, against a fake `JiveAccount` in place of jive's. */
const createCode = () => {
  const read = readAbstractCreate(entrypoint);
  if (Result.isFailure(read) || Option.isNone(read.success)) throw new Error(`no create code: ${JSON.stringify(read)}`);
  return read.success.value;
};

const runHook = (input: { readonly hosting: string; readonly maybeRefusal: Option.Option<string> }) => {
  const asked: Array<{ readonly name: string; readonly hosting: OrganizationHosting }> = [];
  const hook = Effect.gen(() =>
    createCode().afterTemplate({ inputs: { name: "@acme/organization", organization: "acme", hosting: input.hosting }, packageDirectory: "/nowhere" }),
  );
  const outcome = Effect.runPromise(
    pipe(
      hook,
      Effect.provideService(JiveAccount, {
        *createOrganization(organization) {
          asked.push(organization);
          if (Option.isSome(input.maybeRefusal)) return yield* Effect.fail(input.maybeRefusal.value);
          return { url: "https://acme.convex.example" };
        },
      }),
      Effect.result,
      Effect.provide([BunFileSystem.layer, BunPath.layer]),
    ),
  );
  return { asked, outcome };
};

test("jive create organization asks for the package's name, the organization and where it is hosted", async () => {
  const inputs = createInputs({ replacements: manifest.jive.abstract.replacements, declared: createCode().inputs });
  if (Result.isFailure(inputs)) throw new Error(inputs.failure);
  expect(inputs.success.map(({ name, input }) => ({ name, kind: input._tag }))).toEqual([
    { name: "name", kind: "FreeText" },
    { name: "organization", kind: "FreeText" },
    { name: "hosting", kind: "Choice" },
  ]);
  const choices = inputs.success.flatMap(({ input }) => (input._tag === "Choice" ? [input] : []));
  expect(await Promise.all(choices.map((hosting) => Effect.runPromise(Effect.gen(() => hosting.options()))))).toEqual([["managed", "self-hosted"]]);
});

describe("the post-template hook", () => {
  const choices = [
    { picked: "managed", hosting: "managed" },
    { picked: "self-hosted", hosting: "selfHosted" },
  ] as const;
  test.each(choices)("creates the organization, hosted as picked ($picked)", async ({ picked, hosting }) => {
    const { asked, outcome } = runHook({ hosting: picked, maybeRefusal: Option.none() });
    expect(Result.isSuccess(await outcome)).toBe(true);
    expect(asked).toEqual([{ name: "acme", hosting }]);
  });

  const incomplete: ReadonlyArray<{ readonly name: string; readonly inputs: Readonly<Record<string, string>> }> = [
    { name: "no organization name", inputs: { name: "acme", hosting: "managed" } },
    { name: "no hosting", inputs: { name: "acme", organization: "acme" } },
    { name: "a hosting it doesn't offer", inputs: { name: "acme", organization: "acme", hosting: "selfHosted" } },
  ];
  test.each(incomplete)("creates nothing when jive gives $name", async ({ inputs }) => {
    const asked: Array<string> = [];
    const outcome = await Effect.runPromise(
      pipe(
        Effect.gen(() => createCode().afterTemplate({ inputs, packageDirectory: "/nowhere" })),
        Effect.provideService(JiveAccount, {
          *createOrganization({ name }) {
            asked.push(name);
            return { url: "https://acme.convex.example" };
          },
        }),
        Effect.result,
        Effect.provide([BunFileSystem.layer, BunPath.layer]),
      ),
    );
    expect(outcome).toEqual(Result.fail("jive gave no organization name or hosting"));
    expect(asked).toEqual([]);
  });

  test("fails with what jive says when it can't", async () => {
    const { outcome } = runHook({ hosting: "managed", maybeRefusal: Option.some("An organization named acme already exists.") });
    expect(await outcome).toEqual(Result.fail("An organization named acme already exists."));
  });

  test("run by a jive with no JiveAccount, fails saying to upgrade it rather than dying", async () => {
    const hook = Effect.gen(() =>
      createCode().afterTemplate({ inputs: { name: "acme", organization: "acme", hosting: "managed" }, packageDirectory: "/nowhere" }),
    );
    // Said to hold every service, and holding none: an older jive knows no JiveAccount.
    const olderJive = Context.makeUnsafe<JiveAccount | FileSystem.FileSystem | Path.Path>(new Map());
    const outcome = await Effect.runPromise(pipe(hook, Effect.result, Effect.provideContext(olderJive)));
    expect(outcome).toEqual(Result.fail("this jive can't create an organization on Jive; run `jive upgrade`, remove the new package and create it again"));
  });
});
