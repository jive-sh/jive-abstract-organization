import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getFunctionName } from "convex/server"
import { Result } from "effect"
import { sha256, type LockDispatch } from "../app/dependencies/lock-preparation"
import { preparationArtifacts } from "../app/dependencies/preparation-artifacts"
import { DEPENDENCIES_HOLDER, dependencyFunctions } from "../app/dependencies/functions"
import { connectorKind, connectorSystemOf, CONVEX_CONFIG_FILE, INSTALLED_FILE, workflowKind, type PublishedPackage } from "../app/dependencies/kinds"
import type { PackageCatalog } from "../app/dependencies/package-catalog"
import { readSourceArchive } from "../app/dependencies/source-archive"
import { appendToArray, identifierOf, withDependency, withImport } from "../app/dependencies/source-edits"
import { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, sourceRepositoryOf } from "../app/dependencies/source-repository"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { withoutReplacedWriters } from "../app/dependencies/writers"

/**
 * Adding a dependency as the organization's server runs it, against a fake git host: a real git repository in a scratch
 * folder, whose archives `git archive` makes (so they carry git's own commit id) and whose commits are real commits.
 * The fake keeps the git host contract's checks: a call needs its holder's grant, pinned to the repository's id, and a
 * commit is made only on the head it expects. The token it holds is never in what it answers.
 */

const scratch = join(process.cwd(), ".scratch")
mkdirSync(scratch, { recursive: true })
const work = mkdtempSync(join(scratch, "dependencies-test-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))

const git = (cwd: string, ...args: ReadonlyArray<string>): string => {
  const done = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, env: { PATH: process.env["PATH"] ?? "", HOME: work, GIT_CONFIG_NOSYSTEM: "1" } })
  if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`)
  return done.stdout.toString().trim()
}

const MANIFEST = JSON.stringify({
  name: "example-organization",
  private: true,
  type: "module",
  dependencies: { "@jive-sh/workflow-platform": "1.5.0", convex: "1.51.0", effect: "4.1.7", "jive-abstract-organization": "0.6.0", "jive-connector-github": "0.2.0" },
  jive: { organization: { name: "acme" } },
}, null, 2) + "\n"

const INSTALLED = `import type { Workflow } from "@jive-sh/workflow-platform"
import { githubIdentity } from "jive-connector-github"
import type { InstalledConnector } from "jive-abstract-organization/app/index.js"

/** The connectors the organization installs. */
export const connectors: ReadonlyArray<InstalledConnector> = [
  { mount: "github", identity: githubIdentity, requestedResources: true },
]

/** The workflows the organization runs. None yet. */
export const workflows: ReadonlyArray<Workflow.WorkflowDefinition<any, any>> = []
`

const CONFIG = `import { defineApp } from "convex/server"
import workflowPlatform from "@jive-sh/workflow-platform/component/convex.config.js"
import github from "jive-connector-github/convex.config.js"
import { connectorAppEnv, installConnectors, installWorkflows } from "jive-abstract-organization/app/index.js"
import { connectors, workflows } from "./installed"

const app = defineApp({ env: connectorAppEnv })
installConnectors({ app, installed: connectors, components: {
  github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },
} })
installWorkflows({ app, component: workflowPlatform, workflows })

export default app
`

const ORGANIZATION = "acme"
const REPOSITORY = { id: "acme/acme-organization", immutableId: "1000", ownerImmutableId: "84" }
const TOKEN = "gho_the-connections-own-token"

/** The fake git host: one repository, its grants by holder, and every call it was asked. */
class FakeGitHost {
  readonly folder = mkdtempSync(join(work, "repository-"))
  grants: Array<{ readonly holder: string; readonly resourceType: string; readonly instance: string; readonly permission: string; readonly immutableId?: string }> = []
  calls: Array<{ readonly function: string; readonly args: any }> = []
  answers: Array<unknown> = []
  connections = [{ connection: "connection-1" }]
  /** Set to move the branch once, after the archive is read and before the commit, as a person's push would. */
  moveBeforeCommit = 0
  filesMovedBeforeCommit: Readonly<Record<string, string>> = {}

  constructor(files: Readonly<Record<string, string>>) {
    git(this.folder, "init", "-q", "-b", "main")
    this.write(files)
    git(this.folder, "add", "-A")
    git(this.folder, "commit", "-q", "-m", "Initial commit")
  }

  write(files: Readonly<Record<string, string>>) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(this.folder, path, ".."), { recursive: true })
      writeFileSync(join(this.folder, path), text)
    }
  }

  head(): string {
    return git(this.folder, "rev-parse", "HEAD")
  }

  file(path: string): string {
    return git(this.folder, "show", `HEAD:${path}`)
  }

  changedInHead(): ReadonlyArray<string> {
    return git(this.folder, "diff", "--name-only", "HEAD~1", "HEAD").split("\n").filter((line) => line !== "")
  }

  archive(commit: string): Uint8Array {
    const done = Bun.spawnSync(["git", "archive", "--format=tar.gz", `--prefix=acme-acme-organization-${commit.slice(0, 7)}/`, commit], { cwd: this.folder })
    if (done.exitCode !== 0) throw new Error("git archive failed")
    return new Uint8Array(done.stdout)
  }

  private held(holder: string, permission: string): boolean {
    return this.grants.some((grant) => grant.holder === holder && grant.permission === permission && grant.instance === REPOSITORY.id && grant.immutableId === REPOSITORY.immutableId)
  }

  run = async (reference: string, args: any): Promise<unknown> => {
    this.calls.push({ function: reference, args })
    const answer = this.answer(reference, args)
    this.answers.push(answer)
    return answer
  }

  private answer(reference: string, args: any): unknown {
    const [mount, module, name] = reference.split(".")
    if (mount !== "github") return null
    if (module === "connection" && name === "types") return [{ provider: "git-host", type: "organization" }, { provider: "git-host", type: "repository" }, { provider: "static-site-host", type: "site" }]
    if (module === "connection" && name === "forOrganization") return args.organization === ORGANIZATION ? this.connections : []
    if (module === "connection" && name === "allow") {
      this.grants = [...this.grants.filter((grant) => grant.holder !== args.holder), ...args.grants.map((grant: any) => ({ ...grant, holder: args.holder }))]
      return null
    }
    if (args.connection !== "connection-1" || args.caller?.organization !== ORGANIZATION) return { status: "refused", reason: "not this organization's connection" }
    if (module === "repositories" && name === "archiveLink") {
      if (!this.held(args.caller.holder, "read") || args.id !== REPOSITORY.id) return { status: "refused", reason: "no read grant" }
      return { status: "issued", url: `https://codeload.example/${REPOSITORY.id}/legacy.tar.gz/${this.head()}?token=${TOKEN}`, expiresAt: null }
    }
    if (module === "repositories" && name === "commitSource") {
      if (!this.held(args.caller.holder, "write-source") || args.id !== REPOSITORY.id) return { status: "refused", reason: "no write-source grant" }
      if (args.repositoryImmutableId !== REPOSITORY.immutableId || args.ownerImmutableId !== REPOSITORY.ownerImmutableId) return { status: "missing" }
      if (this.moveBeforeCommit > 0) {
        this.moveBeforeCommit -= 1
        this.write({ "README.md": `moved ${Math.random()}\n`, ...this.filesMovedBeforeCommit })
        git(this.folder, "add", "-A")
        git(this.folder, "commit", "-q", "-m", "A person's push")
      }
      if (args.branch !== "main" || args.expectedHead !== this.head()) return { status: "conflict" }
      this.write(Object.fromEntries(args.files.map(({ path, contents }: { path: string; contents: string }) => [path, Buffer.from(contents, "base64").toString("utf8")])))
      git(this.folder, "add", "-A")
      git(this.folder, "commit", "-q", "-m", args.title)
      return { status: "committed", commit: this.head() }
    }
    return { status: "refused", reason: `no ${reference}` }
  }
}

/** Jive's public index and npm, as fixed answers. */
class FakeCatalog implements PackageCatalog {
  index: Array<{ readonly name: string; readonly kind: string }> = [
    { name: "jive-connector-task-board-jira", kind: "connector" },
    { name: "jive-connector-github", kind: "connector" },
    { name: "jive-agentic-workflow-skill-refinement", kind: "workflow" },
  ]
  registry: Record<string, PublishedPackage> = {
    "jive-connector-task-board-jira": { name: "jive-connector-task-board-jira", version: "0.2.1", dependencies: { "jive-abstract-connector": "0.8.1", "jive-abstract-connector-task-board": "0.1.3" } },
    "jive-connector-unindexed-thing": { name: "jive-connector-unindexed-thing", version: "1.0.0", dependencies: { "jive-abstract-connector-unindexed": "0.1.0" } },
    "jive-agentic-workflow-skill-refinement": { name: "jive-agentic-workflow-skill-refinement", version: "0.1.2", dependencies: {} },
  }
  async listed({ name, kind }: Parameters<PackageCatalog["listed"]>[0]) {
    return Result.succeed(this.index.some((entry) => entry.name === name && entry.kind === kind.indexKind))
  }
  async latest(name: string) {
    const found = this.registry[name]
    return found === undefined ? Result.fail(`npm has no package ${name}`) : Result.succeed(found)
  }
}

/** A database in memory with what the additions table needs. */
class Database {
  rows: Array<Record<string, unknown>> = []
  async insert(_table: string, value: Record<string, unknown>) {
    this.rows.push({ ...value, _id: `row-${this.rows.length}`, _creationTime: this.rows.length })
  }
  query(_table: string) {
    return { order: (_direction: string) => ({ take: async (count: number) => [...this.rows].reverse().slice(0, count) }) }
  }
}

const person = (role: string, organization = ORGANIZATION) => ({ issuer: WORKER_ISSUER, subject: "account-alex", organization, role })
const worker = { issuer: WORKER_ISSUER, subject: "device-1", organization: ORGANIZATION, purpose: "work", device: "device-1", deviceName: "mac", workflows: ["review"] }

let host: FakeGitHost
let catalog: FakeCatalog
let db: Database
let fetched: Array<string>

const components = new Proxy({}, { get: (_target, mount) => new Proxy({}, { get: (_inner, module) => new Proxy({}, { get: (_last, name) => `${String(mount)}.${String(module)}.${String(name)}` }) }) }) as Record<string, object>

const functionsFor = (dependencies: Record<string, string> = {}, resolveBunLock?: Parameters<typeof dependencyFunctions>[0]["resolveBunLock"]) =>
  dependencyFunctions({ organization: ORGANIZATION, connectors: [{ mount: "github" }], components, dependencies, module: "dependencies", catalog, resolveBunLock })

const env = { [SOURCE_REPOSITORY_VARIABLE]: "Acme/acme-organization", [SOURCE_REPOSITORY_ID_VARIABLE]: REPOSITORY.immutableId, [SOURCE_OWNER_ID_VARIABLE]: REPOSITORY.ownerImmutableId }

const ctxFor = (identity: Record<string, unknown> | null) => ({
  auth: { getUserIdentity: async () => identity },
  db,
  runQuery: host.run,
  runAction: host.run,
  runMutation: async (reference: any, args: any) => {
    if (typeof reference !== "string" && getFunctionName(reference) === "dependencies:recordAddition") {
      await db.insert("dependencyAdditions", args)
      return null
    }
    return host.run(reference, args)
  },
})

const add = (name: string, identity: Record<string, unknown> | null = person("owner")) =>
  (functionsFor().add as any)._handler(ctxFor(identity), { package: name })

const originalFetch = globalThis.fetch
beforeEach(() => {
  host = new FakeGitHost({ "package.json": MANIFEST, [INSTALLED_FILE]: INSTALLED, [CONVEX_CONFIG_FILE]: CONFIG, "README.md": "acme\n" })
  catalog = new FakeCatalog()
  db = new Database()
  fetched = []
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  globalThis.fetch = (async (url: string | URL) => {
    fetched.push(String(url))
    const commit = /legacy\.tar\.gz\/([0-9a-f]{40})/.exec(String(url))?.[1]
    if (commit === undefined) return new Response("no", { status: 404 })
    return new Response(Uint8Array.from(host.archive(commit)))
  }) as typeof fetch
})
afterAll(() => {
  globalThis.fetch = originalFetch
})

describe("an owner adds a connector", () => {
  test("one commit to the organization's main pins the latest version and lists it where the template installs it", async () => {
    const before = host.head()
    const answer = await add("jive-connector-task-board-jira")
    expect(answer).toEqual({ status: "committed", package: "jive-connector-task-board-jira", version: "0.2.1", commit: host.head(), repository: REPOSITORY.id })
    expect(git(host.folder, "rev-parse", "HEAD~1")).toBe(before)
    expect(git(host.folder, "log", "-1", "--format=%s")).toBe("Add jive-connector-task-board-jira 0.2.1")
    expect(JSON.parse(host.file("package.json")).dependencies["jive-connector-task-board-jira"]).toBe("0.2.1")
    expect(Object.keys(JSON.parse(host.file("package.json")).dependencies)).toEqual([...Object.keys(JSON.parse(MANIFEST).dependencies), "jive-connector-task-board-jira"].sort())
    expect(host.file(INSTALLED_FILE)).toContain(`import { jiraIdentity as taskBoardJiraIdentity } from "jive-connector-task-board-jira"`)
    expect(host.file(INSTALLED_FILE)).toContain(`  { mount: "github", identity: githubIdentity, requestedResources: true },\n  { mount: "taskBoardJira", identity: taskBoardJiraIdentity },\n]`)
    expect(host.file(CONVEX_CONFIG_FILE)).toContain(`import taskBoardJira from "jive-connector-task-board-jira/convex.config.js"`)
    expect(host.file(CONVEX_CONFIG_FILE)).toContain(`  github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },\n  taskBoardJira: { component: taskBoardJira },\n} })`)
    expect(db.rows).toMatchObject([{ package: "jive-connector-task-board-jira", kind: "connector", version: "0.2.1", commit: host.head(), addedBy: "account-alex" }])
  })

  test("the commit touches only package.json and the template's two install lists", async () => {
    await add("jive-connector-task-board-jira")
    expect([...host.changedInHead()].sort()).toEqual([CONVEX_CONFIG_FILE, INSTALLED_FILE, "package.json"].sort())
  })

  test("the server holds only a read and a write-source grant, both pinned to its own repository's id", async () => {
    await add("jive-connector-task-board-jira")
    expect(host.grants).toEqual([
      { holder: DEPENDENCIES_HOLDER, instance: REPOSITORY.id, resourceType: "repository", immutableId: REPOSITORY.immutableId, permission: "read" },
      { holder: DEPENDENCIES_HOLDER, instance: REPOSITORY.id, resourceType: "repository", immutableId: REPOSITORY.immutableId, permission: "write-source" },
    ])
  })

  test("the git host's token stays in its connector: it is in no answer of the function and in nothing it stored", async () => {
    const answer = await add("jive-connector-task-board-jira")
    expect(JSON.stringify(answer)).not.toContain(TOKEN)
    expect(JSON.stringify(db.rows)).not.toContain(TOKEN)
    // The archive's own address is the one place the module sees a token, as GitHub's private archive links carry one.
    expect(host.calls.some((call) => JSON.stringify(call.args).includes(TOKEN))).toBe(false)
  })

  test("a branch that moves between reading and committing is read again, and the commit lands on the new head", async () => {
    host.moveBeforeCommit = 1
    const answer = await add("jive-connector-task-board-jira")
    expect(answer.status).toBe("committed")
    expect(git(host.folder, "log", "-1", "--format=%s", "HEAD~1")).toBe("A person's push")
    expect(host.file("README.md")).toStartWith("moved")
  })

  test("a branch that keeps moving stops after two tries, with nothing committed", async () => {
    host.moveBeforeCommit = 5
    const answer = await add("jive-connector-task-board-jira")
    expect(answer).toMatchObject({ status: "refused" })
    expect(git(host.folder, "log", "-1", "--format=%s")).toBe("A person's push")
    expect(db.rows).toEqual([])
  })
})

describe("what is refused, with nothing committed", () => {
  const nothingCommitted = (before: string) => {
    expect(host.head()).toBe(before)
    expect(db.rows).toEqual([])
  }

  test("a member who isn't an owner", async () => {
    const before = host.head()
    expect(await add("jive-connector-task-board-jira", person("member"))).toMatchObject({ status: "refused" })
    nothingCommitted(before)
    expect(host.calls).toEqual([])
  })

  test("a token for another organization, a worker's token and no token", async () => {
    const before = host.head()
    for (const identity of [person("owner", "other"), worker, null, { ...person("owner"), issuer: "https://token.actions.githubusercontent.com" }]) {
      expect(await add("jive-connector-task-board-jira", identity)).toMatchObject({ status: "refused" })
    }
    nothingCommitted(before)
    expect(host.calls).toEqual([])
  })

  test("a package that isn't in Jive's public index", async () => {
    const before = host.head()
    expect(await add("jive-connector-unindexed-thing")).toEqual({ status: "refused", reason: "jive-connector-unindexed-thing isn't in Jive's public package index" })
    nothingCommitted(before)
  })

  test("a package that is neither a connector nor a workflow", async () => {
    const before = host.head()
    for (const name of ["left-pad", "jive-abstract-organization", "jive-connector-"]) expect(await add(name)).toMatchObject({ status: "refused" })
    nothingCommitted(before)
  })

  test("a package that is already a dependency", async () => {
    catalog.registry["jive-connector-github"] = {
      name: "jive-connector-github", version: "0.2.0",
      dependencies: { "jive-abstract-connector": "0.10.0", "jive-abstract-resource-provider-git-host": "0.1.0", "jive-abstract-resource-provider-static-site-host": "0.1.0" },
    }
    const before = host.head()
    expect(await add("jive-connector-github")).toEqual({ status: "refused", reason: "jive-connector-github is already a dependency, at 0.2.0" })
    nothingCommitted(before)
  })

  test("a repository that commits a lockfile", async () => {
    host.write({ "bun.lock": "{}\n" })
    git(host.folder, "add", "-A")
    git(host.folder, "commit", "-q", "-m", "lockfile")
    const before = host.head()
    expect((await add("jive-connector-task-board-jira")).reason).toContain("bun.lock")
    nothingCommitted(before)
  })

  test("an organization with no git host connection", async () => {
    host.connections = []
    expect(await add("jive-connector-task-board-jira")).toMatchObject({ status: "needsGitHost" })
  })

  test("a server whose deploy hasn't recorded its repository", async () => {
    delete process.env[SOURCE_REPOSITORY_ID_VARIABLE]
    const before = host.head()
    expect((await add("jive-connector-task-board-jira")).reason).toContain(SOURCE_REPOSITORY_ID_VARIABLE)
    nothingCommitted(before)
  })
})

describe("an owner adds a workflow", () => {
  test("it is imported from the package's workflows and spread into the organization's list", async () => {
    const answer = await add("jive-agentic-workflow-skill-refinement")
    expect(answer).toMatchObject({ status: "committed", version: "0.1.2" })
    expect(host.file(INSTALLED_FILE)).toContain(`import { workflows as skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"`)
    expect(host.file(INSTALLED_FILE)).toContain("= [...skillRefinement]")
    expect([...host.changedInHead()].sort()).toEqual([INSTALLED_FILE, "package.json"].sort())
  })
})

describe("tracked Bun lockfile", () => {
  const trackLock = () => {
    host.write({ "bun.lock": "old lock\n" })
    git(host.folder, "add", "bun.lock")
    git(host.folder, "commit", "-qm", "Track lock")
  }

  const result = async (dispatch: LockDispatch, base: string, lockfile: string) => {
    const artifacts = preparationArtifacts({ "package.json": MANIFEST, [INSTALLED_FILE]: INSTALLED, [CONVEX_CONFIG_FILE]: CONFIG },
      catalog.registry[dispatch.package]!)
    return { ...dispatch, ...artifacts, manifestSha256: await sha256(artifacts.manifest), baseLockSha256: await sha256(base), lockfile }
  }

  test.each([
    ["jive-connector-task-board-jira", "0.2.1", [CONVEX_CONFIG_FILE]],
    ["jive-agentic-workflow-skill-refinement", "0.1.2", []],
  ] as const)("commits the lock and source edits together for %s", async (name, version, extra) => {
    trackLock()
    const before = host.head()
    const { add } = functionsFor({}, async ({ dispatch, source }) => {
      expect(dispatch).toEqual({ package: name, version, expectedHead: before })
      expect(source).toMatchObject(REPOSITORY)
      return Result.succeed(await result(dispatch, "old lock\n", "new lock\n"))
    })
    const added = await (add as any)._handler(ctxFor(person("owner")), { package: name })
    expect(added).toMatchObject({ status: "committed", commit: host.head() })
    expect(git(host.folder, "rev-parse", "HEAD~1")).toBe(before)
    expect([...host.changedInHead()].sort()).toEqual(["bun.lock", "package.json", INSTALLED_FILE, ...extra].sort())
    expect(host.file("bun.lock")).toBe("new lock")
  })

  test("resolves again from the new lock when the branch moves", async () => {
    trackLock()
    host.moveBeforeCommit = 1
    host.filesMovedBeforeCommit = { "bun.lock": "moved lock\n" }
    const heads: string[] = []
    const { add } = functionsFor({}, async ({ dispatch }) => {
      heads.push(dispatch.expectedHead)
      const lockfile = heads.length === 1 ? "old lock\n" : "moved lock\n"
      return Result.succeed(await result(dispatch, lockfile, `updated ${lockfile}`))
    })
    expect(await (add as any)._handler(ctxFor(person("owner")), { package: "jive-connector-task-board-jira" }))
      .toMatchObject({ status: "committed", commit: host.head() })
    expect(heads).toEqual([git(host.folder, "rev-parse", "HEAD~2"), git(host.folder, "rev-parse", "HEAD~1")])
    expect(host.file("bun.lock")).toBe("updated moved lock")
    expect(db.rows).toHaveLength(1)
  })

  test("refuses changed manifest or config bytes before issuing a source write", async () => {
    trackLock()
    const before = host.head()
    for (const kind of ["manifest", "config", "extra"] as const) {
      const { add } = functionsFor({}, async ({ dispatch }) => {
        const value = await result(dispatch, "old lock\n", "new lock\n")
        if (kind === "manifest") {
          const manifest = value.manifest + "\n"
          return Result.succeed({ ...value, manifest, manifestSha256: await sha256(manifest) })
        }
        return Result.succeed({ ...value, config: { ...value.config, [kind === "config" ? INSTALLED_FILE : "README.md"]: "different" } })
      })
      expect(await (add as any)._handler(ctxFor(person("owner")), { package: "jive-connector-task-board-jira" }))
        .toMatchObject({ status: "refused" })
    }
    expect(host.calls.some(({ function: name }) => name.endsWith(".commitSource"))).toBe(false)
    expect(host.head()).toBe(before)
    expect(db.rows).toEqual([])
  })

  test("refuses a resolver failure before issuing a source write", async () => {
    trackLock()
    const before = host.head()
    const { add } = functionsFor({}, async () => Result.fail("Bun resolution failed"))
    expect(await (add as any)._handler(ctxFor(person("owner")), { package: "jive-connector-task-board-jira" }))
      .toEqual({ status: "refused", reason: "Bun resolution failed" })
    expect(host.head()).toBe(before)
    expect(db.rows).toEqual([])
  })
})

describe("the additions", () => {
  test("each reads deploying until the running server was built with its version, and members read them too", async () => {
    await add("jive-connector-task-board-jira")
    const read = (dependencies: Record<string, string>, identity: Record<string, unknown> = person("member")) => (functionsFor(dependencies).additions as any)._handler(ctxFor(identity), {})
    expect((await read({})).additions).toMatchObject([{ package: "jive-connector-task-board-jira", deployed: false }])
    expect((await read({ "jive-connector-task-board-jira": "0.2.1" })).additions).toMatchObject([{ deployed: true }])
    expect(await read({}, worker)).toMatchObject({ status: "refused" })
  })
})

describe("the pieces", () => {
  test("an archive git made says which commit it is", () => {
    const read = readSourceArchive({ archive: host.archive(host.head()), wanted: ["package.json"] })
    expect(Result.isSuccess(read) && read.success.commit).toBe(host.head())
    expect(Result.isSuccess(read) && read.success.files["package.json"]).toBe(MANIFEST)
  })

  test("an archive without git's commit id is refused", () => {
    const done = Bun.spawnSync(["tar", "czf", "-", "README.md"], { cwd: host.folder })
    expect(readSourceArchive({ archive: new Uint8Array(done.stdout), wanted: [] })).toEqual(Result.fail("the repository's archive doesn't say which commit it is"))
  })

  test.each([
    { name: "an empty list", source: "export const workflows: X = []\n", entry: "...a", expected: "export const workflows: X = [...a]\n" },
    { name: "a one-line list", source: "export const workflows: X = [...a]\n", entry: "...b", expected: "export const workflows: X = [...a, ...b]\n" },
    { name: "a list over lines without a trailing comma", source: "export const c = [\n  1\n]\n", entry: "2", expected: "export const c = [\n  1,\n  2,\n]\n" },
    { name: "a list with a comment holding a bracket", source: "export const c = [\n  1, // ]\n]\n", entry: "2", expected: "export const c = [\n  1, // ],\n  2,\n]\n" },
  ])("appends to $name", ({ source, entry, expected }) => {
    const anchor = source.startsWith("export const workflows") ? "export const workflows" : "export const c"
    const appended = appendToArray({ source, file: "f.ts", anchor, entry })
    expect(appended).toEqual(Result.succeed(expected))
  })

  test("a list it can't find, or finds twice, is refused rather than guessed", () => {
    expect(Result.isFailure(appendToArray({ source: "const x = 1\n", file: "f.ts", anchor: "export const c", entry: "1" }))).toBe(true)
    expect(Result.isFailure(appendToArray({ source: "export const c = []\nexport const c = []\n", file: "f.ts", anchor: "export const c", entry: "1" }))).toBe(true)
  })

  test("an import is added after the last one, once", () => {
    expect(withImport({ source: "import a from \"a\"\n\nx()\n", file: "f.ts", line: "import b from \"b\"" })).toEqual(Result.succeed("import a from \"a\"\nimport b from \"b\"\n\nx()\n"))
    expect(Result.isFailure(withImport({ source: "import a from \"a\"\n", file: "f.ts", line: "import a from \"a\"" }))).toBe(true)
  })

  test("package.json keeps its indentation and its dependencies in name order", () => {
    const pinned = withDependency({ manifest: "{\n    \"dependencies\": {\n        \"b\": \"1\"\n    }\n}\n", name: "a", version: "2" })
    expect(pinned).toEqual(Result.succeed("{\n    \"dependencies\": {\n        \"a\": \"2\",\n        \"b\": \"1\"\n    }\n}\n"))
  })

  test("a connector's system comes from the provider abstract it depends on", () => {
    expect(connectorSystemOf({ name: "jive-connector-static-site-host-github-pages", version: "0.2.0", dependencies: { "jive-abstract-connector": "0.8.1", "jive-abstract-connector-static-site-host": "0.1.0" } })).toEqual(Result.succeed("github-pages"))
    expect(Result.isFailure(connectorSystemOf({ name: "jive-connector-task-board-jira", version: "1", dependencies: { "jive-abstract-connector-git-host": "0.1.6" } }))).toBe(true)
    expect(Result.isFailure(connectorSystemOf({ name: "jive-connector-task-board-jira", version: "1", dependencies: {} }))).toBe(true)
  })

  test("names become the identifiers Jive's server mounts them under", () => {
    expect(identifierOf({ name: "jive-connector-static-site-host-github-pages", prefix: connectorKind.prefix })).toBe("staticSiteHostGithubPages")
    expect(identifierOf({ name: "jive-agentic-workflow-skill-refinement", prefix: workflowKind.prefix })).toBe("skillRefinement")
  })

  test("the repository comes from the deploy's variables, lowercased, and each missing one is named", () => {
    expect(sourceRepositoryOf(env)).toEqual(Result.succeed({ id: REPOSITORY.id, immutableId: "1000", ownerImmutableId: "84", branch: "main" }))
    for (const variable of Object.keys(env)) {
      const read = sourceRepositoryOf({ ...env, [variable]: undefined })
      expect(Result.isFailure(read) && read.failure).toContain(variable)
    }
  })
})

describe("the git host account that writes the commit", () => {
  const legacy = { mount: "gitHostGithub", connection: "legacy-1" }
  const replacing = { mount: "github", connection: "new-1" }
  const connectors = [{ mount: "gitHostGithub" }, { mount: "github", movesFrom: [{ mount: "gitHostGithub" }] }]

  test("a replaced connector's writer gives way to the connector replacing it", () => {
    expect(withoutReplacedWriters({ writers: [legacy, replacing], connectors })).toEqual([replacing])
  })

  test("the replaced connector still writes while its replacement can't", () => {
    expect(withoutReplacedWriters({ writers: [legacy], connectors })).toEqual([legacy])
  })

  test("two writers no replacement relates both stay, so the commit still needs one chosen", () => {
    const other = { mount: "gitlab", connection: "other-1" }
    expect(withoutReplacedWriters({ writers: [legacy, other], connectors: [{ mount: "gitHostGithub" }, { mount: "gitlab" }] })).toEqual([legacy, other])
  })
})
