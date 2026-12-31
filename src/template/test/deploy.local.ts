import { BunServices } from "@effect/platform-bun";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { makeFunctionReference } from "convex/server";
import { Effect, Option, pipe, Redacted, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { ConvexCliDeployer, DEPLOY_SETUP_DEFAULTS } from "jive-abstract-organization";
import { fileURLToPath } from "node:url";
import { newClient, url } from "./harness";

// A real deploy runs the Convex CLI twice on a machine that queues commands behind a CPU limit.
setDefaultTimeout(180_000);

const readConfig = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ adminKey: Schema.String })));
const variable = (name: string): string => Option.getOrElse(Option.fromUndefinedOr(process.env[name]), () => "");

describe("organization deploy to a self-hosted server (the local backend)", () => {
  /**
   * The push `jive-organization cicd deploy` makes once Jive has handed over a self-hosted server's address and admin
   * key, with only the variables a deploy job has: no stray `CONVEX_*` one, and `.env.local` left as it was.
   */
  test("the deploy pushes the app and registers its workflows, and no one without the deployment's key or a token the server trusts can call any of it", async () => {
    const { adminKey } = readConfig(await Bun.file(new URL("../dist/.convex/local/default/config.json", import.meta.url)).text());
    const envBefore = await Bun.file(new URL("../dist/.env.local", import.meta.url)).text();
    await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const deployer = new ConvexCliDeployer({
            spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            convex: fileURLToPath(new URL("../node_modules/.bin/convex", import.meta.url)),
            cwd: fileURLToPath(new URL("..", import.meta.url)),
            base: { PATH: variable("PATH"), HOME: variable("HOME") },
          });
          yield* Effect.gen(() =>
            deployer.deploy(
              { hosting: "selfHosted", url, adminKey: Redacted.make(adminKey) },
              { ...DEPLOY_SETUP_DEFAULTS, organization: "example-jive-organization", githubOwner: { id: "1", login: "example-gh" } },
            ),
          );
        }),
        Effect.provide(BunServices.layer),
      ),
    );
    // Every function over the organization's workflows: nobody without the deployment's key reaches any.
    const names = [
      ...["register", "registerOne", "remove", "setBudgets", "bindResources", "unbindResource", "unboundResources", "resourceRequirements"],
      ...["createTask", "timerTurnDue", "moveToFront", "requeueTask", "setTaskFields", "task", "counts", "modelGroups", "installedWorkflows"],
      ...["tasksAt", "stepStats", "workflow", "budgets", "spendingLimit", "recordSpendingReading", "take", "complete", "findTasks", "prune"],
      ...["stepRuns", "fail", "heartbeat", "startSubWorkflowTasks", "subWorkflowTaskEnded", "sweepSubWorkflowTasks", "bindingImmutableIds"],
    ];
    for (const name of names) {
      const path = `workflows:${name}`;
      for (const call of [
        () => newClient().query(makeFunctionReference<"query">(path), {}),
        () => newClient().mutation(makeFunctionReference<"mutation">(path), {}),
        () => newClient().action(makeFunctionReference<"action">(path), {}),
      ])
        await expect(call()).rejects.toThrow("Could not find public function");
    }
    for (const name of [
      "connections",
      "serverEnvironment",
      "readback",
      "configurePasskeySigners",
      "signPasskey",
      "runDeploySetup",
      "reconcileDeclaredResources",
    ]) {
      await expect(newClient().query(makeFunctionReference<"query">(`connectors:${name}`), {})).rejects.toThrow("Could not find public function");
      await expect(newClient().action(makeFunctionReference<"action">(`connectors:${name}`), {})).rejects.toThrow("Could not find public function");
    }
    // The CI gate's functions are public, and answer a caller with an unknown session only that it may not.
    const sessionToken = "jive_org_unrecognized";
    const refused = { status: "refused" };
    expect(await newClient().query(makeFunctionReference<"query">("connectors:caller"), { sessionToken })).toMatchObject(refused);
    const call = { sessionToken, connection: "x:1", module: "repositories", function: "get" };
    expect(await newClient().action(makeFunctionReference<"action">("connectors:call"), call)).toMatchObject(refused);
    expect(await Bun.file(new URL("../dist/.env.local", import.meta.url)).text()).toBe(envBefore);
  });
});
