import { expect, test } from "bun:test";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { Option, Schema } from "effect";
import { localBackend } from "./local-backend";

/**
 * An organization's workflows on a real Convex backend: `installWorkflows` installs each listed workflow's component in
 * `convex.config.ts`, and `workflowFunctions` makes the internal functions over them. The pipeline's audit runs it, with
 * `bun run test:integration`.
 */
const NULL = Option.getOrNull(Option.none());
const { url, asAdmin } = localBackend({ name: "workflows", directory: import.meta.dir, port: 3260, prepare: () => Promise.resolve() });
const Taken = Schema.Struct({ workflow: Schema.String, run: Schema.String, task: Schema.Struct({ id: Schema.String }) });

test("nobody without the deployment's key calls any function over the organization's workflows", async () => {
  for (const name of ["register", "createTask", "take", "complete", "installedWorkflows", "budgets", "task", "spendingLimit", "recordSpendingReading"]) {
    for (const call of [
      () => new ConvexHttpClient(url).query(makeFunctionReference<"query">(`workflows:${name}`), {}),
      () => new ConvexHttpClient(url).mutation(makeFunctionReference<"mutation">(`workflows:${name}`), {}),
      () => new ConvexHttpClient(url).action(makeFunctionReference<"action">(`workflows:${name}`), {}),
    ])
      await expect(call()).rejects.toThrow("Could not find public function");
  }
});

test("each listed workflow is installed once, registered, and given out oldest first across them", async () => {
  await asAdmin("workflows:register");
  const registered = expect.objectContaining({ queued: 0 });
  expect(await asAdmin("workflows:installedWorkflows")).toEqual([
    expect.objectContaining({ name: "first", registered }),
    expect.objectContaining({ name: "second", registered }),
  ]);
  const older = Schema.decodeUnknownSync(Schema.String)(await asAdmin("workflows:createTask", { workflow: "second", fields: { name: "older" } }));
  await asAdmin("workflows:createTask", { workflow: "first", fields: { name: "newer" } });
  const take = async () =>
    Schema.decodeUnknownSync(Taken)(
      await asAdmin("workflows:take", {
        worker: "w",
        steps: [
          { workflow: "first", step: "work" },
          { workflow: "second", step: "work" },
        ],
        leaseMs: 60_000,
      }),
    );
  const { workflow, run, task } = await take();
  expect({ workflow, task: task.id }).toEqual({ workflow: "second", task: older });
  await asAdmin("workflows:complete", { workflow, run, endState: "done" });
  expect((await take()).workflow).toBe("first");
});

test("a task's fields are checked against its workflow's task schema", async () => {
  await expect(asAdmin("workflows:createTask", { workflow: "first", fields: { name: 7 } })).rejects.toThrow("fields of a first task are invalid");
});

test("the spending limit's readings are kept on the backend, a failed read beside the last good one", async () => {
  expect(await asAdmin("workflows:spendingLimit")).toEqual({ limit: NULL, reading: NULL, failedSince: NULL, holds: false });
  const reading = { used: 42, readAt: 10, resetsAt: 99 };
  const failure = { error: "the usage endpoint answered 500", at: 20 };
  await asAdmin("workflows:recordSpendingReading", { read: { kind: "read", reading } });
  await asAdmin("workflows:recordSpendingReading", { read: { kind: "failed", failure } });
  expect(await asAdmin("workflows:spendingLimit")).toEqual({ limit: NULL, reading, failedSince: failure, holds: false });
});
