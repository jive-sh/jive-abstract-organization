import { expect, test } from "bun:test"
import { getFunctionName, type DefaultFunctionArgs, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server"
import { computeLauncherFunctions as platform, computeTakeAllowed, computeLauncherTables } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { api } from "@jive-sh/workflow-platform/component/_generated/api.ts"
import { mutation } from "@jive-sh/workflow-platform/component/_generated/server.ts"
import { machineDemand } from "@jive-sh/workflow-platform/component/worker.ts"
import { computeLauncherFunctions, computeLauncherTables as tables, workerFunctions } from "jive-abstract-organization/app/index.js"
import { compute } from "jive-abstract-resource-provider-compute"
import type { ComponentApi as DigitalOcean } from "jive-connector-digitalocean/_generated/component.js"

// The real consumer audit and the paired smoke typecheck compile these against the installed declarations.
type Workers = DigitalOcean["workers"]
type BoundContract<Op extends "create" | "get" | "remove", Extra extends DefaultFunctionArgs> =
  FunctionReference<"action", "internal", FunctionArgs<Workers[Op]> & Extra, FunctionReturnType<Workers[Op]>>
type BoundOperations = {
  createBound: BoundContract<"create", { id: string }>
  getBound: BoundContract<"get", { worker: string }>
  removeBound: BoundContract<"remove", { worker: string }>
}
type InstalledOperations = Pick<Workers, keyof BoundOperations>
const compatible: [InstalledOperations extends BoundOperations ? true : false, BoundOperations extends InstalledOperations ? true : false] = [true, true]

test("installed runtime, generated references and component use the paired launcher API", () => {
  expect(compatible).toEqual([true, true])
  const args: FunctionArgs<ComponentApi["worker"]["machineDemand"]> = { workflow: "build", live: [], available: [] }
  const result: FunctionReturnType<ComponentApi["worker"]["machineDemand"]> = { start: [], drain: [], more: false }
  expect([args.workflow, result.start.length]).toEqual(["build", 0])
  expect(getFunctionName(api.worker.machineDemand)).toBe("worker:machineDemand")
  expect(machineDemand.isMutation).toBe(true)
  expect(typeof mutation).toBe("function")
  expect(tables).toBe(computeLauncherTables)
  for (const fn of [platform, computeLauncherFunctions, computeTakeAllowed, workerFunctions]) expect(typeof fn).toBe("function")
  expect(compute.resourceTypes.filesystem.module).toBe("filesystems")
})
