import { describe, expect, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Array, Option, Struct } from "effect";
import { findLockAnswer, isLockDispatch, matchesLockRun, PREPARATION_WORKFLOW } from "../app/dependencies/lock-preparation";
import type { LockRun } from "../app/dependencies/tables";
import { NULL } from "./callers";
import { SERVER, start, useDependencyServer } from "./dependency-server";
import { GITHUB_ACTIONS_ISSUER } from "./github-pipeline";

/** The answer of the organization's own pipeline, which prepares a lockfile for one package, version and commit. */
useDependencyServer();
const HEAD = "a".repeat(40);
const DISPATCH = { package: "jive-connector-task-board-jira", version: "0.2.1", expectedHead: HEAD };
const ANSWER = { ...DISPATCH, manifest: "pinned", jiveSha256: "c".repeat(64), manifestSha256: "a".repeat(64), baseLockSha256: "b".repeat(64), lockfile: "{}" };
const RUN: LockRun = {
  source: { id: "acme/org", immutableId: "101", ownerImmutableId: "201", branch: "main" },
  dispatch: DISPATCH,
  runId: "321",
  expiresAt: 0,
};
const CLAIMS = {
  run_id: "321",
  run_attempt: "1",
  repository: "Acme/org",
  repository_id: "101",
  repository_owner_id: "201",
  workflow_ref: "Acme/org/.github/workflows/pipeline.yml@refs/heads/main",
  job_workflow_ref: PREPARATION_WORKFLOW,
  ref: "refs/heads/main",
  event_name: "workflow_dispatch",
  runner_environment: "github-hosted",
  sha: HEAD,
};
const without = (record: object, name: string) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));
/** Claims of another run, or of a job that isn't the shared pipeline's on the repository's branch. */
const OTHER_CLAIMS = [
  { run_id: "322" },
  { run_attempt: "2" },
  { repository_id: "102" },
  { repository_owner_id: "202" },
  { repository: "Acme/other", workflow_ref: "Acme/other/.github/workflows/pipeline.yml@refs/heads/main" },
  { workflow_ref: "Acme/org/.github/workflows/custom.yml@refs/heads/main" },
  { workflow_ref: "Acme/org/.github/workflows/pipeline.yml@refs/heads/other" },
  { job_workflow_ref: PREPARATION_WORKFLOW.replace("/main", "/test") },
  { ref: "refs/heads/other" },
  { event_name: "push" },
  { runner_environment: "self-hosted" },
  { sha: "b".repeat(40) },
];

describe("a run's answer", () => {
  test("is taken from that run alone, for what it was asked", () => {
    expect(matchesLockRun(RUN, CLAIMS, ANSWER)).toBe(true);
    for (const other of OTHER_CLAIMS) expect({ other, matches: matchesLockRun(RUN, { ...CLAIMS, ...other }, ANSWER) }).toEqual({ other, matches: false });
    for (const name of Object.keys(CLAIMS)) expect({ name, matches: matchesLockRun(RUN, without(CLAIMS, name), ANSWER) }).toEqual({ name, matches: false });
    for (const other of [{ package: "jive-connector-npm" }, { version: "0.2.2" }, { expectedHead: "b".repeat(40) }])
      expect(matchesLockRun(RUN, CLAIMS, { ...ANSWER, ...other })).toBe(false);
  });

  test("is for a connector or a workflow, at one version, on one commit", () => {
    for (const right of [{}, { package: "jive-agentic-workflow-review" }, { version: "1.0.0-rc.1+build.5" }])
      expect(isLockDispatch({ ...DISPATCH, ...right })).toBe(true);
    for (const wrong of [
      { package: "left-pad" },
      { package: "jive-connector-" },
      { package: "jive-connector-Jira" },
      { package: "jive-connector-a/../b" },
      { package: `jive-connector-${"a".repeat(200)}` },
      { version: "latest" },
      { version: "^1.0.0" },
      { version: "1.0" },
      { version: `1.0.0-${"a".repeat(124)}` },
      { expectedHead: "main" },
      { expectedHead: "A".repeat(40) },
      { version: 1 },
    ])
      expect({ wrong, is: isLockDispatch({ ...DISPATCH, ...wrong }) }).toEqual({ wrong, is: false });
  });

  test("holds what it was made from, and nothing it shouldn't", () => {
    expect(findLockAnswer(ANSWER)).toEqual(Option.some(ANSWER));
    for (const large of [
      { manifest: "é".repeat(50_000) },
      { manifest: "x", lockfile: "é".repeat(350_000) },
      { manifest: "x".repeat(50_000), lockfile: "x".repeat(690_000) },
    ])
      expect(Option.isSome(findLockAnswer({ ...ANSWER, ...large }))).toBe(true);
    const wrong: ReadonlyArray<unknown> = [
      ...Object.keys(ANSWER)
        .filter((name) => name !== "jiveSha256")
        .map((name) => without(ANSWER, name)),
      { ...ANSWER, config: {} },
      { ...ANSWER, extra: "" },
      { ...ANSWER, jive: {} },
      { ...ANSWER, jiveSha256: "c".repeat(63) },
      { ...ANSWER, jiveSha256: 1 },
      { ...ANSWER, manifestSha256: "" },
      { ...ANSWER, baseLockSha256: "B".repeat(64) },
      { ...ANSWER, manifest: "" },
      { ...ANSWER, manifest: "x".repeat(100_001) },
      { ...ANSWER, manifest: "é".repeat(50_001) },
      { ...ANSWER, lockfile: "" },
      { ...ANSWER, lockfile: "x".repeat(700_001) },
      { ...ANSWER, lockfile: "é".repeat(350_001) },
      { ...ANSWER, manifest: "x".repeat(50_000), lockfile: "x".repeat(690_001) },
      { ...ANSWER, package: "left-pad" },
      { ...ANSWER, version: "latest" },
      { ...ANSWER, expectedHead: "main" },
      [],
      NULL,
      "x",
    ];
    for (const answer of wrong) expect({ answer, is: Option.isSome(findLockAnswer(answer)) }).toEqual({ answer, is: false });
  });
});

/** An answer of a pipeline from before 0.66.0: with the files it edited beside package.json, or silent about the jive block it read. */
const OLDER = [{ ...ANSWER, config: { "src/convex/installed.ts": "installed", "src/convex/convex.config.ts": "config" } }, without(ANSWER, "jiveSha256")];
test("the answer of an older pipeline is none", () => {
  for (const answer of OLDER) expect(findLockAnswer(answer)).toEqual(Option.none());
});

describe("keeping an answer for the run that waits for it", () => {
  const { source, dispatch, runId } = RUN;
  const bound = async (expiresAt: number) => {
    const started = start(SERVER);
    await started.change("bindLockRun", { source, dispatch, runId, expiresAt });
    return {
      ...started,
      accept: (claims: object = CLAIMS, more: object = {}) => started.change("acceptLockResult", { claims, result: { ...ANSWER, ...more } }),
    };
  };

  test("does so once, after the run was started, and gives it to whoever reads that run", async () => {
    const unbound = start(SERVER);
    expect(await unbound.change("acceptLockResult", { claims: CLAIMS, result: ANSWER })).toEqual({ status: "unbound" });
    expect(await unbound.rowsOf("dependencyLockRuns")).toEqual([]);
    const { accept, read, change } = await bound(Date.now() + 60_000);
    expect(await read("readLockRun", { runId })).toEqual(NULL);
    expect(await accept()).toEqual({ status: "accepted" });
    expect(await accept()).toEqual({ status: "refused" });
    expect(await read("readLockRun", { runId })).toEqual(ANSWER);
    expect(await read("readLockRun", { runId: "322" })).toEqual(NULL);
    await change("clearLockRun", { runId: "322" });
    expect(await read("readLockRun", { runId })).toEqual(ANSWER);
    await change("clearLockRun", { runId });
    expect(await read("readLockRun", { runId })).toEqual(NULL);
  });

  test("is refused for every other run or job, and for another package, version or commit", async () => {
    const { accept, answers } = await bound(Date.now() + 60_000);
    for (const other of OTHER_CLAIMS) expect(await accept({ ...CLAIMS, ...other })).toEqual({ status: "run_id" in other ? "unbound" : "refused" });
    for (const claims of [{ ...CLAIMS, run_id: "321 " }, { ...CLAIMS, run_id: "" }, Struct.omit(CLAIMS, ["run_id"])])
      expect(await accept(claims)).toEqual({ status: "refused" });
    for (const more of [{ version: "0.2.2" }, { package: "jive-connector-npm" }, { expectedHead: "b".repeat(40) }, { manifestSha256: "x" }])
      expect(await accept(CLAIMS, more)).toEqual({ status: "refused" });
    expect(await answers()).toEqual([Option.none()]);
  });

  test("is refused once the run's time is up, and a run is started once", async () => {
    const { accept, change, answers } = await bound(Date.now());
    expect(await accept()).toEqual({ status: "refused" });
    expect(await answers()).toEqual([Option.none()]);
    await expect(change("bindLockRun", { source, dispatch, runId, expiresAt: 1 })).rejects.toThrow("Run already bound");
  });

  test("a run nobody clears is cleared when its time is up", async () => {
    const { app, rowsOf } = await bound(Date.now());
    await app.finishAllScheduledFunctions(() => {});
    expect(await rowsOf("dependencyLockRuns")).toEqual([]);
  });
});

describe("the callback a pipeline returns its answer to", () => {
  const identity = { issuer: GITHUB_ACTIONS_ISSUER, subject: "fixture dispatch", tokenIdentifier: "x", iat: 1, ...CLAIMS };
  const returned = async (maybeIdentity: Option.Option<object>, answer: object) => {
    const { app, change, answers } = start(SERVER);
    await change("bindLockRun", {
      ...Struct.omit(RUN, ["expiresAt"]),
      expiresAt: Date.now() + 60_000,
    });
    const claims = Option.getOrElse(maybeIdentity, () => ({
      issuer: "",
      subject: "",
      tokenIdentifier: "",
    }));
    const said: unknown = await app.action(makeFunctionReference<"action">("callback:take"), { identity: claims, answer });
    return { said, kept: Array.getSomes(await answers()).length };
  };

  test("hands it on with the claims GitHub signed that are text", async () => {
    expect(await returned(Option.some(identity), ANSWER)).toEqual({ said: { status: "accepted" }, kept: 1 });
    expect(await returned(Option.some({ ...identity, run_id: "322" }), ANSWER)).toEqual({ said: { status: "unbound" }, kept: 0 });
  });

  test("takes none from anyone else, and nothing that is no answer", async () => {
    for (const maybeIdentity of [Option.none(), Option.some({ ...identity, issuer: "https://gitlab.example" })])
      expect(await returned(maybeIdentity, ANSWER)).toEqual({ said: "not taken", kept: 0 });
    for (const answer of [{}, { ...ANSWER, config: {} }, without(ANSWER, "lockfile")])
      expect(await returned(Option.some(identity), answer)).toEqual({ said: "not taken", kept: 0 });
  });

  test("takes none of an older pipeline's", async () => {
    for (const answer of OLDER) expect(await returned(Option.some(identity), answer)).toEqual({ said: "not taken", kept: 0 });
  });
});
