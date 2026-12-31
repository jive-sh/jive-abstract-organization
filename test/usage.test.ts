import { expect, test } from "bun:test";
import { TaskSchema, Workflow, type OrganizationWorkflow } from "@jive-sh/workflow-platform";
import { Option, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import { neededByResource, neededForByResource, ORGANIZATION_REPOSITORY_LABEL, usedByConnection, usedByItemsConnection } from "../app/connectors/usage";
import { connector, RESOURCE_METADATA_DEFAULTS, resourceProvider } from "../app/teams/index";
import { PLAIN, WITH_GITHUB } from "./github-pipeline";

const connectionId = "github:one";
const source = {
  id: "jive-sh/organization",
  immutableId: "9901",
  ownerImmutableId: "12",
  branch: "main",
};
const organization = {
  kind: "repository",
  label: "Organization repository",
  repository: source.id,
  url: "https://github.com/jive-sh/organization",
} as const;
const repositoryBinding = (scopeId: string) =>
  ({
    scopeKind: "repository",
    scopeId,
    provider: "git-host",
    connectionId,
  }) as const;
const input = {
  installed: WITH_GITHUB,
  connections: [
    {
      mount: "github",
      connectionId,
      types: [{ provider: "git-host", type: "repository" }],
      enabled: [],
    },
  ],
  defaults: [],
  workflowResourceBindings: [],
  cliBindings: [],
  repositoryAccounts: [],
  hasRepositoryAccounts: true,
  maybeSourceRepository: Option.some(source),
};

test("repository IDs and case variants resolve to the pinned account once, without exposing unknown IDs", () => {
  const usage = {
    ...input,
    cliBindings: ["1444982662", "JIVE-SH/Docs", "12345", "jive-sh/..", "jive-sh/.", "jive-sh/library"].map(repositoryBinding),
    repositoryAccounts: [
      {
        id: "1444982662",
        name: "jive-sh/docs",
        connectionId: Option.some(connectionId),
      },
    ],
  };
  expect(usedByItemsConnection(usage)(connectionId)).toEqual([
    {
      kind: "repository",
      label: "jive-sh/docs",
      repository: "jive-sh/docs",
      url: "https://github.com/jive-sh/docs",
    },
    {
      kind: "repository",
      label: "jive-sh/library",
      repository: "jive-sh/library",
      url: "https://github.com/jive-sh/library",
    },
  ]);
  expect(usedByConnection(usage)(connectionId)).toEqual(["jive-sh/docs", "jive-sh/library"]);
});

test("a CLI binding resolves an unpinned account by ID or case-insensitive name", () => {
  for (const scopeId of ["1444982662", "JIVE-SH/docs"]) {
    const usage = {
      ...input,
      cliBindings: [repositoryBinding(scopeId)],
      repositoryAccounts: [{ id: "1444982662", name: "jive-sh/docs", connectionId: Option.none() }],
    };
    expect(usedByConnection(usage)(connectionId)).toEqual(["jive-sh/docs"]);
  }
});

test("a CLI binding resolves a known repository by ID or case-insensitive name without any pins", () => {
  for (const scopeId of ["1444982662", "JIVE-SH/docs"]) {
    const usage = {
      ...input,
      cliBindings: [repositoryBinding(scopeId)],
      knownRepositories: [
        { id: "1444982662", name: "jive-sh/docs" },
        { id: "43", name: "jive-sh/unbound" },
      ],
    };
    expect(usedByConnection(usage)(connectionId)).toEqual(["jive-sh/docs"]);
  }
});

test("the source comes first, followed by workflows from both binding sources", () => {
  const usage = {
    ...input,
    cliBindings: [
      repositoryBinding("9901"),
      repositoryBinding("JIVE-SH/organization"),
      {
        scopeKind: "workflow",
        scopeId: "audit",
        provider: "git-host",
        connectionId,
      } as const,
    ],
    workflowResourceBindings: [{ workflow: "deploy", connection: connectionId }],
  };
  expect(usedByItemsConnection(usage)(connectionId)).toEqual([
    organization,
    { kind: "workflow", label: "audit", workflow: "audit" },
    { kind: "workflow", label: "deploy", workflow: "deploy" },
  ]);
});

test("both source pins and the sole deploying connection link to the source repository", () => {
  expect(
    usedByItemsConnection({
      ...input,
      repositoryAccounts: [
        {
          id: source.immutableId,
          name: source.id,
          connectionId: Option.some(connectionId),
        },
      ],
    })(connectionId),
  ).toEqual([organization]);
  expect(usedByItemsConnection({ ...input, hasRepositoryAccounts: false })(connectionId)).toEqual([organization]);
});

test("malformed repository names omit GitHub links", () => {
  const usage = {
    ...input,
    repositoryAccounts: [
      {
        id: "1444982662",
        name: "not a slug",
        connectionId: Option.some(connectionId),
      },
    ],
  };
  expect(usedByItemsConnection(usage)(connectionId)).toStrictEqual([{ kind: "repository", label: "not a slug", repository: "not a slug" }]);
});

const noopStep = {
  ...Workflow.STEP_DEFAULTS,
  endStates: ["done"],
  run: function* () {
    return Workflow.outcome("done");
  },
} as const;

const workflowWithResources = (
  name: string,
  resources: Readonly<Record<string, { readonly provider: string; readonly type: string; readonly permissions: ReadonlyArray<string> }>>,
): OrganizationWorkflow => {
  const base = Workflow.make({
    ...Workflow.WORKFLOW_DEFAULTS,
    name,
    task: TaskSchema.make({ fields: Schema.Struct({}) }),
    endStates: ["done"],
    budgets: { agents: 0, cpu: 1 },
    events: { arrive: { ...Workflow.EVENT_DEFAULTS, kind: "task" } },
    steps: (steps) => ({ run: steps.code(noopStep) }),
    lines: [
      { ...Workflow.LINE_DEFAULTS, from: { event: "arrive" }, to: { step: "run" } },
      { ...Workflow.LINE_DEFAULTS, from: { step: "run", endState: "done" }, to: { end: "done" } },
    ],
  });
  return {
    ...base,
    graph: {
      ...base.graph,
      resources: Object.fromEntries(
        Object.entries(resources).map(([key, value]) => [key, { provider: value.provider, type: value.type, permissions: [...value.permissions] }]),
      ),
    },
  };
};

test("neededByResource resolves workflows and repositories across required resources, declared resources, and CLI bindings", () => {
  const primaryGithub = connector({ ...PLAIN, mount: "github", identity: githubIdentity, requestedResources: true });
  const secondaryGithub = connector({ ...PLAIN, mount: "githubSecondary", identity: githubIdentity, requestedResources: true });
  const git = resourceProvider(gitHost);
  const declaredResources = [
    git.resource("organization", { connector: primaryGithub, id: "jive-sh" }, RESOURCE_METADATA_DEFAULTS),
    git.resource("repository", { connector: primaryGithub, id: "*" }, RESOURCE_METADATA_DEFAULTS),
    git.resource("repository", { connector: primaryGithub, id: "jive-sh/site" }, RESOURCE_METADATA_DEFAULTS),
    git.resource("repository", { connector: secondaryGithub, id: "jive-sh/secondary" }, RESOURCE_METADATA_DEFAULTS),
  ];
  const reviewWorkflow = workflowWithResources("codeReview", {
    repo: { provider: "git-host", type: "repository", permissions: ["read"] },
  });
  const metricsWorkflow = workflowWithResources("metricsSync", {
    metric: { provider: "observability", type: "metric", permissions: ["write"] },
  });
  const workflowResourceBindings = [
    { workflow: "releaseFlow", provider: "git-host", type: "repository" },
    { workflow: "metricsSync", provider: "observability", type: "metric" },
  ];
  const cliBindings = [
    { scopeKind: "workflow" as const, scopeId: "auditFlow", provider: "observability", maybeResource: Option.none() },
    { scopeKind: "workflow" as const, scopeId: "metricOnlyFlow", provider: "observability", maybeResource: Option.some("metric") },
    { scopeKind: "repository" as const, scopeId: "9901", provider: "git-host", maybeResource: Option.none() },
    { scopeKind: "repository" as const, scopeId: "1444982662", provider: "git-host", maybeResource: Option.some("repository") },
    { scopeKind: "repository" as const, scopeId: "JIVE-SH/Docs", provider: "git-host", maybeResource: Option.some("repository") },
    { scopeKind: "repository" as const, scopeId: "12345", provider: "git-host", maybeResource: Option.none() },
    { scopeKind: "repository" as const, scopeId: "jive-sh/..", provider: "git-host", maybeResource: Option.none() },
    { scopeKind: "repository" as const, scopeId: "jive-sh/library", provider: "observability", maybeResource: Option.some("metric") },
  ];

  const neededBy = neededByResource({
    workflows: [reviewWorkflow, metricsWorkflow],
    workflowResourceBindings,
    cliBindings,
    declaredResources,
    knownRepositories: [{ id: "1444982662", name: "jive-sh/Docs" }],
    repositoryAccounts: [],
    maybeSourceRepository: Option.some(source),
  });

  expect(neededBy("git-host", "repository", Option.some("github"))).toEqual({
    workflows: ["codeReview", "releaseFlow"],
    repositories: ["jive-sh/Docs", "jive-sh/organization", "jive-sh/site"],
  });
  expect(neededBy("git-host", "repository", Option.some("githubSecondary"))).toEqual({
    workflows: ["codeReview", "releaseFlow"],
    repositories: ["jive-sh/Docs", "jive-sh/organization", "jive-sh/secondary"],
  });
  expect(neededBy("git-host", "repository")).toEqual({
    workflows: ["codeReview", "releaseFlow"],
    repositories: ["jive-sh/Docs", "jive-sh/organization", "jive-sh/secondary", "jive-sh/site"],
  });
  expect(neededBy("observability", "metric")).toEqual({
    workflows: ["auditFlow", "metricOnlyFlow", "metricsSync"],
    repositories: ["jive-sh/library"],
  });
  expect(neededBy("observability", "monitor")).toEqual({
    workflows: ["auditFlow"],
    repositories: [],
  });

  const withoutSource = neededByResource({
    workflows: [reviewWorkflow],
    workflowResourceBindings: [],
    cliBindings: [],
    declaredResources: [],
    knownRepositories: [],
    repositoryAccounts: [],
    maybeSourceRepository: Option.none(),
  });
  expect(withoutSource("git-host", "repository")).toEqual({
    workflows: ["codeReview"],
    repositories: [ORGANIZATION_REPOSITORY_LABEL],
  });

  const neededFor = neededForByResource({ workflows: [reviewWorkflow], workflowResourceBindings });
  expect(neededFor("git-host", "repository")).toEqual([ORGANIZATION_REPOSITORY_LABEL, "codeReview", "releaseFlow"]);
});
