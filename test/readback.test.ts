import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import {
  runPostDeployReadback,
  verifyConnectorReadbackReport,
  verifyWorkflowBudgetsReport,
  verifyWorkflowReadbackAnswer,
  type ConnectorReadbackEntry,
  type ExpectedConnector,
  type ExpectedWorkflow,
  type RegisteredWorkflowSummary,
} from "../src/deploy/readback";

const GITHUB: ExpectedConnector = { mount: "github", system: "github" };
const DO: ExpectedConnector = { mount: "computeDigitalOcean", system: "digitalocean" };
const COMPUTE_CHECK: ExpectedWorkflow = {
  name: "computeCheck",
  maybePackage: Option.some({ name: "jive-agentic-workflow-compute-check", version: "0.10.0" }),
};
const COMMENT_ANSWERING: ExpectedWorkflow = {
  name: "commentAnswering",
  maybePackage: Option.some({ name: "jive-agentic-workflow-comment-answering", version: "0.4.0" }),
};
const INLINE_WORKFLOW: ExpectedWorkflow = { name: "tally", maybePackage: Option.none() };

const okEntry = (mount: string, system: string): ConnectorReadbackEntry => ({
  status: "ok",
  mount,
  system,
  types: [{ provider: "git-host", type: "repository" }],
});

type PinnedPackage = { readonly name: string; readonly version: string };
const registeredSummary = (name: string, maybePackage: Option.Option<PinnedPackage>): Option.Option<RegisteredWorkflowSummary> =>
  Option.some({ graph: { name }, version: "v-1", package: maybePackage });

describe("verifyConnectorReadbackReport", () => {
  test("passes when every expected connector mount answers with status ok and matching system", () => {
    expect(verifyConnectorReadbackReport([okEntry("github", "github"), okEntry("computeDigitalOcean", "digitalocean")], [GITHUB, DO])).toEqual([]);
  });

  test("reports failed mounts, missing expected mounts, duplicates, and system mismatches together", () => {
    const entries: ReadonlyArray<ConnectorReadbackEntry> = [
      { status: "failed", mount: "github", system: "github", reason: "connection:types did not answer" },
      okEntry("computeDigitalOcean", "aws"),
      okEntry("computeDigitalOcean", "aws"),
      { status: "failed", mount: "maple", system: "maple", reason: "connection:types is not mounted" },
    ];
    expect(verifyConnectorReadbackReport(entries, [GITHUB, DO, { mount: "cloudflare", system: "cloudflare" }])).toEqual([
      "connector github (github): connection:types did not answer",
      "connector computeDigitalOcean: reported more than once by connectors:readback",
      "connector maple (maple): connection:types is not mounted",
      "connector computeDigitalOcean: expected system digitalocean, got aws",
      "connector cloudflare (cloudflare): not reported by connectors:readback",
    ]);
  });
});

describe("verifyWorkflowReadbackAnswer", () => {
  test("passes when the workflow is registered with matching graph name and pinned package version", () => {
    expect(verifyWorkflowReadbackAnswer(COMPUTE_CHECK, registeredSummary("computeCheck", COMPUTE_CHECK.maybePackage))).toEqual(Option.none());
    expect(verifyWorkflowReadbackAnswer(INLINE_WORKFLOW, registeredSummary("tally", Option.none()))).toEqual(Option.none());
  });

  test("fails when unregistered, graph name differs, package is missing, or package name/version mismatches", () => {
    expect(verifyWorkflowReadbackAnswer(COMPUTE_CHECK, Option.none())).toEqual(Option.some("workflow computeCheck: not registered"));
    expect(verifyWorkflowReadbackAnswer(COMPUTE_CHECK, registeredSummary("other", COMPUTE_CHECK.maybePackage))).toEqual(
      Option.some("workflow computeCheck: registered graph name was other"),
    );
    expect(verifyWorkflowReadbackAnswer(COMPUTE_CHECK, registeredSummary("computeCheck", Option.none()))).toEqual(
      Option.some("workflow computeCheck: expected jive-agentic-workflow-compute-check@0.10.0, but registration recorded no package"),
    );
    const maybeWrongVersion = registeredSummary("computeCheck", Option.some({ name: "jive-agentic-workflow-compute-check", version: "0.9.0" }));
    expect(verifyWorkflowReadbackAnswer(COMPUTE_CHECK, maybeWrongVersion)).toEqual(
      Option.some("workflow computeCheck: expected jive-agentic-workflow-compute-check@0.10.0, got jive-agentic-workflow-compute-check@0.9.0"),
    );
    const maybeWrongName = registeredSummary("computeCheck", Option.some({ name: "other-workflow", version: "0.10.0" }));
    expect(verifyWorkflowReadbackAnswer(COMPUTE_CHECK, maybeWrongName)).toEqual(
      Option.some("workflow computeCheck: expected jive-agentic-workflow-compute-check@0.10.0, got other-workflow@0.10.0"),
    );
  });
});

describe("verifyWorkflowBudgetsReport", () => {
  test("passes when every workflow has budgets and reports any unregistered workflow", () => {
    expect(
      verifyWorkflowBudgetsReport([
        { workflow: "computeCheck", budgets: Option.some({ agents: 0, cpu: 1 }) },
        { workflow: "skillRefinement", budgets: Option.some({ agents: 2, cpu: 2 }) },
      ]),
    ).toEqual([]);
    expect(
      verifyWorkflowBudgetsReport([
        { workflow: "computeCheck", budgets: Option.some({ agents: 0, cpu: 1 }) },
        { workflow: "skillRefinement", budgets: Option.none() },
      ]),
    ).toEqual(["workflow skillRefinement: not registered"]);
  });
});

describe("runPostDeployReadback", () => {
  const workflowJson = (name: string, maybePackage: Option.Option<{ readonly name: string; readonly version: string }>) =>
    JSON.stringify({
      graph: { name, steps: [] },
      version: "v-1",
      budgets: { agents: 0, cpu: 1 },
      ...(Option.isSome(maybePackage) ? { package: maybePackage.value } : {}),
    });

  test("reads connectors via connectors:readback and every workflow via workflows:workflow", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const answers = new Map<string, string>([
      ["run connectors:readback {}", JSON.stringify([okEntry("github", "github"), okEntry("computeDigitalOcean", "digitalocean")])],
      [`run workflows:workflow ${JSON.stringify({ workflow: "computeCheck" })}`, workflowJson("computeCheck", COMPUTE_CHECK.maybePackage)],
      [`run workflows:workflow ${JSON.stringify({ workflow: "commentAnswering" })}`, workflowJson("commentAnswering", COMMENT_ANSWERING.maybePackage)],
    ]);
    const summary = await Effect.runPromise(
      runPostDeployReadback({
        runConvex: (args) => {
          calls.push(args);
          const maybeOut = Option.fromUndefinedOr(answers.get(args.join(" ")));
          return Option.match(maybeOut, {
            onNone: () => Effect.fail(new Error("unexpected call")),
            onSome: (stdout) => Effect.succeed({ stdout }),
          });
        },
        connectors: [GITHUB, DO],
        workflows: [COMPUTE_CHECK, COMMENT_ANSWERING],
        hasConnectorReadbackAction: true,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: true,
      }),
    );
    expect(summary).toEqual({ connectors: 2, workflows: 2 });
    expect(calls).toEqual([
      ["run", "connectors:readback", "{}"],
      ["run", "workflows:workflow", JSON.stringify({ workflow: "computeCheck" })],
      ["run", "workflows:workflow", JSON.stringify({ workflow: "commentAnswering" })],
    ]);
  });

  test("falls back to per-component connection:types when connectors:readback is not exported", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const summary = await Effect.runPromise(
      runPostDeployReadback({
        runConvex: (args) => {
          calls.push(args);
          return Effect.succeed({ stdout: JSON.stringify([{ provider: "git-host", type: "repository" }]) });
        },
        connectors: [GITHUB, DO],
        workflows: [],
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
      }),
    );
    expect(summary).toEqual({ connectors: 2, workflows: 0 });
    expect(calls).toEqual([
      ["run", "--component", "github", "connection:types", "{}"],
      ["run", "--component", "computeDigitalOcean", "connection:types", "{}"],
    ]);
  });

  test("collects connector and workflow failures together and fails cleanly", async () => {
    const exit = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: (args) => {
          const key = args.join(" ");
          if (key === "run --component github connection:types {}") return Effect.fail(new Error("unreachable"));
          if (key === "run --component computeDigitalOcean connection:types {}") return Effect.succeed({ stdout: "not-json" });
          if (key === `run workflows:workflow ${JSON.stringify({ workflow: "computeCheck" })}`) return Effect.succeed({ stdout: "null" });
          return Effect.fail(new Error("workflow crashed"));
        },
        connectors: [GITHUB, DO],
        workflows: [COMPUTE_CHECK, INLINE_WORKFLOW],
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: false,
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const message = String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "");
    expect(message).toContain("connector github (github): connection:types did not answer");
    expect(message).toContain("connector computeDigitalOcean (digitalocean): connection:types returned an unreadable response");
    expect(message).toContain("workflow computeCheck: not registered");
    expect(message).toContain("workflow tally: did not answer");
  });

  test("fails cleanly when the deployed workflows module does not export internal workflows:workflow", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const exit = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: (args) => {
          calls.push(args);
          return Effect.succeed({ stdout: "[]" });
        },
        connectors: [],
        workflows: [COMPUTE_CHECK],
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")).toContain(
      "Export workflows:workflow as an internal Query before reading back installed workflows.",
    );
    expect(calls).toEqual([]);
  });

  test("uses workflows:budgets to verify legacy deployments that list no workflows from src/index.ts", async () => {
    const ok = await Effect.runPromise(
      runPostDeployReadback({
        runConvex: () => Effect.succeed({ stdout: JSON.stringify([{ workflow: "computeCheck", budgets: { agents: 0, cpu: 1 } }]) }),
        connectors: [],
        workflows: [],
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: true,
      }),
    );
    expect(ok).toEqual({ connectors: 0, workflows: 1 });

    const missing = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: () => Effect.succeed({ stdout: `[{"workflow":"computeCheck","budgets":null}]` }),
        connectors: [],
        workflows: [],
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: true,
      }),
    );
    expect(Exit.isFailure(missing)).toBe(true);
    expect(String(Exit.isFailure(missing) ? Cause.squash(missing.cause) : "")).toContain("workflow computeCheck: not registered");
  });
});
