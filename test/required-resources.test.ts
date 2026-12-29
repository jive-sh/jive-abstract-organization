import { describe, expect, test } from "bun:test";
import { actionGeneric, componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Array, Option, Schema } from "effect";
import { githubIdentity } from "jive-connector-github";
import { gitHost } from "jive-resource-provider-git-host";
import { requiredRepositoryFunctions } from "../app/connectors/required-repositories";
import { ORGANIZATION_REQUIRED_RESOURCES } from "../app/required-resources";
import { sessionSyncFunctions, sessionSyncTables } from "../app/session-sync/index";
import { createTeamPolicy, teamFunctions, teamTables } from "../app/teams/index";
import { PLAIN } from "./github-pipeline";
import { SYNCED_CALLER_DEFAULTS, isTestSyncedCaller, seedSyncedCallerToken, syncedCaller } from "./synced-session-fixture";

test("an organization requires its infra-as-code repository from the git host provider, and nothing else today", () => {
  expect(ORGANIZATION_REQUIRED_RESOURCES).toEqual([
    { name: "infrastructureRepository", provider: "git-host", type: "repository", label: "Infrastructure repository", deploysServer: true },
  ]);
});

test.each([...ORGANIZATION_REQUIRED_RESOURCES])("$name names a resource type its provider defines", ({ provider, type }) => {
  const defined = [gitHost].filter(({ kind }) => String(kind) === provider);
  expect(defined.flatMap(({ resourceTypes }) => Object.keys(resourceTypes))).toContain(type);
});

test("each required resource has its own name, so a record keyed by name holds one instance per resource", () => {
  const names = ORGANIZATION_REQUIRED_RESOURCES.map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
});

describe("repository choices on the organization's server", () => {
  const organization = "acme";
  const owner = syncedCaller({
    ...SYNCED_CALLER_DEFAULTS,
    accountId: "owner",
    organization,
    isAdmin: true,
  });
  const member = syncedCaller({
    ...SYNCED_CALLER_DEFAULTS,
    accountId: "member",
    organization,
    isAdmin: false,
  });
  const MAIN = {
    id: "octo/main",
    immutableId: "10",
    organization: "octo",
    name: "main",
    ownerImmutableId: "1",
    defaultBranch: "main",
  };
  interface GitHost {
    readonly types: ReadonlyArray<object>;
    readonly account: string;
    /** What the host answers to `repositories.list` and `repositories.get`. */
    readonly list: () => unknown;
    readonly get: unknown;
  }
  const HOST: GitHost = {
    types: [{ provider: "git-host", type: "repository" }],
    account: "1",
    list: () => ({
      status: "listed",
      resources: [
        MAIN,
        { id: "octo/dev", organization: "octo", name: "dev", ownerImmutableId: "1", defaultBranch: "dev" },
        { id: "octo/fork", organization: "octo", name: "fork", ownerImmutableId: "2", defaultBranch: "main" },
        { id: "octo/unowned", organization: "octo", name: "unowned", defaultBranch: "main" },
      ],
    }),
    get: { status: "found", resource: MAIN },
  };

  const start = (host: GitHost) => {
    const grants: Array<unknown> = [];
    const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
    const app = convexTest(defineSchema({ ...sessionSyncTables, ...teamTables }), {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/sessionSync.ts": () => Promise.resolve(sessionSyncFunctions({ organization })),
      "./convex/teams.ts": () =>
        Promise.resolve(
          teamFunctions({
            organization,
            policy: createTeamPolicy(organization, []),
            connectors: [],
            components: {},
          }),
        ),
      "./convex/connectors.ts": () =>
        Promise.resolve(
          requiredRepositoryFunctions({ organization, installed: [{ ...PLAIN, mount: "github", identity: githubIdentity }], components: componentsGeneric() }),
        ),
    });
    app.registerComponent("github", defineSchema({}), {
      "./github/_generated/api.ts": () => Promise.resolve({}),
      "./github/connection.ts": () =>
        Promise.resolve({
          types: queryGeneric({ args: {}, handler: () => [...host.types] }),
          forOrganization: queryGeneric((_ctx, args: { readonly organization: string }) =>
            args.organization === organization ? [{ connection: "own", account: { id: host.account, name: "octo" } }] : [],
          ),
          allow: mutationGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
            grants.push(args);
          }),
        }),
      "./github/repositories.ts": () =>
        Promise.resolve({
          list: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
            calls.push({ name: "list", args });
            return host.list();
          }),
          get: actionGeneric((_ctx, args: Readonly<Record<string, unknown>>) => {
            calls.push({ name: "get", args });
            return host.get;
          }),
        }),
    });
    const as = (identity: object) => {
      const resolve = async (args: object) => {
        if (isTestSyncedCaller(identity)) {
          const sessionToken = await seedSyncedCallerToken(app.run.bind(app), identity, organization);
          return { caller: app, args: { ...args, sessionToken } };
        }
        return {
          caller: app.withIdentity(identity),
          args: { ...args, sessionToken: "invalid" },
        };
      };
      return {
        choices: async (args: object): Promise<unknown> => {
          const { caller, args: withAuth } = await resolve({
            resource: "infrastructureRepository",
            connection: "github:own",
            ...args,
          });
          return caller.action(makeFunctionReference<"action">("connectors:repositoryChoices"), withAuth);
        },
        verify: async (args: object): Promise<unknown> => {
          const { caller, args: withAuth } = await resolve({
            resource: "infrastructureRepository",
            connection: "github:own",
            instance: "octo/main",
            ...args,
          });
          return caller.action(makeFunctionReference<"action">("connectors:verifyRepositoryChoice"), withAuth);
        },
      };
    };
    return { grants, calls, as, owner: as(owner) };
  };
  const refusal = (reason: string) => ({ status: "refused", reason });

  test("the owner sees the repositories their account owns that deploy from main", async () => {
    const server = start(HOST);
    expect(await server.owner.choices({})).toEqual({ status: "listed", repositories: [{ id: "octo/main", name: "octo/main", defaultBranch: "main" }] });
    const issued = { organization, connection: "own", holder: expect.stringMatching(/^organization:required-repository:/) };
    expect(server.grants).toEqual([
      { ...issued, grants: [{ resourceType: "repository", instance: "*", permission: "read" }] },
      { ...issued, grants: [] },
    ]);
    const { holder } = Option.getOrThrow(Array.head(Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ holder: Schema.String })))(server.grants)));
    expect(server.calls).toEqual([{ name: "list", args: { connection: "own", caller: { organization, holder }, parent: { organization: "octo" } } }]);
  });

  test.each([
    {
      name: "a member",
      identity: member,
      args: {},
      host: HOST,
      reason: "Only an owner of this organization may choose a repository.",
    },
    {
      name: "an owner of another organization",
      identity: { ...owner, organization: "other" },
      args: {},
      host: HOST,
      reason: "Only an owner of this organization may choose a repository.",
    },
    {
      name: "a connection that isn't the organization's",
      identity: owner,
      args: { connection: "github:foreign" },
      host: HOST,
      reason: "That connection is not one of this organization's.",
    },
    {
      name: "a connector that isn't installed",
      identity: owner,
      args: { connection: "gitLab:own" },
      host: HOST,
      reason: "That connection cannot provide the required repository.",
    },
    {
      name: "a resource the organization doesn't require",
      identity: owner,
      args: { resource: "anotherRepository" },
      host: HOST,
      reason: "That connection cannot provide the required repository.",
    },
    {
      name: "a connector that hosts no repositories",
      identity: owner,
      args: {},
      host: {
        ...HOST,
        types: [
          { provider: "git-host", type: "organization" },
          { provider: "other", type: "repository" },
        ],
      },
      reason: "That connection cannot provide the required repository.",
    },
  ])("$name gets no read grant", async ({ identity, args, host, reason }) => {
    const server = start(host);
    expect(await server.as(identity).choices(args)).toEqual(refusal(reason));
    expect(await server.as(identity).verify(args)).toEqual(refusal(reason));
    expect(server.grants).toEqual([]);
    expect(server.calls).toEqual([]);
  });

  test("a failed list revokes its grant", async () => {
    const server = start({
      ...HOST,
      list: () => {
        throw new Error("Git host unavailable");
      },
    });
    await expect(server.owner.choices({})).rejects.toThrow("Git host unavailable");
    expect(server.grants).toMatchObject([{ grants: [{ permission: "read" }] }, { grants: [] }]);
  });

  test("the host's own refusal is passed on", async () => {
    const server = start({ ...HOST, list: () => refusal("Sign in again."), get: refusal("Sign in again.") });
    expect(await server.owner.choices({})).toEqual(refusal("Sign in again."));
    expect(await server.owner.verify({})).toEqual(refusal("Sign in again."));
  });

  const { ownerImmutableId: _owner, ...UNOWNED } = MAIN;
  const verified = { status: "verified", repository: { id: "octo/main", immutableId: "10", ownerImmutableId: "1", owner: "octo", name: "main" } };
  test.each([
    { name: "its owner", host: HOST, answer: verified },
    {
      name: "an administrator the host reports",
      host: { ...HOST, account: "2", get: { status: "found", resource: { ...MAIN, viewerCanAdminister: true } } },
      answer: verified,
    },
    { name: "another account", host: { ...HOST, account: "2" }, answer: refusal("The connection does not control that repository.") },
    {
      name: "an account the host doesn't call its administrator",
      host: { ...HOST, account: "2", get: { status: "found", resource: { ...MAIN, viewerCanAdminister: false } } },
      answer: refusal("The connection does not control that repository."),
    },
    {
      name: "an unknown owner",
      host: { ...HOST, get: { status: "found", resource: { ...UNOWNED, viewerCanAdminister: true } } },
      answer: refusal("The git host did not report the repository owner’s ID."),
    },
    {
      name: "a blank owner",
      host: { ...HOST, account: "", get: { status: "found", resource: { ...MAIN, ownerImmutableId: "" } } },
      answer: refusal("The git host did not report the repository owner’s ID."),
    },
    {
      name: "a different default branch",
      host: { ...HOST, get: { status: "found", resource: { ...MAIN, defaultBranch: "trunk" } } },
      answer: refusal("That repository's default branch must be main."),
    },
    { name: "a repository it can't see", host: { ...HOST, get: { status: "missing" } }, answer: refusal("The connection cannot see that repository.") },
    {
      name: "a repository absent from the owner's list",
      host: { ...HOST, list: () => ({ status: "listed", resources: [{ ...MAIN, immutableId: "11" }] }) },
      answer: refusal("The connection does not list that repository among its owner's repositories."),
    },
  ])("verify the choice against its Git host: $name", async ({ host, answer }) => {
    const server = start(host);
    expect(await server.owner.verify({})).toEqual(answer);
    expect(server.grants).toMatchObject([{ grants: [{ resourceType: "repository", instance: "*", permission: "read" }] }, { grants: [] }]);
  });
});
