import { describe, expect, test } from "bun:test";
import { jiveAppCommentLink } from "../app/comments/index";

/** The link a run gives for a comment opens it on the organization's Workflows tab in the Jive app, which reads these parameters. */
describe("jiveAppCommentLink", () => {
  test.each([
    {
      name: "a comment on the installed version",
      input: { organization: "jive-sh", workflow: "skillRefinement", version: { kind: "current" as const }, element: "step:judge", comment: "c1" },
      link: "https://jive.sh/organizations?name=jive-sh&tab=workflows&workflow=skillRefinement&version=current&element=step%3Ajudge&comment=c1",
    },
    {
      name: "a comment on a proposal, whose ref is escaped",
      input: { organization: "acme", workflow: "review", version: { kind: "proposal" as const, ref: "a/b c" }, element: "end:done", comment: "c2" },
      link: "https://jive.sh/organizations?name=acme&tab=workflows&workflow=review&version=a%2Fb%20c&element=end%3Adone&comment=c2",
    },
  ])("links $name", ({ input, link }) => {
    expect(jiveAppCommentLink(input)).toBe(link);
  });
});
