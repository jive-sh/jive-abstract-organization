import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { lineIdOf } from "@jive-sh/workflow-platform"
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { componentsGeneric, makeFunctionReference, type FunctionArgs, type FunctionReturnType } from "convex/server"
import { convexTest } from "convex-test"
import { Effect } from "effect"
import { renderTemplate } from "jive-abstract-abstraction"
import { getRefusal } from "jive-abstract-connector"
import { preparationArtifacts } from "jive-abstract-organization/app/dependencies/preparation-artifacts.js"
import { WORKER_ISSUER } from "jive-abstract-organization/app/index.js"
import type { ComponentApi as GitHubApi } from "jive-connector-github/_generated/component.js"

// Copied into the isolated consumer as a test. Never render into a checkout.
const root = process.cwd()
const pair = process.env.PAIR
if (!pair || root !== resolve(pair, "consumer")) throw new Error("Expected the disposable paired consumer")

test("the fixture, GitHub component and rendered app resolve the packed libraries", () => {
  expect(Bun.resolveSync("jive-abstract-connector", resolve(pair, "github/src/component")))
    .toBe(resolve(pair, "github/node_modules/jive-abstract-connector/dist/index.js"))
  const fixture = resolve(pair, "organization/integration-connectors/convex")
  const modules = resolve(pair, "organization/node_modules")
  const github = resolve(modules, "jive-connector-github/dist")
  expect(Bun.resolveSync("jive-connector-github", fixture)).toBe(resolve(github, "client/index.js"))
  expect(Bun.resolveSync("jive-connector-github/convex.config.js", fixture)).toBe(resolve(github, "component/convex.config.js"))
  for (const from of [resolve(fixture, ".."), resolve(github, "component"), resolve(pair, "organization/app/connectors")]) {
    expect(Bun.resolveSync("jive-abstract-connector", from)).toBe(resolve(modules, "jive-abstract-connector/dist/index.js"))
  }
  const platform = "@jive-sh/workflow-platform"
  const views = resolve(root, "node_modules/jive-abstract-organization/app/workflows")
  expect(Bun.resolveSync(platform, resolve(pair, "organization/app/workflows"))).toBe(resolve(modules, platform, "dist/index.js"))
  expect(Bun.resolveSync(platform, views)).toBe(resolve(root, "node_modules", platform, "dist/index.js"))
  // Compile against the generated GitHub declaration, then check the installed abstract's runtime validator.
  const refusal: Extract<FunctionReturnType<GitHubApi["repositories"]["get"]>, { status: "refused" }> = {
    status: "refused", reason: "fixture", code: "accessDenied",
  }
  expect(getRefusal.fields.code.value).toBe(refusal.code)
})

test("the rendered member queries read a registered workflow and authorize each retained-task page", async () => {
  const organization = "rendered-studio"
  const workflow = "answerQuestion"
  const template = resolve(root, "node_modules/jive-abstract-organization/template")
  const paths = new Bun.Glob("**/*.ejs").scanSync({ cwd: template, dot: true, onlyFiles: true })
  const files = await Promise.all([...paths].map(async (path) => ({
    path, contents: await Bun.file(resolve(template, path)).text(),
  })))
  const rendered = await Effect.runPromise(renderTemplate({ files, inputs: { name: "studio-infrastructure", organization } }))
  const source: Record<string, string> = {}
  for (const file of rendered) source[file.path] = file.contents

  // Use the organization's own package preparation to wire its real sub-workflow fixture into both lists.
  const fixture = {
    name: "jive-agentic-workflow-questions", version: "1.0.0", type: "module", dependencies: {}, jive: {},
    exports: { "./workflow-names": "./workflow-names.ts", "./workflows": "./workflows.ts" },
  }
  const installed = resolve(root, "node_modules", fixture.name)
  await Bun.write(resolve(installed, "package.json"), JSON.stringify(fixture))
  await Bun.write(resolve(installed, "workflow-names.ts"), "export const workflowNames = [\"answerQuestion\"]\n")
  await Bun.write(resolve(installed, "workflows.ts"), 'import { answerQuestion } from "./definitions"\nexport const workflows = [answerQuestion]\n')
  await Bun.write(resolve(installed, "definitions.ts"), Bun.file(resolve(root, "definitions.ts")))
  const { manifest, config } = preparationArtifacts(source, fixture)
  Object.assign(source, config, { "package.json": manifest })
  for (const [path, contents] of Object.entries(source)) await Bun.write(resolve(root, path), contents)

  const appDir = resolve(root, "src/convex")
  const operations = await import(resolve(appDir, "workflows.ts"))
  expect(operations.writeTask.isPublic).toBe(true)
  expect(operations.writeTask.isAction).toBe(true)
  for (const name of ["recordTaskCheck", "applyTaskWrite", "createTask", "requeueTask", "moveToFront"]) {
    expect(operations[name].isInternal).toBe(true)
    expect(operations[name].isMutation).toBe(true)
  }
  const views = await import(resolve(appDir, "workflowView.ts"))
  expect(Object.keys(views).sort()).toEqual(["counts", "task", "taskIds", "workflow"])
  for (const name of Object.keys(views)) {
    expect(views[name].isPublic).toBe(true)
    expect(views[name].isQuery).toBe(true)
  }
  const ssh = await import(resolve(appDir, "ssh.ts"))
  expect(Object.keys(ssh).sort()).toEqual(["ensure", "lookup", "publicKey", "sealedKey", "sign", "store"])
  for (const name of ["ensure", "lookup", "sealedKey", "store"]) expect(ssh[name].isInternal).toBe(true)
  for (const name of ["publicKey", "sign"]) {
    expect(ssh[name].isPublic).toBe(true)
    expect(ssh[name].isAction).toBe(true)
  }
  const gitSetup = await import(resolve(appDir, "gitSetup.ts"))
  expect(Object.keys(gitSetup).sort()).toEqual(["access", "identity", "repositories", "tree"])
  for (const name of Object.keys(gitSetup)) {
    expect(gitSetup[name].isPublic).toBe(true)
    expect(gitSetup[name].isAction).toBe(true)
  }
  const schema = await import(resolve(appDir, "schema.ts"))
  expect(schema.default.tables.organizationSshKeys).toBeDefined()
  const app = convexTest(schema.default, {
    "./convex/_generated/api.ts": async () => ({}),
    "./convex/schema.ts": async () => schema,
    "./convex/ssh.ts": async () => ssh,
    "./convex/gitSetup.ts": async () => gitSetup,
    "./convex/workflows.ts": async () => operations,
    "./convex/workflowView.ts": async () => views,
  })
  await expect(app.action(makeFunctionReference<"action">("ssh:publicKey"), {})).rejects.toThrow("Organization SSH access is unavailable.")
  const repository = { host: "github.com", id: "team/site", immutableId: "42", ownerImmutableId: "9" }
  for (const name of Object.keys(gitSetup)) {
    const args = name === "repositories" ? {} : { repository, connectionId: "github:first" }
    await expect(app.action(makeFunctionReference<"action">("gitSetup:" + name), args)).rejects.toThrow("GitSetupUnavailable")
  }
  const component = resolve(root, "node_modules/@jive-sh/workflow-platform/component")
  const modules = Object.fromEntries([...new Bun.Glob("**/*.ts").scanSync(component)]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => ["./component/" + path, () => import(resolve(component, path))]))
  const { workflowNames } = await import(resolve(appDir, "installed.ts"))
  expect(workflowNames).toEqual([workflow])
  for (const name of workflowNames) app.registerComponent(name, (await import(resolve(component, "schema.ts"))).default, modules)
  await app.action(makeFunctionReference<"action">("workflows:register"), {})
  await app.finishAllScheduledFunctions(() => {})

  const create = makeFunctionReference<"mutation", { workflow: string; fields: { name: string } }, string>("workflows:createTask")
  expect(schema.default.tables.workflowTaskChecks).toBeDefined()
  const writeTask = makeFunctionReference<"action">("workflows:writeTask")
  const operator = app.withIdentity({ issuer: WORKER_ISSUER, subject: "account", organization, role: "owner" })
  for (const request of [
    { _tag: "Support", operation: "Create" }, { _tag: "Support", operation: "MoveTo" },
    { _tag: "Create", workflow, fields: { name: "disabled" } },
    { _tag: "MoveTo", workflow, task: "missing", step: "work" },
  ]) expect(await operator.action(writeTask, { request })).toEqual({ status: "unsupported" })
  expect(await app.run((ctx) => ctx.db.query("workflowTaskChecks").collect())).toEqual([])
  const first = await app.mutation(create, { workflow, fields: { name: "one" } })
  // Replace the entry line while the first task is still on it, as in the platform's retention test.
  const components: Record<string, object> = componentsGeneric()
  const api = components[workflow] as ComponentApi
  const previous = await app.query(api.workflows.get, { workflow })
  if (!previous) throw new Error("The installed workflow did not register")
  const entry = { from: { event: "submitted" }, to: { step: "work" } }
  const id = lineIdOf(entry)
  await app.mutation(api.workflows.register, { graph: {
    ...previous.graph,
    events: previous.graph.events.map((event) => event.id === "arrive" ? { ...event, id: "submitted" } : event),
    lines: previous.graph.lines.map((line) => "event" in line.from && line.from.event === "arrive" ? { ...entry, id } : line),
  } })
  const second = await app.mutation(create, { workflow, fields: { name: "two" } })
  const third = await app.mutation(create, { workflow, fields: { name: "three" } })
  await app.finishAllScheduledFunctions(() => {})

  const identity = { issuer: WORKER_ISSUER, subject: "account", organization, role: "member" }
  const member = app.withIdentity(identity)
  const view = (name: string) => makeFunctionReference<"query">("workflowView:" + name)
  expect(await member.query(view("workflow"), { workflow })).toMatchObject({ graph: { name: workflow }, version: expect.any(String) })
  const counts = await member.query(view("counts"), { workflow })
  expect(counts.lines).toContainEqual({ line: id, tasks: 2 })
  expect(counts.steps).toMatchObject([{ step: "work" }])
  expect(await member.query(view("task"), { workflow, task: first })).toMatchObject({ id: first, workflow, fields: { name: "one" } })

  type Ids = ComponentApi["tasks"]["ids"]
  const ids = makeFunctionReference<"query", FunctionArgs<Ids>, FunctionReturnType<Ids>>("workflowView:taskIds")
  const page = await member.query(ids, { workflow, paginationOpts: { numItems: 2, cursor: null } })
  expect(page).toMatchObject({ page: [first, second], isDone: false })
  const next = { workflow, paginationOpts: { numItems: 2, cursor: page.continueCursor } }
  await expect(app.query(ids, next)).rejects.toThrow("WorkflowAccessRefused")
  for (const caller of [
    { ...identity, organization: "other" },
    { ...identity, role: "removed" },
    { ...identity, device: "worker", purpose: "steps" },
    { ...identity, issuer: "https://token.actions.githubusercontent.com" },
  ]) {
    await expect(app.withIdentity(caller).query(ids, next)).rejects.toThrow("WorkflowAccessRefused")
  }
  expect(await member.query(ids, next)).toMatchObject({ page: [third], isDone: true })
})
