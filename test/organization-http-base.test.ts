import { describe, expect, test } from "bun:test";
import { namedHttpBase, organizationHttpBase } from "../src/shared/organization-ci";

/** Where a deploy job calls its organization's CI gate: a wrong origin would be handed the job's ID token. */
describe("the HTTP Actions origin of an organization's server", () => {
  test.each([
    { recorded: "https://happy-otter-123.convex.cloud", origin: "https://happy-otter-123.convex.site" },
    { recorded: "https://happy-otter-123.convex.cloud/", origin: "https://happy-otter-123.convex.site" },
    { recorded: "https://happy-otter-123.convex.site", origin: "https://happy-otter-123.convex.site" },
  ])("goes with the address Jive recorded: $recorded", ({ recorded, origin }) => {
    expect(organizationHttpBase(recorded)).toBe(origin);
  });

  test.each([{ recorded: "https://convex.example.com" }, { recorded: "http://127.0.0.1:3210" }, { recorded: "https://convex.cloud.example.com" }])(
    "has to be named for a server elsewhere: $recorded",
    ({ recorded }) => {
      expect(() => organizationHttpBase(recorded)).toThrow("The organization needs an explicit HTTP Actions origin");
      expect(namedHttpBase(recorded)).toBe(recorded);
    },
  );

  test.each([
    { address: "http://happy-otter-123.convex.cloud" },
    { address: "https://user@happy-otter-123.convex.cloud" },
    { address: "https://user:secret@happy-otter-123.convex.cloud" },
    { address: "https://happy-otter-123.convex.cloud/path" },
    { address: "https://happy-otter-123.convex.cloud?query" },
    { address: "https://happy-otter-123.convex.cloud#part" },
    { address: "ftp://127.0.0.1" },
  ])("is never taken from $address", ({ address }) => {
    expect(() => organizationHttpBase(address)).toThrow("Expected an organization HTTP Actions origin");
    expect(() => namedHttpBase(address)).toThrow("Expected an organization HTTP Actions origin");
  });

  test("is never taken from what is no address", () => {
    expect(() => organizationHttpBase("")).toThrow();
    expect(() => namedHttpBase("")).toThrow();
  });
});
