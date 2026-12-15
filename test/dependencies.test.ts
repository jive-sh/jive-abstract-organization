import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getFunctionName, type FunctionReturnType } from "convex/server"
import { Effect, Result } from "effect"
import { sha256, type LockDispatch } from "../app/dependencies/lock-preparation"
import { preparationArtifacts, preparationSourceFiles } from "../app/dependencies/preparation-artifacts"
import { DEPENDENCIES_HOLDER, dependencyFunctions } from "../app/dependencies/functions"
import { CONVEX_CONFIG_FILE, INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE, workflowKind, type PublishedPackage, type SourceFiles } from "../app/dependencies/kinds"
import type { PackageCatalog } from "../app/dependencies/package-catalog"
import { readSourceArchive } from "../app/dependencies/source-archive"
import { appendToArray, boundNamesOf, identifierOf, withDependency, withImport } from "../app/dependencies/source-edits"
import { SOURCE_OWNER_ID_VARIABLE, SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, sourceRepositoryOf } from "../app/dependencies/source-repository"
import { WORKER_ISSUER } from "../app/worker-access/claims"
import { withoutReplacedWriters } from "../app/dependencies/writers"
import { PUBLISHED_CONNECTORS, publishedConnector, TEMPLATE_FILES } from "./connector-versions"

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

/** An organization made from the template: the files the fake repository starts with. */
const MANIFEST = TEMPLATE_FILES["package.json"]
const INSTALLED = TEMPLATE_FILES[INSTALLED_FILE]
const CONFIG = TEMPLATE_FILES[CONVEX_CONFIG_FILE]
const INSTALLED_WORKFLOWS = TEMPLATE_FILES[INSTALLED_WORKFLOWS_FILE]

/** `text` with `from`, which it must hold exactly once, replaced by `to`. */
const replacedOnce = (text: string, from: string, to: string): string => {
  if (text.split(from).length !== 2) throw new Error(`expected exactly one ${from}`)
  return text.replace(from, () => to)
}

/** The template's GitHub connector, as `installed.ts`, `convex.config.ts` and `package.json` wire it. */
const TEMPLATE_GITHUB = {
  identityImport: `import { githubGitHost, githubIdentity } from "jive-connector-github"\n`,
  entry: `  { mount: "github", identity: githubIdentity, gitHost: githubGitHost, requestedResources: true },\n`,
  componentImport: `import github from "jive-connector-github/convex.config.js"\n`,
  mount: `  github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },\n`,
  dependency: `,\n    "jive-connector-github": "0.4.1"`,
}

/** An organization made from the template that has removed its GitHub connector. */
const withoutGitHub = (): SourceFiles => ({
  "package.json": replacedOnce(MANIFEST, TEMPLATE_GITHUB.dependency, ""),
  [INSTALLED_FILE]: replacedOnce(replacedOnce(INSTALLED, TEMPLATE_GITHUB.identityImport, ""), TEMPLATE_GITHUB.entry, ""),
  [CONVEX_CONFIG_FILE]: replacedOnce(replacedOnce(CONFIG, TEMPLATE_GITHUB.componentImport, ""), TEMPLATE_GITHUB.mount, ""),
})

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

/** The `exports` a workflow package's build publishes: its workflows, and since jive-abstract-agentic-workflow 0.5.0 their names. */
const workflowPackageExports = (input: { readonly names: boolean }) => ({
  ".": { types: "./src/index.ts", import: "./dist/index.js" },
  "./README.md": "./README.md",
  "./workflows": "./src/generated/workflows.ts",
  ...(input.names ? { "./workflow-names": "./src/generated/workflow-names.ts" } : {}),
})

/**
 * Jive's public index and npm, as fixed answers: each connector of the redesign as its version document gives it, the
 * retired `jive-connector-task-board-jira` (still in the index, which lists every `jive-connector-` name), a workflow
 * package built with jive-abstract-agentic-workflow 0.5.0, and one built before it, which publishes no names module.
 */
class FakeCatalog implements PackageCatalog {
  index: Array<{ readonly name: string; readonly kind: string }> = [
    ...PUBLISHED_CONNECTORS.map(({ name }) => ({ name, kind: "connector" })),
    { name: "jive-connector-task-board-jira", kind: "connector" },
    { name: "jive-agentic-workflow-skill-refinement", kind: "workflow" },
    { name: "jive-agentic-workflow-comment-answering", kind: "workflow" },
  ]
  registry: Record<string, PublishedPackage> = {
    ...Object.fromEntries(PUBLISHED_CONNECTORS.map(({ name }) => [name, publishedConnector(name)])),
    "jive-connector-task-board-jira": {
      name: "jive-connector-task-board-jira", version: "0.2.1", jive: undefined, exports: undefined,
      dependencies: { "jive-abstract-connector": "0.8.1", "jive-abstract-connector-task-board": "0.1.3" },
    },
    "jive-connector-unindexed-thing": { name: "jive-connector-unindexed-thing", version: "1.0.0", dependencies: { "jive-abstract-connector": "0.10.0" }, jive: undefined, exports: undefined },
    "jive-agentic-workflow-skill-refinement": {
      name: "jive-agentic-workflow-skill-refinement", version: "0.3.0", dependencies: {}, jive: undefined, exports: workflowPackageExports({ names: true }),
    },
    "jive-agentic-workflow-comment-answering": {
      name: "jive-agentic-workflow-comment-answering", version: "0.3.0", dependencies: {}, jive: undefined, exports: workflowPackageExports({ names: false }),
    },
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
let previousDeployment: Record<string, string | undefined>
beforeEach(() => {
  previousDeployment = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  host = new FakeGitHost({ "package.json": MANIFEST, [INSTALLED_FILE]: INSTALLED, [CONVEX_CONFIG_FILE]: CONFIG, [INSTALLED_WORKFLOWS_FILE]: INSTALLED_WORKFLOWS, "README.md": "acme\n" })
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
afterEach(() => {
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(previousDeployment)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe("an owner adds a connector", () => {
  test("one commit to the organization's main pins the latest version and lists it where the template installs it", async () => {
    const before = host.head()
    const answer = await add("jive-connector-jira")
    expect(answer).toEqual({ status: "committed", package: "jive-connector-jira", version: "0.1.1", commit: host.head(), repository: REPOSITORY.id })
    expect(git(host.folder, "rev-parse", "HEAD~1")).toBe(before)
    expect(git(host.folder, "log", "-1", "--format=%s")).toBe("Add jive-connector-jira 0.1.1")
    expect(JSON.parse(host.file("package.json")).dependencies["jive-connector-jira"]).toBe("0.1.1")
    expect(Object.keys(JSON.parse(host.file("package.json")).dependencies)).toEqual([...Object.keys(JSON.parse(MANIFEST).dependencies), "jive-connector-jira"].sort())
    expect(host.file(INSTALLED_FILE)).toContain(`import { jiraIdentity } from "jive-connector-jira"`)
    expect(host.file(INSTALLED_FILE)).toContain(`${TEMPLATE_GITHUB.entry}  { mount: "taskBoardJira", identity: jiraIdentity, requestedResources: true },\n]`)
    expect(host.file(CONVEX_CONFIG_FILE)).toContain(`import taskBoardJira from "jive-connector-jira/convex.config.js"`)
    expect(host.file(CONVEX_CONFIG_FILE)).toContain(`  github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },\n  taskBoardJira: { component: taskBoardJira, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } },\n} })`)
    expect(db.rows).toMatchObject([{ package: "jive-connector-jira", kind: "connector", version: "0.1.1", commit: host.head(), addedBy: "account-alex" }])
  })

  test("the commit touches only package.json and the template's two install lists", async () => {
    await add("jive-connector-jira")
    expect([...host.changedInHead()].sort()).toEqual([CONVEX_CONFIG_FILE, INSTALLED_FILE, "package.json"].sort())
  })

  test("the server holds only a read and a write-source grant, both pinned to its own repository's id", async () => {
    await add("jive-connector-jira")
    expect(host.grants).toEqual([
      { holder: DEPENDENCIES_HOLDER, instance: REPOSITORY.id, resourceType: "repository", immutableId: REPOSITORY.immutableId, permission: "read" },
      { holder: DEPENDENCIES_HOLDER, instance: REPOSITORY.id, resourceType: "repository", immutableId: REPOSITORY.immutableId, permission: "write-source" },
    ])
  })

  test("the git host's token stays in its connector: it is in no answer of the function and in nothing it stored", async () => {
    const answer = await add("jive-connector-jira")
    expect(JSON.stringify(answer)).not.toContain(TOKEN)
    expect(JSON.stringify(db.rows)).not.toContain(TOKEN)
    // The archive's own address is the one place the module sees a token, as GitHub's private archive links carry one.
    expect(host.calls.some((call) => JSON.stringify(call.args).includes(TOKEN))).toBe(false)
  })

  test("a branch that moves between reading and committing is read again, and the commit lands on the new head", async () => {
    host.moveBeforeCommit = 1
    const answer = await add("jive-connector-jira")
    expect(answer.status).toBe("committed")
    expect(git(host.folder, "log", "-1", "--format=%s", "HEAD~1")).toBe("A person's push")
    expect(host.file("README.md")).toStartWith("moved")
  })

  test("a branch that keeps moving stops after two tries, with nothing committed", async () => {
    host.moveBeforeCommit = 5
    const answer = await add("jive-connector-jira")
    expect(answer).toMatchObject({ status: "refused" })
    expect(git(host.folder, "log", "-1", "--format=%s")).toBe("A person's push")
    expect(db.rows).toEqual([])
  })
})

/**
 * What Add connector writes for each connector of the redesign, from the `jive.connector` its version document declares:
 * the identity's import and its entry in `installed.ts`'s `connectors`, and the component's import and its entry in
 * `convex.config.ts`'s `components`. For GitHub, Jira, Convex and npm these are jive-sh-organization's lines at aa91cbb
 * (its src/convex/installed.ts and src/convex/convex.config.ts), whose GitHub entry also has the `movesFrom` of its own move
 * off the retired connector. Each connector is mounted under the name its component gives itself, so Cloudflare is
 * `cloudflare` and DigitalOcean `computeDigitalocean`, where jive-sh-organization still has the mounts of the retired
 * packages it swapped them into.
 */
const WIRING = [
  {
    name: "jive-connector-github",
    identityImport: `import { githubIdentity } from "jive-connector-github"`,
    entry: `{ mount: "github", identity: githubIdentity, requestedResources: true }`,
    componentImport: `import github from "jive-connector-github/convex.config.js"`,
    mount: `github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } }`,
  },
  {
    name: "jive-connector-jira",
    identityImport: `import { jiraIdentity } from "jive-connector-jira"`,
    entry: `{ mount: "taskBoardJira", identity: jiraIdentity, requestedResources: true }`,
    componentImport: `import taskBoardJira from "jive-connector-jira/convex.config.js"`,
    mount: `taskBoardJira: { component: taskBoardJira, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } }`,
  },
  {
    name: "jive-connector-convex",
    identityImport: `import { convexIdentity } from "jive-connector-convex"`,
    entry: `{ mount: "backendHostConvex", identity: convexIdentity, requestedResources: true }`,
    componentImport: `import backendHostConvex from "jive-connector-convex/convex.config.js"`,
    mount: `backendHostConvex: { component: backendHostConvex }`,
  },
  {
    name: "jive-connector-cloudflare",
    identityImport: `import { cloudflareIdentity } from "jive-connector-cloudflare"`,
    entry: `{ mount: "cloudflare", identity: cloudflareIdentity, requestedResources: true }`,
    componentImport: `import cloudflare from "jive-connector-cloudflare/convex.config.js"`,
    mount: `cloudflare: { component: cloudflare, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } }`,
  },
  {
    name: "jive-connector-digitalocean",
    identityImport: `import { digitalOceanIdentity } from "jive-connector-digitalocean"`,
    entry: `{ mount: "computeDigitalocean", identity: digitalOceanIdentity, requestedResources: true }`,
    componentImport: `import computeDigitalocean from "jive-connector-digitalocean/convex.config.js"`,
    mount: `computeDigitalocean: { component: computeDigitalocean, env: { WORKER_REPORT_URL: app.env.WORKER_REPORT_URL } }`,
  },
  {
    name: "jive-connector-npm",
    identityImport: `import { npmIdentity } from "jive-connector-npm"`,
    entry: `{ mount: "packageRegistryNpm", identity: npmIdentity, requestedResources: true }`,
    componentImport: `import packageRegistryNpm from "jive-connector-npm/convex.config.js"`,
    mount: `packageRegistryNpm: { component: packageRegistryNpm, env: { NPM_REGISTRY_URL: app.env.NPM_REGISTRY_URL, REQUIRE_ACCOUNT_ACTIVATION: "true" } }`,
  },
] as const

describe("each connector of the redesign, added to an organization made from the template", () => {
  test("every published connector has its wiring here", () => {
    expect(WIRING.map(({ name }) => name).sort()).toEqual(PUBLISHED_CONNECTORS.map(({ name }) => name).sort())
  })

  const LAST_INSTALLED_IMPORT = `import type { InstalledConnector } from "jive-abstract-organization/app/index.js"\n`
  const LAST_CONFIG_IMPORT = `import { connectors, workflowNames } from "./installed"\n`

  /** The two files with the connector added and nothing else changed: each import after the last, each entry last in its list. */
  const expectedFiles = (input: { readonly files: SourceFiles; readonly wiring: (typeof WIRING)[number] }) => {
    const { files, wiring } = input
    const installed = replacedOnce(files[INSTALLED_FILE]!, LAST_INSTALLED_IMPORT, `${LAST_INSTALLED_IMPORT}${wiring.identityImport}\n`)
    const config = replacedOnce(files[CONVEX_CONFIG_FILE]!, LAST_CONFIG_IMPORT, `${LAST_CONFIG_IMPORT}${wiring.componentImport}\n`)
    return wiring.name === "jive-connector-github"
      ? {
          // The lists the template's GitHub connector left empty take the entry on their one line.
          [INSTALLED_FILE]: replacedOnce(installed, "= [\n]", `= [${wiring.entry}]`),
          [CONVEX_CONFIG_FILE]: replacedOnce(config, "components: {\n} })", `components: { ${wiring.mount} } })`),
        }
      : {
          [INSTALLED_FILE]: replacedOnce(installed, `${TEMPLATE_GITHUB.entry}]`, `${TEMPLATE_GITHUB.entry}  ${wiring.entry},\n]`),
          [CONVEX_CONFIG_FILE]: replacedOnce(config, `${TEMPLATE_GITHUB.mount}} })`, `${TEMPLATE_GITHUB.mount}  ${wiring.mount},\n} })`),
        }
  }

  test.each(WIRING)("$name: one commit of the dependency, its identity in installed.ts and its component in convex.config.ts", async (wiring) => {
    // The template already installs GitHub, so GitHub is added to an organization that removed it.
    const files = wiring.name === "jive-connector-github" ? withoutGitHub() : TEMPLATE_FILES
    host = new FakeGitHost(files)
    const { version } = PUBLISHED_CONNECTORS.find(({ name }) => name === wiring.name)!
    expect(await add(wiring.name)).toMatchObject({ status: "committed", package: wiring.name, version })
    expect([...host.changedInHead()].sort()).toEqual([CONVEX_CONFIG_FILE, INSTALLED_FILE, "package.json"].sort())
    expect(JSON.parse(host.file("package.json")).dependencies[wiring.name]).toBe(version)
    const expected = expectedFiles({ files, wiring })
    // `git show` drops the files' last newline.
    expect(host.file(INSTALLED_FILE)).toBe(expected[INSTALLED_FILE].trimEnd())
    expect(host.file(CONVEX_CONFIG_FILE)).toBe(expected[CONVEX_CONFIG_FILE].trimEnd())
  })

  test.each(WIRING)("$name: the edits the shared CI runner prepares a lockfile with are the server's", (wiring) => {
    const files = wiring.name === "jive-connector-github" ? withoutGitHub() : TEMPLATE_FILES
    expect(preparationArtifacts(files, publishedConnector(wiring.name)).config).toEqual(expectedFiles({ files, wiring }))
  })
})

describe("what is refused, with nothing committed", () => {
  const nothingCommitted = (before: string) => {
    expect(host.head()).toBe(before)
    expect(db.rows).toEqual([])
  }

  test("a member who isn't an owner", async () => {
    const before = host.head()
    expect(await add("jive-connector-jira", person("member"))).toMatchObject({ status: "refused" })
    nothingCommitted(before)
    expect(host.calls).toEqual([])
  })

  test("a token for another organization, a worker's token and no token", async () => {
    const before = host.head()
    for (const identity of [person("owner", "other"), worker, null, { ...person("owner"), issuer: "https://token.actions.githubusercontent.com" }]) {
      expect(await add("jive-connector-jira", identity)).toMatchObject({ status: "refused" })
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
    const before = host.head()
    expect(await add("jive-connector-github")).toEqual({ status: "refused", reason: "jive-connector-github is already a dependency, at 0.4.1" })
    nothingCommitted(before)
  })

  test("a retired connector, which depends on a jive-abstract-connector-<kind> where a connector of the redesign depends on a resource provider", async () => {
    const before = host.head()
    expect(await add("jive-connector-task-board-jira")).toEqual({
      status: "refused",
      reason: "jive-connector-task-board-jira@0.2.1 isn't a connector of the connector redesign: one depends on jive-abstract-connector and on at least one jive-abstract-resource-provider-<kind> package",
    })
    nothingCommitted(before)
  })

  test("a connector published before its build declared jive.connector, as every connector is until rebuilt", async () => {
    catalog.registry["jive-connector-jira"] = { ...publishedConnector("jive-connector-jira"), jive: undefined }
    const before = host.head()
    expect(await add("jive-connector-jira")).toEqual({
      status: "refused",
      reason: "jive-connector-jira@0.1.1's manifest declares no jive.connector, which says how to install it: rebuild it with jive-abstract-connector 0.10.2 or later and publish it again",
    })
    nothingCommitted(before)
  })

  test("a jive.connector this server can't read", async () => {
    catalog.registry["jive-connector-jira"] = { ...publishedConnector("jive-connector-jira"), jive: { connector: { identity: "jira-identity", component: "taskBoardJira", environment: [] } } }
    const before = host.head()
    expect(await add("jive-connector-jira")).toEqual({
      status: "refused",
      reason: "jive-connector-jira@0.1.1's manifest declares a jive.connector this server can't read: it needs the identity's export name, the component's name and its environment variables",
    })
    nothingCommitted(before)
  })

  test("jive-connector-github, to an organization made from the older template, which imports the retired connector's githubIdentity", async () => {
    host = new FakeGitHost({
      "package.json": replacedOnce(MANIFEST, `"jive-connector-github": "0.4.1"`, `"jive-connector-git-host-github": "0.3.3"`),
      [INSTALLED_FILE]: replacedOnce(replacedOnce(INSTALLED, TEMPLATE_GITHUB.identityImport, `import { githubIdentity } from "jive-connector-git-host-github"\n`),
        TEMPLATE_GITHUB.entry, `  { mount: "gitHostGithub", identity: githubIdentity },\n`),
      [CONVEX_CONFIG_FILE]: replacedOnce(replacedOnce(CONFIG, TEMPLATE_GITHUB.componentImport, `import gitHostGithub from "jive-connector-git-host-github/convex.config.js"\n`),
        TEMPLATE_GITHUB.mount, `  gitHostGithub: { component: gitHostGithub },\n`),
    })
    const before = host.head()
    expect(await add("jive-connector-github")).toEqual({ status: "refused", reason: `${INSTALLED_FILE} already imports or declares githubIdentity` })
    nothingCommitted(before)
  })

  test("jive-connector-jira, to an organization that mounts the retired Jira connector under taskBoardJira, the name it gives itself", async () => {
    host = new FakeGitHost({
      "package.json": replacedOnce(MANIFEST, `"jive-connector-github": "0.4.1"`, `"jive-connector-github": "0.4.1",\n    "jive-connector-task-board-jira": "0.2.1"`),
      [INSTALLED_FILE]: replacedOnce(replacedOnce(INSTALLED, TEMPLATE_GITHUB.identityImport,
        `${TEMPLATE_GITHUB.identityImport}import { jiraIdentity as taskBoardJiraIdentity } from "jive-connector-task-board-jira"\n`),
        TEMPLATE_GITHUB.entry, `${TEMPLATE_GITHUB.entry}  { mount: "taskBoardJira", identity: taskBoardJiraIdentity },\n`),
      [CONVEX_CONFIG_FILE]: replacedOnce(replacedOnce(CONFIG, TEMPLATE_GITHUB.componentImport,
        `${TEMPLATE_GITHUB.componentImport}import taskBoardJira from "jive-connector-task-board-jira/convex.config.js"\n`),
        TEMPLATE_GITHUB.mount, `${TEMPLATE_GITHUB.mount}  taskBoardJira: { component: taskBoardJira },\n`),
    })
    const before = host.head()
    expect(await add("jive-connector-jira")).toEqual({ status: "refused", reason: `${INSTALLED_FILE} already lists a connector mounted as taskBoardJira` })
    nothingCommitted(before)
  })

  test("jive-connector-jira, to an organization whose convex.config.ts already imports a component of its own as taskBoardJira, the name the connector's component gives itself", async () => {
    host = new FakeGitHost({
      "package.json": MANIFEST,
      [INSTALLED_FILE]: INSTALLED,
      [CONVEX_CONFIG_FILE]: replacedOnce(replacedOnce(CONFIG, TEMPLATE_GITHUB.componentImport,
        `${TEMPLATE_GITHUB.componentImport}import taskBoardJira from "./task-board/convex.config"\n`),
        TEMPLATE_GITHUB.mount, `${TEMPLATE_GITHUB.mount}  taskBoard: { component: taskBoardJira },\n`),
    })
    const before = host.head()
    expect(await add("jive-connector-jira")).toEqual({ status: "refused", reason: `${CONVEX_CONFIG_FILE} already imports or declares taskBoardJira` })
    nothingCommitted(before)
  })

  test("a repository that commits a lockfile", async () => {
    host.write({ "bun.lock": "{}\n" })
    git(host.folder, "add", "-A")
    git(host.folder, "commit", "-q", "-m", "lockfile")
    const before = host.head()
    expect((await add("jive-connector-jira")).reason).toContain("bun.lock")
    nothingCommitted(before)
  })

  test("an organization with no git host connection", async () => {
    host.connections = []
    expect(await add("jive-connector-jira")).toMatchObject({ status: "needsGitHost" })
  })

  test("a server whose deploy hasn't recorded its repository", async () => {
    delete process.env[SOURCE_REPOSITORY_ID_VARIABLE]
    const before = host.head()
    expect((await add("jive-connector-jira")).reason).toContain(SOURCE_REPOSITORY_ID_VARIABLE)
    nothingCommitted(before)
  })

  test("a workflow package built before jive-abstract-agentic-workflow 0.5.0, which publishes no names module", async () => {
    const before = host.head()
    expect(await add("jive-agentic-workflow-comment-answering")).toEqual({
      status: "refused",
      reason: "jive-agentic-workflow-comment-answering@0.3.0 publishes no jive-agentic-workflow-comment-answering/workflow-names, which lists its workflows' names: rebuild it with jive-abstract-agentic-workflow 0.5.0 or later and publish it again",
    })
    nothingCommitted(before)
  })

  test("a workflow, to an organization made from a template before 0.23.0, which has no installedWorkflows.ts", async () => {
    host = new FakeGitHost({ "package.json": MANIFEST, [INSTALLED_FILE]: INSTALLED, [CONVEX_CONFIG_FILE]: CONFIG, "README.md": "acme\n" })
    const before = host.head()
    expect(await add("jive-agentic-workflow-skill-refinement")).toEqual({ status: "refused", reason: `the repository has no ${INSTALLED_WORKFLOWS_FILE}` })
    nothingCommitted(before)
  })
})

describe("an owner adds a workflow", () => {
  test("its names are spread into installed.ts from the package's workflow-names, and its definitions into installedWorkflows.ts from its workflows", async () => {
    const answer = await add("jive-agentic-workflow-skill-refinement")
    expect(answer).toMatchObject({ status: "committed", version: "0.3.0" })
    expect(JSON.parse(host.file("package.json")).dependencies["jive-agentic-workflow-skill-refinement"]).toBe("0.3.0")
    const lastInstalledImport = `import type { InstalledConnector } from "jive-abstract-organization/app/index.js"\n`
    const lastDefinitionsImport = `import type { Workflow } from "@jive-sh/workflow-platform"\n`
    // `git show` drops the files' last newline.
    expect(host.file(INSTALLED_FILE)).toBe(replacedOnce(
      replacedOnce(INSTALLED, lastInstalledImport, `${lastInstalledImport}import { workflowNames as skillRefinementWorkflowNames } from "jive-agentic-workflow-skill-refinement/workflow-names"\n`),
      "export const workflowNames: ReadonlyArray<string> = []", "export const workflowNames: ReadonlyArray<string> = [...skillRefinementWorkflowNames]",
    ).trimEnd())
    expect(host.file(INSTALLED_WORKFLOWS_FILE)).toBe(replacedOnce(
      replacedOnce(INSTALLED_WORKFLOWS, lastDefinitionsImport, `${lastDefinitionsImport}import { workflows as skillRefinement } from "jive-agentic-workflow-skill-refinement/workflows"\n`),
      "= []", "= [...skillRefinement]",
    ).trimEnd())
    expect([...host.changedInHead()].sort()).toEqual([INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE, "package.json"].sort())
  })

  test("the shared CI runner reads the files this server edits, and refuses the package this server refuses", () => {
    expect(preparationSourceFiles("jive-agentic-workflow-skill-refinement")).toEqual(["package.json", INSTALLED_FILE, INSTALLED_WORKFLOWS_FILE])
    expect(preparationSourceFiles("jive-connector-jira")).toEqual(["package.json", INSTALLED_FILE, CONVEX_CONFIG_FILE])
    expect(() => preparationArtifacts(TEMPLATE_FILES, catalog.registry["jive-agentic-workflow-comment-answering"]!)).toThrow(
      "publishes no jive-agentic-workflow-comment-answering/workflow-names",
    )
  })
})

describe("tracked Bun lockfile", () => {
  const trackLock = () => {
    host.write({ "bun.lock": "old lock\n" })
    git(host.folder, "add", "bun.lock")
    git(host.folder, "commit", "-qm", "Track lock")
  }

  /** What the shared CI runner returns: the edits it makes to the files it reads for the package, which the template holds. */
  const result = async (dispatch: LockDispatch, base: string, lockfile: string) => {
    const files = Object.fromEntries(preparationSourceFiles(dispatch.package).map((path) => [path, TEMPLATE_FILES[path as keyof typeof TEMPLATE_FILES]]))
    const artifacts = preparationArtifacts(files, catalog.registry[dispatch.package]!)
    return { ...dispatch, ...artifacts, manifestSha256: await sha256(artifacts.manifest), baseLockSha256: await sha256(base), lockfile }
  }

  test.each([
    ["jive-connector-jira", "0.1.1", [CONVEX_CONFIG_FILE]],
    ["jive-agentic-workflow-skill-refinement", "0.3.0", [INSTALLED_WORKFLOWS_FILE]],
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
    expect(await (add as any)._handler(ctxFor(person("owner")), { package: "jive-connector-jira" }))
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
      expect(await (add as any)._handler(ctxFor(person("owner")), { package: "jive-connector-jira" }))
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
    expect(await (add as any)._handler(ctxFor(person("owner")), { package: "jive-connector-jira" }))
      .toEqual({ status: "refused", reason: "Bun resolution failed" })
    expect(host.head()).toBe(before)
    expect(db.rows).toEqual([])
  })
})

describe("proposed tenant connector management through the existing dependency writer", () => {
  const jira = publishedConnector("jive-connector-jira")
  const requested = [{ provider: "task-board", resourceType: "task" }]
  const mount = "taskBoardJira"
  const install = { _tag: "Install", name: ORGANIZATION } as const
  const uninstall = { _tag: "Uninstall", name: ORGANIZATION } as const

  function managed(options: {
    installed?: boolean
    resolveBunLock?: Parameters<typeof dependencyFunctions>[0]["resolveBunLock"]
  } = {}) {
    const state = { active: true, head: host.head() }
    const account = "account-alex"
    const writer = { mount: "github", connection: "connection-1", providerAccountId: "owner-1" }
    const functions = dependencyFunctions({
      organization: ORGANIZATION, module: "dependencies", components, catalog, checkWriteAccess: true,
      connectors: options.installed ? [{ mount: writer.mount }, { mount }] : [{ mount: writer.mount }],
      dependencies: options.installed ? { [jira.name]: jira.version } : {},
      resolveBunLock: options.resolveBunLock,
      management: {
        organizationId: "org-1",
        authority: {
          async currentAccess({ organization, organizationId, repository, holder }) {
            return state.active ? { organization, organizationId, repository, holder, writer, account, role: "owner",
              revision: "current", head: state.head, read: true, writeSource: true, expiresAt: Date.now() + 60_000 } : null
          },
          async offers() { return { revision: "listed", packages: [{ name: jira.name, version: jira.version, offers: requested }] } },
          async removalEvidence(target) {
            return { ...target, published: jira, bindings: 0, connections: 0, storedData: 0, grants: 0, dependencies: 0, protectedUntilDeployment: true }
          },
        },
      },
    })
    const old = ctxFor(person("owner"))
    const query = async (call: string, args: unknown): Promise<unknown> => {
      if (call === mount + ".connection.forOrganization") return []
      if (call === "github.connection.forOrganization") return host.connections.map((connection) => ({
        ...connection, account: { id: writer.providerAccountId }, resources: [{ provider: "git-host", resourceType: "repository" }],
      }))
      return host.run(call, args)
    }
    const action = async (call: string, args: unknown): Promise<unknown> => {
      if (call === "github.repositories.sourceWriteAccess") {
        return { writable: host.grants.some((grant) => grant.holder === DEPENDENCIES_HOLDER && grant.permission === "read") }
      }
      return host.run(call, args)
    }
    const ctx: Parameters<typeof functions.connectorManagement>[0] = {
      auth: { getUserIdentity: async () => ({ ...person("owner"), tokenIdentifier: "owner" }) },
      runQuery: (ref, ...args) => query(String(ref), args[0]) as Promise<FunctionReturnType<typeof ref>>,
      runAction: (ref, ...args) => action(String(ref), args[0]) as Promise<FunctionReturnType<typeof ref>>,
      runMutation: (ref, ...args) => old.runMutation(ref, args[0]) as Promise<FunctionReturnType<typeof ref>>,
    }
    const service = functions.connectorManagement(ctx)
    const revision = async (query: typeof install | typeof uninstall) =>
      (await Effect.runPromise(Effect.gen(() => service.index(query)))).revision
    const submit = (request: Parameters<typeof service.change>[0]) =>
      Effect.runPromise(Effect.result(Effect.gen(() => service.change(request))))
    const availability = functions.installAvailability as typeof functions.installAvailability & {
      _handler(ctx: Parameters<typeof functions.connectorManagement>[0], args: {}): Promise<{ available: boolean }>
    }
    return { state, revision, submit, available: () => availability._handler(ctx, {}) }
  }

  function existingGrants() {
    return ["read", "write-source"].map((permission) => ({
      holder: DEPENDENCIES_HOLDER, resourceType: "repository", instance: REPOSITORY.id, immutableId: REPOSITORY.immutableId, permission,
    }))
  }

  test("availability cannot supply a missing grant, and an installation and its inverse never replace any grant", async () => {
    const add = managed()
    expect(await add.available()).toMatchObject({ available: false })
    expect(host.grants).toEqual([])
    expect(host.calls.some((call) => call.function.endsWith(".allow"))).toBe(false)
    host.grants = existingGrants()
    expect(await add.available()).toEqual({ available: true })
    const revision = await add.revision(install)
    expect(await add.submit({ ...install, package: jira.name, requested, revision })).toEqual(Result.succeed("accepted"))
    expect(db.rows).toMatchObject([{ package: jira.name, requested, addedBy: "account-alex" }])
    expect(JSON.stringify(db.rows)).not.toContain(TOKEN)
    expect(host.calls.find((call) => call.function.endsWith(".archiveLink"))?.args).toMatchObject({
      ref: add.state.head, pin: { repositoryImmutableId: REPOSITORY.immutableId, ownerImmutableId: REPOSITORY.ownerImmutableId },
    })
    expect(host.file(INSTALLED_FILE)).toContain("identity: jiraIdentity")
    const remove = managed({ installed: true })
    expect(await remove.submit({ ...uninstall, mount, revision: await remove.revision(uninstall) })).toEqual(Result.succeed("accepted"))
    expect(host.file("package.json")).toBe(MANIFEST.trimEnd())
    expect(host.file(INSTALLED_FILE)).toBe(INSTALLED.trimEnd())
    expect(host.file(CONVEX_CONFIG_FILE)).toBe(CONFIG.trimEnd())
    expect(host.calls.filter((call) => call.function.endsWith(".commitSource"))).toHaveLength(2)
    expect(host.calls.some((call) => call.function.endsWith(".allow"))).toBe(false)
    expect(host.grants).toEqual(existingGrants())
    expect(db.rows).toHaveLength(1)
  })

  test("the approved revision never follows a branch conflict", async () => {
    host.grants = existingGrants()
    const add = managed()
    host.moveBeforeCommit = 1
    const revision = await add.revision(install)
    expect(await add.submit({ ...install, package: jira.name, requested, revision })).toEqual(Result.fail("refused"))
    expect(host.calls.filter((call) => call.function.endsWith(".commitSource"))).toHaveLength(1)
    expect(db.rows).toEqual([])
  })

  test("a different archive head is refused before any source write", async () => {
    host.grants = existingGrants()
    const add = managed()
    add.state.head = "0".repeat(40)
    const revision = await add.revision(install)
    expect(await add.submit({ ...install, package: jira.name, requested, revision })).toEqual(Result.fail("refused"))
    expect(host.calls.some((call) => call.function.endsWith(".commitSource"))).toBe(false)
  })

  test("a tracked lock requires exact preparation and current authority after it returns", async () => {
    host = new FakeGitHost({ ...TEMPLATE_FILES, "bun.lock": "old lock\n" })
    host.grants = existingGrants()
    const mode = { value: "changed" }
    const add = managed({ resolveBunLock: async ({ dispatch }) => {
      const artifacts = preparationArtifacts(TEMPLATE_FILES, jira)
      const manifest = mode.value === "changed" ? artifacts.manifest + "\n" : artifacts.manifest
      if (mode.value === "revoked") add.state.active = false
      return Result.succeed({ ...dispatch, ...artifacts, manifest, manifestSha256: await sha256(manifest),
        baseLockSha256: await sha256("old lock\n"), lockfile: "new lock\n" })
    } })
    const request = { ...install, package: jira.name, requested, revision: await add.revision(install) }
    expect(await add.submit(request)).toEqual(Result.fail("refused"))
    mode.value = "revoked"
    expect(await add.submit(request)).toEqual(Result.fail("refused"))
    expect(host.calls.some((call) => call.function.endsWith(".commitSource"))).toBe(false)
    add.state.active = true
    mode.value = "valid"
    expect(await add.submit(request)).toEqual(Result.succeed("accepted"))
    expect(host.file("bun.lock")).toBe("new lock")
    const remove = managed({ installed: true, resolveBunLock: async () => Result.fail("add only") })
    expect(await remove.submit({ ...uninstall, mount, revision: await remove.revision(uninstall) })).toEqual(Result.fail("refused"))
    expect(host.calls.filter((call) => call.function.endsWith(".commitSource"))).toHaveLength(1)
  })
})

describe("the additions", () => {
  test("each reads deploying until the running server was built with its version, and members read them too", async () => {
    await add("jive-connector-jira")
    const read = (dependencies: Record<string, string>, identity: Record<string, unknown> = person("member")) => (functionsFor(dependencies).additions as any)._handler(ctxFor(identity), {})
    expect((await read({})).additions).toMatchObject([{ package: "jive-connector-jira", deployed: false }])
    expect((await read({ "jive-connector-jira": "0.1.1" })).additions).toMatchObject([{ deployed: true }])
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

  test("a workflow package's name becomes the identifier installed.ts imports its workflows as", () => {
    expect(identifierOf({ name: "jive-agentic-workflow-skill-refinement", prefix: workflowKind.prefix })).toBe("skillRefinement")
  })

  test("the names an organization's installed.ts and convex.config.ts bind, as the template writes them", () => {
    expect(boundNamesOf({ source: INSTALLED, file: INSTALLED_FILE })).toEqual(Result.succeed(["githubGitHost", "githubIdentity", "InstalledConnector", "workflowNames", "connectors"]))
    expect(boundNamesOf({ source: CONFIG, file: CONVEX_CONFIG_FILE })).toEqual(Result.succeed(["defineApp", "workflowPlatform", "github", "connectorAppEnv", "installConnectors", "installWorkflows", "connectors", "workflowNames", "app"]))
  })

  test.each([
    { name: "every form of import on one line", source: `import a from "a"\nimport b, { c as d, type e } from "b"\nimport * as f from "f"\nimport type { g } from "g"\nimport type h from "h"\nimport "side-effect"\n`, names: ["a", "b", "d", "e", "f", "g", "h"] },
    { name: "declarations at the start of a line, and none inside a block or a re-export", source: `export const a = 1\nfunction b() {\n  const inner = 2\n}\nexport { c } from "./c"\nclass D {}\n`, names: ["a", "b", "D"] },
    { name: "no import inside a comment", source: `/**\n * import x from "y"\n */\nimport z from "z"\n`, names: ["z"] },
  ])("binds $name", ({ source, names }) => {
    expect(boundNamesOf({ source, file: "f.ts" })).toEqual(Result.succeed(names))
  })

  test("an import over several lines is refused rather than guessed", () => {
    expect(boundNamesOf({ source: `import {\n  a,\n} from "a"\n`, file: "f.ts" })).toEqual(Result.fail("f.ts has an import this can't read, one per line as the template writes them: import {"))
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
