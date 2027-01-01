import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit, Option } from "effect";
import {
  COMPUTE_LAUNCHER_MODULE,
  runPostDeployReadback,
  verifyComputeLauncherReadbackReport,
  verifyConnectorReadbackReport,
  verifyWorkflowBudgetsReport,
  verifyWorkflowReadbackAnswer,
  type ComputeLauncherReadbackReport,
  type ConnectorReadbackEntry,
  type ExpectedComputeLauncher,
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
const LAUNCHER: ExpectedComputeLauncher = {
  organization: "jive-sh",
  mount: "computeDigitalOcean",
  module: COMPUTE_LAUNCHER_MODULE,
  maybeWorkerScopedPool: Option.some("jive-compute-test"),
};
const UNSCOPED_LAUNCHER: ExpectedComputeLauncher = { ...LAUNCHER, maybeWorkerScopedPool: Option.none() };

const healthyLauncherReport = (expected: ExpectedComputeLauncher = LAUNCHER): ComputeLauncherReadbackReport => ({
  expected: {
    organization: expected.organization,
    mount: expected.mount,
    module: expected.module,
    workerScopedPool: expected.maybeWorkerScopedPool,
  },
  preparation: {
    status: "present",
    organization: expected.organization,
    mount: expected.mount,
    active: true,
    workerScopedPool: expected.maybeWorkerScopedPool,
  },
  wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
});

const healthyLauncherJson = (expected: ExpectedComputeLauncher = LAUNCHER): string => {
  const poolField = Option.match(expected.maybeWorkerScopedPool, {
    onNone: () => ({}),
    onSome: (workerScopedPool) => ({ workerScopedPool }),
  });
  return JSON.stringify({
    expected: { organization: expected.organization, mount: expected.mount, module: expected.module, ...poolField },
    preparation: { status: "present", organization: expected.organization, mount: expected.mount, active: true, ...poolField },
    wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
  });
};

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

describe("verifyComputeLauncherReadbackReport", () => {
  test("passes when computePreparation is active for the expected installation and the wake job is pending or inProgress", () => {
    expect(verifyComputeLauncherReadbackReport(healthyLauncherReport(LAUNCHER), LAUNCHER)).toEqual([]);
    expect(
      verifyComputeLauncherReadbackReport(
        { ...healthyLauncherReport(LAUNCHER), wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "inProgress" } },
        LAUNCHER,
      ),
    ).toEqual([]);
    expect(verifyComputeLauncherReadbackReport(healthyLauncherReport(UNSCOPED_LAUNCHER), UNSCOPED_LAUNCHER)).toEqual([]);
  });

  test("fails naming computePreparation when preparation is missing, duplicated, inactive, or mismatched", () => {
    const base = healthyLauncherReport(LAUNCHER);
    expect(verifyComputeLauncherReadbackReport({ ...base, preparation: { status: "missing" } }, LAUNCHER)).toEqual(["computePreparation row is missing"]);
    expect(verifyComputeLauncherReadbackReport({ ...base, preparation: { status: "multiple" } }, LAUNCHER)).toEqual([
      "computePreparation has more than one row",
    ]);
    expect(
      verifyComputeLauncherReadbackReport(
        {
          ...base,
          preparation: {
            status: "present",
            organization: "other-org",
            mount: "otherMount",
            active: false,
            workerScopedPool: Option.some("other-pool"),
          },
        },
        LAUNCHER,
      ),
    ).toEqual([
      "computePreparation is inactive (machine starts are still held)",
      "computePreparation organization mismatch: expected jive-sh, got other-org",
      "computePreparation mount mismatch: expected computeDigitalOcean, got otherMount",
      "computePreparation workerScopedPool mismatch: expected jive-compute-test, got other-pool",
    ]);
    expect(
      verifyComputeLauncherReadbackReport(
        {
          ...base,
          preparation: {
            status: "present",
            organization: LAUNCHER.organization,
            mount: LAUNCHER.mount,
            active: true,
            workerScopedPool: Option.none(),
          },
        },
        LAUNCHER,
      ),
    ).toEqual(["computePreparation workerScopedPool mismatch: expected jive-compute-test, got <none>"]);
    expect(
      verifyComputeLauncherReadbackReport(
        {
          ...healthyLauncherReport(UNSCOPED_LAUNCHER),
          preparation: {
            status: "present",
            organization: UNSCOPED_LAUNCHER.organization,
            mount: UNSCOPED_LAUNCHER.mount,
            active: true,
            workerScopedPool: Option.some("unexpected-pool"),
          },
        },
        UNSCOPED_LAUNCHER,
      ),
    ).toEqual(["computePreparation workerScopedPool mismatch: expected <none>, got unexpected-pool"]);
  });

  test("fails naming the recurring wake when computeSchedules or its scheduled job is missing, mismatched, or not live", () => {
    const base = healthyLauncherReport(LAUNCHER);
    expect(verifyComputeLauncherReadbackReport({ ...base, wake: { status: "missing" } }, LAUNCHER)).toEqual([
      "compute launcher recurring wake (computeLauncher:wake) is missing from computeSchedules",
    ]);
    expect(verifyComputeLauncherReadbackReport({ ...base, wake: { status: "multiple" } }, LAUNCHER)).toEqual([
      "compute launcher recurring wake (computeLauncher:wake) has more than one computeSchedules row",
    ]);
    expect(verifyComputeLauncherReadbackReport({ ...base, wake: { status: "jobAbsent" } }, LAUNCHER)).toEqual([
      "compute launcher recurring wake (computeLauncher:wake) scheduled job record is absent",
    ]);
    expect(
      verifyComputeLauncherReadbackReport({ ...base, wake: { status: "scheduled", nameMatches: false, generationMatches: false, state: "failed" } }, LAUNCHER),
    ).toEqual([
      "compute launcher recurring wake scheduled job does not target computeLauncher:wake",
      "compute launcher recurring wake (computeLauncher:wake) scheduled job does not match the current computeSchedules generation",
      "compute launcher recurring wake (computeLauncher:wake) scheduled job is failed, expected pending or inProgress",
    ]);
    for (const state of ["success", "canceled", "unknown"] as const) {
      expect(
        verifyComputeLauncherReadbackReport({ ...base, wake: { status: "scheduled", nameMatches: true, generationMatches: true, state } }, LAUNCHER),
      ).toEqual([`compute launcher recurring wake (computeLauncher:wake) scheduled job is ${state}, expected pending or inProgress`]);
    }
  });

  test("reports both computePreparation and recurring wake failures together when both are invalid", () => {
    const base = healthyLauncherReport(LAUNCHER);
    expect(verifyComputeLauncherReadbackReport({ ...base, preparation: { status: "missing" }, wake: { status: "missing" } }, LAUNCHER)).toEqual([
      "computePreparation row is missing",
      "compute launcher recurring wake (computeLauncher:wake) is missing from computeSchedules",
    ]);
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
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: true,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: true,
        hasComputeLauncherReadbackQuery: false,
      }),
    );
    expect(summary).toEqual({ connectors: 2, workflows: 2, computeLauncher: false });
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
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: false,
      }),
    );
    expect(summary).toEqual({ connectors: 2, workflows: 0, computeLauncher: false });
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
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: false,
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
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: false,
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
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: true,
        hasComputeLauncherReadbackQuery: false,
      }),
    );
    expect(ok).toEqual({ connectors: 0, workflows: 1, computeLauncher: false });

    const missing = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: () => Effect.succeed({ stdout: `[{"workflow":"computeCheck","budgets":null}]` }),
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: true,
        hasWorkflowQuery: true,
        hasWorkflowBudgetsQuery: true,
        hasComputeLauncherReadbackQuery: false,
      }),
    );
    expect(Exit.isFailure(missing)).toBe(true);
    expect(String(Exit.isFailure(missing) ? Cause.squash(missing.cause) : "")).toContain("workflow computeCheck: not registered");
  });

  test("verifies compute launcher readiness when declared and skips it when absent", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const ok = await Effect.runPromise(
      runPostDeployReadback({
        runConvex: (args) => {
          calls.push(args);
          return Effect.succeed({ stdout: healthyLauncherJson(LAUNCHER) });
        },
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.some(LAUNCHER),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: true,
      }),
    );
    expect(ok).toEqual({ connectors: 0, workflows: 0, computeLauncher: true });
    expect(calls).toEqual([["run", "computeLauncher:readback", "{}"]]);

    const skippedCalls: Array<ReadonlyArray<string>> = [];
    const skipped = await Effect.runPromise(
      runPostDeployReadback({
        runConvex: (args) => {
          skippedCalls.push(args);
          return Effect.succeed({ stdout: "{}" });
        },
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: false,
      }),
    );
    expect(skipped).toEqual({ connectors: 0, workflows: 0, computeLauncher: false });
    expect(skippedCalls).toEqual([]);
  });

  test("fails cleanly when computeLauncher:readback is missing, unreachable, unreadable, or reports a failure", async () => {
    const missingExportCalls: Array<ReadonlyArray<string>> = [];
    const missingExport = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: (args) => {
          missingExportCalls.push(args);
          return Effect.succeed({ stdout: "{}" });
        },
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.some(LAUNCHER),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: false,
      }),
    );
    expect(Exit.isFailure(missingExport)).toBe(true);
    expect(String(Exit.isFailure(missingExport) ? Cause.squash(missingExport.cause) : "")).toContain(
      "Export computeLauncher:readback as an internal Query before reading back compute launcher readiness.",
    );
    expect(missingExportCalls).toEqual([]);

    const crashed = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: () => Effect.fail(new Error("boom")),
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.some(LAUNCHER),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: true,
      }),
    );
    expect(Exit.isFailure(crashed)).toBe(true);
    expect(String(Exit.isFailure(crashed) ? Cause.squash(crashed.cause) : "")).toContain("computeLauncher:readback did not answer");

    const unreadable = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: () => Effect.succeed({ stdout: "not-json" }),
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.some(LAUNCHER),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: true,
      }),
    );
    expect(Exit.isFailure(unreadable)).toBe(true);
    expect(String(Exit.isFailure(unreadable) ? Cause.squash(unreadable.cause) : "")).toContain("computeLauncher:readback returned an unreadable report");

    const inactivePrep = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: () =>
          Effect.succeed({
            stdout: JSON.stringify({
              expected: { organization: "jive-sh", mount: "computeDigitalOcean", module: "computeLauncher", workerScopedPool: "jive-compute-test" },
              preparation: {
                status: "present",
                organization: "jive-sh",
                mount: "computeDigitalOcean",
                active: false,
                workerScopedPool: "jive-compute-test",
              },
              wake: { status: "scheduled", nameMatches: true, generationMatches: true, state: "pending" },
            }),
          }),
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.some(LAUNCHER),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: true,
      }),
    );
    expect(Exit.isFailure(inactivePrep)).toBe(true);
    expect(String(Exit.isFailure(inactivePrep) ? Cause.squash(inactivePrep.cause) : "")).toContain("computePreparation is inactive");

    const missingWake = await Effect.runPromiseExit(
      runPostDeployReadback({
        runConvex: () =>
          Effect.succeed({
            stdout: JSON.stringify({
              expected: { organization: "jive-sh", mount: "computeDigitalOcean", module: "computeLauncher", workerScopedPool: "jive-compute-test" },
              preparation: {
                status: "present",
                organization: "jive-sh",
                mount: "computeDigitalOcean",
                active: true,
                workerScopedPool: "jive-compute-test",
              },
              wake: { status: "missing" },
            }),
          }),
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.some(LAUNCHER),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: true,
      }),
    );
    expect(Exit.isFailure(missingWake)).toBe(true);
    expect(String(Exit.isFailure(missingWake) ? Cause.squash(missingWake.cause) : "")).toContain("recurring wake");
  });

  test("verifies computeLauncher:readback on legacy deployments that export it without src/index.ts", async () => {
    const ok = await Effect.runPromise(
      runPostDeployReadback({
        runConvex: () => Effect.succeed({ stdout: healthyLauncherJson(LAUNCHER) }),
        connectors: [],
        workflows: [],
        maybeComputeLauncher: Option.none(),
        hasConnectorReadbackAction: false,
        hasWorkflowModuleExports: false,
        hasWorkflowQuery: false,
        hasWorkflowBudgetsQuery: false,
        hasComputeLauncherReadbackQuery: true,
      }),
    );
    expect(ok).toEqual({ connectors: 0, workflows: 0, computeLauncher: true });
  });
});
