import { afterEach } from "bun:test"
import { WORKER_SIGNING_KEY_VARIABLE, newWorkerSigningKey } from "jive-abstract-organization/app/index.js"
import { resolve } from "node:path"
import { componentsGeneric, defineSchema, makeFunctionReference, mutationGeneric, queryGeneric } from "convex/server"
import { v } from "convex/values"
import { convexTest } from "convex-test"
import schema from "@jive-sh/workflow-platform/component/schema.ts"
import {
  computeLauncherFunctions, computeLauncherTables, resourceTables, spendingLimitTables,
  workflowAdmissionTables, workflowFunctions, workerFunctions, workerTables, type WorkflowReferences,
} from "jive-abstract-organization/app/index.js"

const directory = resolve("node_modules/@jive-sh/workflow-platform/component")
const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(directory)]
  .filter(file => !file.endsWith(".test.ts"))
  .map(file => ["./component/" + file, () => import(resolve(directory, file))]))

export const organization = "fixture"
export const computeMount = "computeDigitalOcean"
export const bind = makeFunctionReference<"mutation">("workflows:bindResource")
export const request = makeFunctionReference<"mutation">("workflows:createTask")
export const unbind = makeFunctionReference<"mutation">("workflows:unbindResource")
export const register = makeFunctionReference<"action">("workflows:register")
export const dispatch = makeFunctionReference<"action">("launcher:launch")

type Definition = Parameters<typeof workflowFunctions>[0]["workflows"][number]

export function installedApp(definition: Definition, mounts: string[]) {
  const components: Record<string, object> = componentsGeneric()
  const installation = {
    organization, components, workflows: [definition], workflowNames: [definition.name],
    connectors: { organization, installed: mounts.map(mount => ({
      mount, identity: { system: mount, name: mount, connect: null },
    })) },
  }
  const launcher = mounts.includes(computeMount)
    ? computeLauncherFunctions({ ...installation, module: "launcher", mount: computeMount, workerModule: "workers" })
    : {}
  const workers = workerFunctions({ organization, module: "workers", workflows: new Proxy({} as WorkflowReferences, {
    get: (_, name) => makeFunctionReference("workflows:" + String(name)),
  }) })
  const t = convexTest(defineSchema({
    ...computeLauncherTables, ...resourceTables, ...spendingLimitTables, ...workflowAdmissionTables, ...workerTables,
  }), {
    "./app/_generated/api.ts": async () => ({}), "./app/launcher.ts": async () => launcher,
    "./app/workflows.ts": async () => workflowFunctions(installation), "./app/workers.ts": async () => workers,
  })
  t.registerComponent(definition.name, schema, modules)
  return { t, components, launcher }
}

export const grantArgs = {
  connection: v.string(), organization: v.string(), holder: v.string(),
  grants: v.array(v.object({ resourceType: v.string(), instance: v.string(), permission: v.string() })),
}

export function inventory(types: { provider: string; type: string; permissions: string[] }[],
  attachments = new Map([["fixture", "fixture"]])) {
  return {
    types: queryGeneric({ args: {}, handler: () => types }),
    forOrganization: queryGeneric({ args: { organization: v.string() }, handler: (_, args) =>
      args.organization !== organization ? [] : Array.from(attachments, ([connection, id]) => ({
        connection, account: { id, name: "Fixture" }, expiresAt: null,
        resources: types.map(({ provider, type }) => ({ provider, resourceType: type })),
      })) }),
    allow: mutationGeneric({ args: grantArgs, handler: () => null }),
  }
}

let generatedSigner = false
export async function useFixtureSigner() {
  if (process.env[WORKER_SIGNING_KEY_VARIABLE] || process.env.CONVEX_DEPLOY_KEY ||
      process.env.CONVEX_DEPLOYMENT || process.env.CONVEX_SELF_HOSTED_ADMIN_KEY ||
      process.env.CONVEX_CLOUD_URL || process.env.CONVEX_SITE_URL) throw Error("Expected isolated fixture environment")
  generatedSigner = true
  process.env.CONVEX_CLOUD_URL = "http://127.0.0.1:3210"
  process.env.CONVEX_SITE_URL = "http://127.0.0.1:3211"
  process.env[WORKER_SIGNING_KEY_VARIABLE] = await newWorkerSigningKey()
}

afterEach(() => {
  if (!generatedSigner) return
  generatedSigner = false
  delete process.env[WORKER_SIGNING_KEY_VARIABLE]
  delete process.env.CONVEX_CLOUD_URL
  delete process.env.CONVEX_SITE_URL
})
