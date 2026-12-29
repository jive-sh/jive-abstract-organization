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
 * `workflows:bindingImmutableIds` reads the repository's immutable id, `workflows:bindResource` pins the workflow's
 * `write-source` grant to it, and the step commits through `workers:resourceCall`. The GitHub connector here keeps its
 * grants and checks them as `jive-abstract-connector` 0.23.0 and `jive-connector-github` 0.14.0 do: a call's pins are the ids of
 * every grant of its permission, none as soon as one grant pins none (`connector.ts` `authorized`), and `commitSource`
 * refuses unless those pins include the repository id it names, then answers `missing` where the repository of that name
 * now has another id (`sourceCommit.ts` `commitSource`).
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

const Grant = Schema.Struct({
  resourceType: Schema.String,
  instance: Schema.String,
  permission: Schema.String,
  immutableId: Schema.optionalKey(Schema.String),
});
type Grant = typeof Grant.Type;
const Allowed = Schema.Struct({ holder: Schema.String, grants: Schema.Array(Grant) });
const Caller = Schema.Struct({ caller: Schema.Struct({ holder: Schema.String }), id: Schema.String });
const Commit = Schema.Struct({ ...Caller.fields, repositoryImmutableId: Schema.String });

const start = async () => {
  /** What GitHub has under each name, by its immutable id, and every grant the connector keeps, by its holder. */
  const github = { repositories: new Map([[REPOSITORY, FIRST]]), grants: new Map<string, ReadonlyArray<Grant>>() };
  const grantsOf = (holder: string, id: string, permission: string): ReadonlyArray<Grant> =>
    Option.getOrElse(Option.fromUndefinedOr(github.grants.get(holder)), () => []).filter(
      (grant) => grant.resourceType === "repository" && grant.instance === id && grant.permission === permission,
    );
  const pinsOf = (granted: ReadonlyArray<Grant>): Option.Option<ReadonlyArray<string>> =>
    Option.all(granted.map((grant) => Option.fromUndefinedOr(grant.immutableId)));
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
        forOrganization: queryGeneric((_ctx, { organization }: { organization: string }) =>
          organization === ORGANIZATION ? [{ connection: "g1", account: { id: "team", name: "Team" } }] : [],
        ),
        allow: mutationGeneric((_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
          const { holder, grants } = Schema.decodeUnknownSync(Allowed)(args);
          github.grants.set(holder, grants);
          return NULL;
        }),
      }),
    "./github/repositories.ts": () =>
      Promise.resolve({
        get: actionGeneric((_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
          const { caller, id } = Schema.decodeUnknownSync(Caller)(args);
          if (grantsOf(caller.holder, id, "read").length === 0) return refused(`${caller.holder} has no grant of "read" on the repository "${id}"`);
          // Under a pinned grant a read names the pin, so a read without one is refused, as `byName` refuses it.
          if (Option.isSome(pinsOf(grantsOf(caller.holder, id, "read"))))
            return refused("This GitHub connector cannot perform resource operations using an immutable ID grant");
          return Option.match(Option.fromUndefinedOr(github.repositories.get(id)), {
            onNone: () => ({ status: "missing" }),
            onSome: (immutableId) => ({ status: "found", resource: { id, immutableId, ownerImmutableId: OWNER } }),
          });
        }),
        commitSource: actionGeneric((_ctx: unknown, args: Readonly<Record<string, unknown>>) => {
          const { caller, id, repositoryImmutableId } = Schema.decodeUnknownSync(Commit)(args);
          const granted = grantsOf(caller.holder, id, "write-source");
          if (granted.length === 0) return refused(`${caller.holder} has no grant of "write-source" on the repository "${id}"`);
          if (!Option.exists(pinsOf(granted), (pins) => pins.includes(repositoryImmutableId))) {
            return refused("Writing source requires a grant pinned to this GitHub repository");
          }
          return Option.contains(Option.fromUndefinedOr(github.repositories.get(id)), repositoryImmutableId)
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
    // The holder made to read the id was granted `read` on the repository only, and has nothing left.
    const lookups = [...github.grants.entries()].filter(([holder]) => holder.startsWith("organization:binding-pin-lookup:"));
    expect(lookups.map(([, grants]) => grants)).toEqual([[]]);
    await bind({ ...manifest, immutableId: FIRST });
    expect(Option.fromUndefinedOr(github.grants.get("workflow:review"))).toEqual(
      Option.some([
        { resourceType: "repository", instance: REPOSITORY, permission: "read" },
        { resourceType: "repository", instance: REPOSITORY, permission: "write-source", immutableId: FIRST },
      ]),
    );
    expect(await call({ function: "get" })).toMatchObject({ status: "found", resource: { immutableId: FIRST } });
    expect(await call(commit(FIRST))).toEqual({ status: "committed", commit: "b".repeat(40) });

    github.repositories.set(REPOSITORY, "999");
    expect(await call({ function: "get" })).toMatchObject({ status: "found", resource: { immutableId: "999" } });
    expect(await call(commit("999"))).toEqual({ status: "refused", reason: "Writing source requires a grant pinned to this GitHub repository" });
    expect(await call(commit(FIRST))).toEqual({ status: "missing" });
  });

  test("is refused by the GitHub connector where the binding was made without the id", async () => {
    const { call, bind } = await start();
    await bind(manifest);
    expect(await call(commit(FIRST))).toEqual({ status: "refused", reason: "Writing source requires a grant pinned to this GitHub repository" });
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
    expect(Option.fromUndefinedOr(github.grants.get("workflow:review"))).toEqual(Option.none());
  });
});
