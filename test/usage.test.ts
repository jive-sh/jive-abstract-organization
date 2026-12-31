import { expect, test } from "bun:test";
import { Option } from "effect";
import { usedByConnection, usedByItemsConnection } from "../app/connectors/usage";
import { WITH_GITHUB } from "./github-pipeline";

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
