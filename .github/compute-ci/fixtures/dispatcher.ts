import { expect, test } from "bun:test"
import { Workflow } from "@jive-sh/workflow-platform"
import { computeCheck } from "jive-agentic-workflow-compute-check/workflows"
import { WORKER_ISSUER, workflowHolder } from "jive-abstract-organization/app/index.js"
import { dirname } from "node:path"
import type { OperationDefinition, ProviderDefinition, ResourceTypeDefinition } from "jive-abstract-connector"
import { actionGeneric, defineSchema, makeFunctionReference, mutationGeneric } from "convex/server"
import { v } from "convex/values"
import { bind, grantArgs, installedApp, inventory, organization, register, request, unbind } from "./fixture-app"

// Resolve from the installed organization, even if the consumer has another version hoisted at its root.
const app = dirname(Bun.resolveSync("jive-abstract-organization/app/index.js", import.meta.dir))
const { caller: callerValidator, connection }: typeof import("jive-abstract-connector") =
  await import(Bun.resolveSync("jive-abstract-connector", app))
const { classifier }: typeof import("jive-abstract-resource-provider-classifier") =
  await import(Bun.resolveSync("jive-abstract-resource-provider-classifier", app))
const { objectStore }: typeof import("jive-abstract-resource-provider-object-store") =
  await import(Bun.resolveSync("jive-abstract-resource-provider-object-store", app))
const { skillFiles }: typeof import("jive-abstract-resource-provider-skill-files") =
  await import(Bun.resolveSync("jive-abstract-resource-provider-skill-files", app))

// Only example data lives here. Discover every action, module, validator and permission from the installed providers.
const path = "guide/SKILL.md"
const samples: Record<string, { args: object; answer: object }> = {
  classify: {
    args: { state: { text: "turn" }, questions: { useful: { type: "yesNo", instructions: "Is this useful?" } } },
    answer: { status: "classified", answers: { useful: 1 }, model: "fixture", inputTokens: 0, outputTokens: 0 },
  },
  getObject: { args: { key: "fixture/part-00" }, answer: { status: "unavailable", reason: "offline" } },
  listObjects: { args: { prefix: "fixture/", cursor: "page" }, answer: { status: "listed", objects: [], cursor: null } },
  listSkills: { args: {}, answer: { status: "listed", skills: [] } },
  listFiles: { args: { cursor: "next" }, answer: { status: "listed", files: [], nextCursor: null } },
  readFile: { args: { path }, answer: { status: "missing" } },
  writeFile: { args: { path, text: "fixture", ifHash: null }, answer: { status: "written", hash: "fixture" } },
}

function exercise(definition: ProviderDefinition, instance: string, next: string) {
  const provider = definition.kind
  const types = Object.keys(definition.resourceTypes)
  if (types.length !== 1) throw Error("Choose an explicit resource type for this fixture")
  const type = types[0]!
  const resourceType: ResourceTypeDefinition = definition.resourceTypes[type]!
  const { module, operations, permissions } = resourceType
  if (!Object.keys(operations).length) throw Error("No provider operations to exercise")
  for (const [name, operation] of Object.entries<OperationDefinition>(operations)) {
    test(provider + " dispatch requires " + operation.requires + " for " + name + " on the active binding", async () => {
      const example = samples[name]
      if (!example) throw Error("Missing example for a published operation")
      const { args, answer } = example
      expect(operation.idArguments ?? []).toEqual([])
      expect(Object.keys(args).sort()).toEqual(Object.keys(operation.args).sort())
      expect(permissions).toContain(operation.requires)
      const workflow = "reading"
      const source = { provider, type, permissions: [operation.requires] }
      // Same holder and same physical ID. Only the requested declaration may authorize the operation.
      const restricted = { provider, type, permissions: permissions.filter(p => p !== operation.requires) }
      const reading = Workflow.make({
        name: workflow, task: computeCheck.task, events: { request: { kind: "request" } },
        budgets: { cpu: 1, agents: 0 }, endStates: ["done"], resources: { source, restricted, sibling: source },
        steps: step => ({ read: step.code({
          endStates: ["done"], access: { resources: ["source", "restricted"] },
          run: function* () { throw Error("Dispatcher fixture must not execute the task") },
        }) }),
        lines: [{ from: { event: "request" }, to: { step: "read" } }, { from: { step: "read", endState: "done" }, to: { end: "done" } }],
      })
      const { t } = installedApp(reading, ["services"])
      const calls: object[] = []
      const writes: object[] = []
      t.registerComponent("services", defineSchema({}), {
        "./connector/_generated/api.ts": async () => ({}),
        "./connector/connection.ts": async () => ({
          ...inventory([{ provider, type, permissions: [...permissions] }]),
          allow: mutationGeneric({ args: grantArgs, handler: (_, write) => { writes.push(write); return null } }),
        }),
        ["./connector/" + module + ".ts"]: async () => ({
          [name]: actionGeneric({
            args: { connection, caller: callerValidator, id: v.string(), ...operation.args },
            returns: operation.returns,
            handler: (_, received) => { calls.push(received); return answer },
          }),
        }),
      })
      await t.action(register, {})
      const install = (resource: string, id: string) => t.mutation(bind, {
        workflow, resource, provider, type, connection: "services:fixture", instance: id,
      })
      const caller = { organization, holder: workflowHolder(workflow) }
      await install("source", instance)
      expect(writes).toEqual([{ ...caller, connection: "fixture",
        grants: [{ resourceType: type, instance, permission: operation.requires }] }])
      await install("restricted", instance)
      await install("sibling", next)
      await t.mutation(request, { workflow, event: "request", fields: {} })
      const identity = (device: string) => t.withIdentity({
        issuer: WORKER_ISSUER, subject: device, organization, device, deviceName: device, workflows: [workflow], purpose: "work",
      })
      const signed = identity("reader")
      const taken = await signed.mutation(makeFunctionReference<"mutation">("workers:take"), {
        steps: [{ workflow, step: "read" }], leaseMs: 60_000,
      })
      if (!taken?.run) throw Error("No live dispatcher run")
      const run = taken.run
      const ref = makeFunctionReference<"action">("workers:resourceCall")
      const call = (resource: string, data: object) =>
        signed.action(ref, { run, resource, module, function: name, args: data })
      const accepted = async (id: string, data = args) => {
        const count = writes.length
        expect(await call("source", data)).toEqual(answer)
        expect(calls.splice(0)).toEqual([{ ...data, id, connection: "fixture", caller }])
        expect(writes).toHaveLength(count)
      }
      await accepted(instance)
      const required = Object.fromEntries(Object.entries(args).filter(([key]) => operation.args[key]?.isOptional !== "optional"))
      if (Object.keys(required).length < Object.keys(args).length) await accepted(instance, required)
      for (const resource of ["restricted", "sibling", "undeclared", instance]) {
        expect(await call(resource, args)).toMatchObject({ status: "refused" })
      }
      for (const extra of [{ id: instance }, { id: next }, { caller }, { connection: "fixture" }, { unexpected: true }]) {
        expect(await call("source", { ...args, ...extra })).toMatchObject({ status: "refused" })
      }
      for (const other of [{ module: "other", function: name }, { module, function: "list" }]) {
        expect(await signed.action(ref, { run, resource: "source", ...other, args })).toMatchObject({ status: "refused" })
      }
      await expect(identity("other").action(ref, { run, resource: "source", module, function: name, args }))
        .rejects.toThrow("that run isn't this device's")
      await t.mutation(unbind, { workflow, resource: "source" })
      expect(await call("source", args)).toMatchObject({ status: "refused" })
      expect(calls).toHaveLength(0)
      await install("source", next)
      await accepted(next)
      await signed.mutation(makeFunctionReference<"mutation">("workers:complete"), { workflow, run, endState: "done" })
      expect(await call("source", args)).toMatchObject({ status: "refused" })
      expect(calls).toHaveLength(0)
    })
  }
}

exercise(classifier, "model-a", "model-b")
exercise(objectStore, "account/default/inputs", "account/default/private")
exercise(skillFiles, "shared", "private")
