import { expect, test } from "bun:test";
import { Result, Struct } from "effect";
import { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, sourceRepositoryOf } from "../src/shared/source-repository";

/** What the deploy records of its own repository, which provisioning and account choices act for. */
const recorded = { [SOURCE_REPOSITORY_VARIABLE]: "Acme/Site", [SOURCE_REPOSITORY_ID_VARIABLE]: "42", [SOURCE_OWNER_ID_VARIABLE]: "1001" };

test("the organization's repository is read as its deploy recorded it, its name in lower case", () => {
  expect(sourceRepositoryOf(recorded)).toEqual(Result.succeed({ id: "acme/site", immutableId: "42", ownerImmutableId: "1001", branch: "main" }));
});

test.each([
  { variable: SOURCE_REPOSITORY_VARIABLE, malformed: ["", "site", "acme/site/other", "-acme/site", "acme/si te"] },
  { variable: SOURCE_REPOSITORY_ID_VARIABLE, malformed: ["", "0", "042", "4 2", "id"] },
  { variable: SOURCE_OWNER_ID_VARIABLE, malformed: ["", "0", "01001", "acme"] },
])("$variable is refused when it is missing or malformed", ({ variable, malformed }) => {
  const missing = sourceRepositoryOf(Struct.omit(recorded, [variable]));
  expect(missing).toEqual(Result.fail(expect.stringContaining(`(${variable}); the organization's deploy sets it`)));
  for (const value of malformed) expect(sourceRepositoryOf({ ...recorded, [variable]: value })).toEqual(missing);
});
