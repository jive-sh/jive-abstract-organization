import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { resolve } from "node:path"
import { convexTest } from "convex-test"
import { defineSchema, makeFunctionReference } from "convex/server"
import { Effect } from "effect"
import { encodeTemplate, renderTemplate } from "jive-abstract-abstraction"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import manifest from "../package.json"

// CI builds the published template before running the abstract's audit. A source checkout can also run this
// test before its first build. Neither path invokes the generated package's deployment or its post-template hook.
test("the rendered organization exports only member workflow reads and checks the rendered organization", async () => {
  const root = resolve(import.meta.dir, "..")
  const built = resolve(root, "dist/base")
  const useBuild = existsSync(resolve(built, "package.json"))
  const paths = [
    "package.json", "tsconfig.json", "src/convex/tsconfig.json", "src/convex/organization.ts",
    "src/convex/installedWorkflows.ts", "src/convex/workflowView.ts",
  ]
  const files = await Promise.all(paths.map(async (path) => {
    if (useBuild) return { path: path + ".ejs", contents: await Bun.file(resolve(built, "template", path + ".ejs")).text() }
    return { path, contents: await Bun.file(resolve(root, "src/template", path)).text() }
  }))
  const organization = "rendered-studio"
  const rendered = await Effect.runPromise(renderTemplate({
    files: useBuild ? files : encodeTemplate({ files, replacements: manifest.jive.abstract.replacements }).files,
    inputs: { name: "studio-infrastructure", organization },
  }))
  const home = resolve(root, ".home")
  mkdirSync(home, { recursive: true })
  const directory = mkdtempSync(resolve(home, "workflow-template-"))
  try {
    mkdirSync(resolve(directory, "node_modules"))
    symlinkSync(useBuild ? built : root, resolve(directory, "node_modules", manifest.name), "dir")
    for (const file of rendered) await Bun.write(resolve(directory, file.path), file.contents)
    const views = await import(resolve(directory, "src/convex/workflowView.ts"))
    const workflow = "missing"
    const paginationOpts = { numItems: 1, cursor: null }
    const queries = [
      { name: "workflow", args: { workflow } },
      { name: "counts", args: { workflow } },
      { name: "taskIds", args: { workflow, paginationOpts } },
      { name: "task", args: { workflow, task: "t1" } },
    ]
    expect(Object.keys(views).sort()).toEqual(queries.map(({ name }) => name).sort())
    const app = convexTest(defineSchema({}), {
      "./convex/_generated/api.ts": async () => ({}),
      "./convex/workflowView.ts": async () => views,
    })
    const member = { issuer: WORKER_ISSUER, subject: "account", organization, role: "member" }
    for (const { name, args } of queries) {
      expect(views[name].isQuery).toBe(true)
      expect(views[name].isPublic).toBe(true)
      const query = makeFunctionReference<"query">(`workflowView:${name}`)
      await expect(app.query(query, args)).rejects.toThrow("WorkflowAccessRefused")
      await expect(app.withIdentity({ ...member, organization: "other" }).query(query, args)).rejects.toThrow("WorkflowAccessRefused")
      await expect(app.withIdentity(member).query(query, args)).rejects.toThrow("WorkflowNotRegistered")
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
