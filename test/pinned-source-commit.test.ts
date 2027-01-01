import { sessionSyncTables, teamTables, authorizeWorkerSession } from "../app/index";
import { seedSyncedCallerToken } from "./synced-session-fixture";
import { describe, expect, test } from "bun:test";
import { computeLauncherTables, resourceTables, spendingLimitTables, workerFunctions, workerTables, workflowAdmissionTables } from "@jive-sh/workflow-platform";
import { actionGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server";
import { convexTest } from "convex-test";
import { Option, Schema } from "effect";
import { NULL, ORGANIZATION } from "./callers";
import { machine, run, SERVER as WORKER_SERVER, signAsServer } from "./worker-server";
import { functionsOf, SERVER, type Server } from "./workflow-server";
import { workflowReferences } from "./workflow-references";

/**
 * A step's source commit, from the deploy that binds the repository to the GitHub connector that takes the commit:
 * `workflows:bindingImmutableIds` reads the repository's immutable id directly with `{ connection, organization, id }`
 * (zero `caller` or connector `grants`), `workflows:bindResource` stores the pin on `resourceBindings`, and
 * `workers:resourceCall` -> `workflows:callResource` rewrites `id` to the binding's immutable id when pinned before
 * invoking `repositories:commitSource` with `{ connection, organization, id, ... }`.
 */
signAsServer();

const REPOSITORY = "acme/app";
const FIRST = "1515672628";
const OWNER = "5025138";
const worker = { ...machine, organization: ORGANIZATION };
const running = { run: "r1", status: "running", workflow: "review", step: "write" };
const declaresCode: Server = {
  ...SERVER,
  resources: { code: { provider: "git-host", type: "repository", permissions: ["read", "write-source"] } },
  lists: ["code"],
  bindings: [],
  runs: { r1: running },
};

const GetArgs = Schema.Struct({ connection: Schema.String, organization: Schema.String, id: Schema.String });
const Commit = Schema.Struct({ ...GetArgs.fields, repositoryImmutableId: Schema.String });

const start = async () => {
  /** What GitHub has under each name, by its immutable id, plus any legacy `connection:allow` calls (must stay empty). */
  const github = { repositories: new Map([[REPOSITORY, FIRST]]), allowCalls: 0 };
  const refused = (reason: string) => ({ status: "refused", reason });

  const access = {
    ...WORKER_SERVER.settings,
    maybeAuthorizeSession: Option.some(authorizeWorkerSession()),
    organization: ORGANIZATION,
    module: "workers",
    workflows: workflowReferences,
  };
  const app = convexTest(
    defineSchema({
      ...resourceTables,
      ...computeLauncherTables,
      ...spendingLimitTables,
      ...workflowAdmissionTables,
      ...workerTables,
      ...sessionSyncTables,
      ...teamTables,
    }),
    {
      "./convex/_generated/api.ts": () => Promise.resolve({}),
      "./convex/workflows.ts": () => Promise.resolve(functionsOf(declaresCode)),
      "./convex/workers.ts": () => Promise.resolve(workerFunctions(access)),
    },
  );
  for (const name of ["review", "tally"]) {
    app.registerComponent(name, defineSchema({}), {
      [`./${name}/_generated/api.ts`]: () => Promise.resolve({}),
      [`./${name}/worker.ts`]: () => Promise.resolve({ runOf: queryGeneric(() => (name === "review" ? running : NULL)) }),
    });
  }
  app.registerComponent("github", defineSchema({}), {
    "./github/_generated/api.ts": () => Promise.resolve({}),
    "./github/connection.ts": () =>
      Promise.resolve({
        types: queryGeneric(() => [{ provider: "git-host", type: "repository" }]),
        schema: queryGeneric({
          args: {},
          handler: () => [
            {
              provider: "git-host",
              resourceTypes: [
                {
                  name: "repository",
                  module: "repositories",
                  requires: { create: "write-source", get: "read", list: "read", update: "write-source", remove: "write-source" },
                  spec: { type: "object", value: {} },
                  operations: [{ name: "commitSource", requires: "write-source", args: {}, idArguments: [] }],
                },
              ],
            },
          ],
        }),
        forOrganization: queryGeneric((_ctx, { organization }: { organization: string }) =>
          organization === ORGANIZATION ? [{ connection: "g1", account: { id: "team", name: "Team" } }] : [],
        ),
        allow: mutationGeneric(() => {
          github.allowCalls += 1;
          return NULL;
        }),
      }),
    "./github/repositories.ts": () =>
      Promise.resolve({
        get: actionGeneric((_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
          if ("caller" in args) return refused("unexpected caller argument");
          const { organization, id } = Schema.decodeUnknownSync(GetArgs)(args);
          if (organization !== ORGANIZATION) return refused("wrong organization");
          const maybeByName = Option.fromUndefinedOr(github.repositories.get(id));
          if (Option.isSome(maybeByName)) {
            return { status: "found", resource: { id, immutableId: maybeByName.value, ownerImmutableId: OWNER } };
          }
          for (const [name, immutableId] of github.repositories.entries()) {
            if (immutableId === id) return { status: "found", resource: { id: name, immutableId, ownerImmutableId: OWNER } };
          }
          return { status: "missing" };
        }),
        commitSource: actionGeneric((_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
          if ("caller" in args) return refused("unexpected caller argument");
          const { organization, id, repositoryImmutableId } = Schema.decodeUnknownSync(Commit)(args);
          if (organization !== ORGANIZATION) return refused("wrong organization");
          if (id !== repositoryImmutableId) {
            return refused("Writing source requires a grant pinned to this GitHub repository");
          }
          return Option.contains(Option.fromUndefinedOr(github.repositories.get(REPOSITORY)), repositoryImmutableId)
            ? { status: "committed", commit: "b".repeat(40) }
            : { status: "missing" };
        }),
      }),
  });
  await app.run(async ({ db }) => {
    await db.insert("workerRuns", run({ device: Option.getOrThrow(worker.maybeDeviceId) }));
  });

  const act = (name: string, args: object): Promise<unknown> =>
    app.action(makeFunctionReference<"action">(`workflows:${name}`), {
      ...args,
    });
  const bind = (args: object): Promise<unknown> =>
    app.mutation(makeFunctionReference<"mutation">("workflows:bindResource"), {
      ...args,
    });
  const sessionToken = await seedSyncedCallerToken(app.run, { ...worker, isAdmin: true }, ORGANIZATION);
  const call = (args: object): Promise<unknown> =>
    app.action(makeFunctionReference<"action">("workers:resourceCall"), {
      sessionToken,
      run: "r1",
      resource: "code",
      module: "repositories",
      ...args,
    });
  return { github, act, bind, call };
};

const manifest = { workflow: "review", resource: "code", connection: "github:g1", instance: REPOSITORY };
const commit = (repositoryImmutableId: string) => ({
  function: "commitSource",
  args: { repositoryImmutableId, ownerImmutableId: OWNER, branch: "main", expectedHead: "a".repeat(40), title: "Install a change", files: [] },
});

describe("a step's source commit on a repository the deploy pinned", () => {
  test("is taken by the GitHub connector, and refused once another repository has the name", async () => {
    const { github, act, bind, call } = await start();
    const answers = await act("bindingImmutableIds", { bindings: [manifest] });
    expect(answers).toEqual([{ workflow: "review", resource: "code", status: "read", provider: "git-host", immutableId: FIRST }]);
    expect(github.allowCalls).toBe(0);
    await bind({ ...manifest, immutableId: FIRST });
    expect(github.allowCalls).toBe(0);
    expect(await call({ function: "get" })).toMatchObject({ status: "found", resource: { immutableId: FIRST } });
    expect(await call(commit(FIRST))).toEqual({ status: "committed", commit: "b".repeat(40) });

    github.repositories.set(REPOSITORY, "999");
    expect(await call({ function: "get" })).toEqual({ status: "missing" });
    expect(await call(commit("999"))).toEqual({ status: "refused", reason: "Writing source requires a grant pinned to this GitHub repository" });
    expect(await call(commit(FIRST))).toEqual({ status: "missing" });
  });

  test("is refused before reaching the GitHub connector where the binding was made without the immutable id", async () => {
    const { call, bind } = await start();
    await bind(manifest);
    expect(await call(commit(FIRST))).toEqual({
      status: "refused",
      reason: "resource code of review is unbound: its connector names it by an immutable id, and none is stored: deploy the organization, which reads it",
    });
  });

  test("never gets as far as binding where the repository isn't there, or isn't the one the manifest pins", async () => {
    const { github, act } = await start();
    expect(await act("bindingImmutableIds", { bindings: [{ ...manifest, immutableId: "12" }] })).toEqual([
      { workflow: "review", resource: "code", status: "refused", reason: `the manifest pins it to 12, and its connector answers ${FIRST}` },
    ]);
    github.repositories.delete(REPOSITORY);
    expect(await act("bindingImmutableIds", { bindings: [manifest] })).toEqual([
      { workflow: "review", resource: "code", status: "refused", reason: `github has no repository ${REPOSITORY}` },
    ]);
    expect(github.allowCalls).toBe(0);
  });
});
