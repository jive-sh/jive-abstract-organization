import type { RepositoryAccounts } from "../connectors/repository-accounts"
import { actionGeneric, defineTable, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, queryGeneric, type FunctionReference } from "convex/server"
import { v } from "convex/values"
import { Result } from "effect"
import { isLockDispatch, isLockResult, matchesLockRun, sha256, type LockDispatch, type LockResult } from "./lock-preparation"
import { kindNamed, type DependencyKind, type PublishedPackage } from "./kinds"
import { HttpPackageCatalog, JIVE_PACKAGE_INDEX_URL, NPM_REGISTRY_URL, type PackageCatalog } from "./package-catalog"
import { personOf } from "./person"
import { readSourceArchive } from "./source-archive"
import { withDependency } from "./source-edits"
import { sourceRepositoryOf, type SourceRepository } from "./source-repository"

/**
 * The holder whose grants the organization's server uses to commit to its own repository. It gets them at the moment an
 * owner adds a package, and only on that repository: read (for its archive) and write-source, both pinned to the
 * repository's GitHub id.
 */
export const DEPENDENCIES_HOLDER = "organization-server:dependencies"

/** The files a commit may touch, whatever a kind asks: the manifest and the template's install lists. */
const MANIFEST_FILE = "package.json"

/** Lockfiles: a repository that commits one would fail its frozen install on a commit that changes only package.json. */
const BUN_LOCKFILE = "bun.lock"
const LOCKFILES = [BUN_LOCKFILE, "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]

/** How many times a commit is tried when the branch moved between reading it and committing. */
const ATTEMPTS = 2

/** One package an owner added, and the commit that added it. Big text is never stored: these are names and ids. */
const lockDispatchFields = { package: v.string(), version: v.string(), expectedHead: v.string() }
const lockResult = v.object({ ...lockDispatchFields, manifest: v.string(), config: v.record(v.string(), v.string()), manifestSha256: v.string(), baseLockSha256: v.string(), lockfile: v.string() })
const lockSource = v.object({ id: v.string(), immutableId: v.string(), ownerImmutableId: v.string(), branch: v.string() })
const LOCK_WAIT_MS = 230_000

export const dependencyTables = {
  dependencyLockRuns: defineTable({
    runId: v.string(), source: lockSource, dispatch: v.object(lockDispatchFields), expiresAt: v.number(), result: v.optional(lockResult),
  }).index("by_run", ["runId"]),
  dependencyAdditions: defineTable({
    package: v.string(),
    kind: v.union(v.literal("connector"), v.literal("workflow")),
    version: v.string(),
    commit: v.string(),
    repository: v.string(),
    addedBy: v.string(),
    addedAt: v.number(),
  }).index("by_package", ["package"]),
}

const addition = v.object({ package: v.string(), kind: v.union(v.literal("connector"), v.literal("workflow")), version: v.string(), commit: v.string(), repository: v.string(), addedBy: v.string(), addedAt: v.number() })

const answer = v.union(
  v.object({ status: v.literal("committed"), package: v.string(), version: v.string(), commit: v.string(), repository: v.string() }),
  /** The organization has no connection of a git host connector, so nothing can commit for it yet. */
  v.object({ status: v.literal("needsGitHost"), reason: v.string() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
type Answer = typeof answer.type

/** One of a git host connector's connections, as a call to it names it. */
interface GitHostConnection {
  readonly mount: string
  readonly connection: string
}

/** What this module calls on a git host connector component (`jive-abstract-connector-git-host`'s contract). */
interface GitHostComponent {
  readonly connection: {
    readonly types: FunctionReference<"query", "internal", Record<string, never>, ReadonlyArray<{ provider: string; type: string }>>
    readonly forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<{ connection: string }>>
    readonly allow: FunctionReference<"mutation", "internal", { connection: string; organization: string; holder: string; grants: Array<{ resourceType: string; instance: string; permission: string; immutableId?: string }> }, null>
  }
  readonly repositories: {
    readonly dispatchLockPreparation?: FunctionReference<"action", "internal", {
      connection: string; caller: { holder: string; organization: string }; id: string
      repositoryImmutableId: string; ownerImmutableId: string; branch: string
    } & LockDispatch, { status: "dispatched"; runId: string } | { status: "conflict" | "missing" } | { status: "refused"; reason: string }>

    readonly archiveLink: FunctionReference<"action", "internal", { connection: string; caller: { holder: string; organization: string }; id: string; ref: string },
      { status: "issued"; url: string; expiresAt: number | null } | { status: "missing" } | { status: "refused"; reason: string }>
    readonly commitSource: FunctionReference<"action", "internal", {
      connection: string; caller: { holder: string; organization: string }; id: string; repositoryImmutableId: string; ownerImmutableId: string
      branch: string; expectedHead: string; title: string; files: Array<{ path: string; contents: string }>
    }, { status: "committed"; commit: string } | { status: "conflict" } | { status: "missing" } | { status: "refused"; reason: string }>
  }
}

const base64Of = (text: string): string => {
  const bytes = new TextEncoder().encode(text)
  let binary = ""
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(binary)
}

const refused = (reason: string): Answer => ({ status: "refused", reason })

/**
 * The functions that add a connector or a workflow package to the organization: an owner names a package of Jive's
 * public index, and this server commits it to its own repository's deployed branch, through its own git host connector,
 * as one commit that pins the package's latest version in `package.json` and lists it where the template installs it.
 * The organization's pipeline then deploys that commit. The git host's token never leaves its connector: this server
 * holds only a grant on its own repository.
 *
 * `organization` is this organization's name on Jive. `connectors` is the organization's list of installed connectors,
 * the one `installConnectors` mounts; the git host connectors among them are found by the provider they declare.
 * `components` is the app's `components`. `dependencies` is what the running server was built with (its own
 * `package.json`'s `dependencies`), which tells a deployed addition from one still deploying. `module` is the app
 * module these are exported from (`dependencies`), for the internal record.
 */
export const dependencyFunctions = (input: {
  readonly organization: string
  readonly connectors: ReadonlyArray<{ readonly mount: string }>
  readonly components: Readonly<Record<string, object>>
  readonly dependencies: Readonly<Record<string, string>>
  readonly module: string
  /** Tests give fakes; unset, Jive's public index and npm. */
  readonly catalog?: PackageCatalog
  /** Dispatches a preparation run and awaits its verified result. Unset, tracked-lock Add stays disabled. */
  readonly repositoryAccounts?: RepositoryAccounts
  readonly trackedLockAdd?: boolean
  readonly resolveBunLock?: (input: {
    readonly dispatch: LockDispatch
    readonly source: SourceRepository
  }) => Promise<Result.Result<LockResult, string>>
}) => {
  const { organization } = input
  const record = makeFunctionReference<"mutation", typeof addition.type, null>(`${input.module}:recordAddition`)
  const bindLockRun = makeFunctionReference<"mutation", { runId: string; source: SourceRepository; dispatch: LockDispatch; expiresAt: number }>(`${input.module}:bindLockRun`)
  const readLockRun = makeFunctionReference<"query", { runId: string }, LockResult | null>(`${input.module}:readLockRun`)
  const clearLockRun = makeFunctionReference<"mutation", { runId: string }>(`${input.module}:clearLockRun`)
  const lookupRun = (ctx: any, runId: string) => ctx.db.query("dependencyLockRuns").withIndex("by_run", (q: any) => q.eq("runId", runId)).unique()
  const catalog = (): PackageCatalog => input.catalog ?? new HttpPackageCatalog({
    index: process.env["JIVE_PACKAGE_INDEX_URL"] ?? JIVE_PACKAGE_INDEX_URL,
    registry: process.env["NPM_REGISTRY_URL"] ?? NPM_REGISTRY_URL,
  })
  // Convex types `componentsGeneric()` loosely; each git host mount is a connector component of the git-host contract.
  const componentOf = (mount: string) => input.components[mount] as GitHostComponent | undefined

  /** Every connection of every installed connector that provides git-host repositories. */
  const gitHostConnections = async (ctx: { runQuery: (reference: any, args: any) => Promise<any> }): Promise<ReadonlyArray<GitHostConnection>> => {
    const found: Array<GitHostConnection> = []
    for (const { mount } of input.connectors) {
      const component = componentOf(mount)
      if (component?.connection === undefined) continue
      const types: ReadonlyArray<{ provider: string; type: string }> = await ctx.runQuery(component.connection.types, {})
      if (!types.some((type) => type.provider === "git-host" && type.type === "repository")) continue
      const connections: ReadonlyArray<{ connection: string }> = await ctx.runQuery(component.connection.forOrganization, { organization })
      for (const { connection } of connections) found.push({ mount, connection })
    }
    return found
  }

  /** One commit of the package on the branch as it is now: `conflict` when the branch moved since the archive was read. */
  const commitOnce = async (ctx: any, args: {
    readonly git: GitHostConnection
    readonly repository: SourceRepository
    readonly kind: DependencyKind
    readonly published: PublishedPackage
  }): Promise<Answer | "conflict"> => {
    const { git, repository, kind, published } = args
    const component = componentOf(git.mount)!
    const caller = { holder: DEPENDENCIES_HOLDER, organization }
    const link = await ctx.runAction(component.repositories.archiveLink, { connection: git.connection, caller, id: repository.id, ref: repository.branch })
    if (link.status !== "issued") return refused(link.status === "refused" ? link.reason : `${repository.id} has no ${repository.branch} branch the connection can read`)
    let archive: Uint8Array
    try {
      const response = await fetch(link.url, { signal: AbortSignal.timeout(30_000) })
      if (!response.ok) return refused(`the git host answered HTTP ${response.status} for ${repository.id}'s archive`)
      archive = new Uint8Array(await response.arrayBuffer())
    } catch {
      return refused(`the git host didn't send ${repository.id}'s archive`)
    }
    const snapshot = readSourceArchive({ archive, wanted: [MANIFEST_FILE, BUN_LOCKFILE, ...kind.files] })
    if (Result.isFailure(snapshot)) return refused(snapshot.failure)
    const enabled = process.env["JIVE_TRACKED_LOCK_ADD"] === "enabled" || input.trackedLockAdd === true
    const lockfile = snapshot.success.paths.find((path) => LOCKFILES.includes(path) && (path !== BUN_LOCKFILE || (!enabled && input.resolveBunLock === undefined)))
    if (lockfile !== undefined) return refused(`${repository.id} commits ${lockfile}, which a commit of package.json alone would leave stale and its pipeline's frozen install would refuse`)
    const manifest = snapshot.success.files[MANIFEST_FILE]
    if (manifest === undefined) return refused(`${repository.id} has no ${MANIFEST_FILE}`)
    const pinned = withDependency({ manifest, name: published.name, version: published.version })
    if (Result.isFailure(pinned)) return refused(pinned.failure)
    const installed = kind.install({ files: snapshot.success.files, published })
    if (Result.isFailure(installed)) return refused(installed.failure)
    const files: Record<string, string> = { ...installed.success, [MANIFEST_FILE]: pinned.success }
    const allowed = new Set([MANIFEST_FILE, ...kind.files])
    const outside = Object.keys(files).filter((path) => !allowed.has(path))
    if (outside.length > 0) return refused(`adding ${published.name} would change ${outside.join(", ")}, which it may not`)
    const oldLock = snapshot.success.files[BUN_LOCKFILE]
    if (oldLock !== undefined) {
      // This seam accepts only two files. Refuse layouts whose resolver also needs project files or configuration.
      const previous = JSON.parse(manifest)
      if (previous.workspaces !== undefined || previous.patchedDependencies !== undefined ||
          snapshot.success.paths.some((path) => path === "bunfig.toml" || path === ".npmrc")) {
        return refused("updating bun.lock for this project requires its workspace, patches or install configuration")
      }
      try {
        const dispatch = { package: published.name, version: published.version, expectedHead: snapshot.success.commit }
        if (!isLockDispatch(dispatch)) return refused("the package or version cannot be dispatched for lock preparation")
        let result: LockResult
        if (input.resolveBunLock !== undefined) {
          const resolved = await input.resolveBunLock({ dispatch, source: repository })
          if (Result.isFailure(resolved)) return refused(resolved.failure)
          result = resolved.success
        } else {
          const dispatchAction = component.repositories.dispatchLockPreparation
          if (dispatchAction === undefined) return refused("the git host cannot dispatch lock preparation")
          const sent = await ctx.runAction(dispatchAction, {
            ...dispatch, connection: git.connection, caller, id: repository.id, branch: repository.branch,
            repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
          })
          if (sent.status === "conflict") return "conflict"
          if (sent.status !== "dispatched") return refused("the organization workflow could not be dispatched")
          const expiresAt = Date.now() + LOCK_WAIT_MS
          await ctx.runMutation(bindLockRun, { runId: sent.runId, source: repository, dispatch, expiresAt })
          try {
            let received: LockResult | null = null
            while (received === null && Date.now() < expiresAt) {
              received = await ctx.runQuery(readLockRun, { runId: sent.runId })
              if (received === null) await new Promise((resolve) => setTimeout(resolve, 2000))
            }
            if (received === null) {
              // A branch can advance after the connector's dispatch preflight. Only a fresh archive proves a retry is safe.
              const current = await ctx.runAction(component.repositories.archiveLink, {
                connection: git.connection, caller, id: repository.id, ref: repository.branch,
              })
              if (current.status === "issued") {
                const response = await fetch(current.url, { signal: AbortSignal.timeout(10_000) })
                if (response.ok) {
                  const latest = readSourceArchive({ archive: new Uint8Array(await response.arrayBuffer()), wanted: [] })
                  if (Result.isSuccess(latest) && latest.success.commit !== dispatch.expectedHead) return "conflict"
                }
              }
              return refused("the organization workflow did not return a prepared lock")
            }
            result = received
          } finally {
            await ctx.runMutation(clearLockRun, { runId: sent.runId })
          }
        }
        if (!isLockResult(result) || result.package !== dispatch.package || result.version !== dispatch.version || result.expectedHead !== dispatch.expectedHead ||
            result.manifest !== pinned.success || result.manifestSha256 !== await sha256(pinned.success) ||
            result.baseLockSha256 !== await sha256(oldLock) ||
            Object.keys(result.config).length !== Object.keys(installed.success).length ||
            Object.entries(installed.success).some(([path, text]) => result.config[path] !== text)) {
          return refused("the prepared lockfile was generated from different inputs")
        }
        if (result.lockfile.trim() === "" || result.lockfile === oldLock) return refused("Bun returned no updated lockfile")
        files[BUN_LOCKFILE] = result.lockfile
      } catch {
        return refused("Bun couldn't update the lockfile")
      }
    }
    const written = await ctx.runAction(component.repositories.commitSource, {
      connection: git.connection, caller, id: repository.id,
      repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
      branch: repository.branch, expectedHead: snapshot.success.commit,
      title: `Add ${published.name} ${published.version}`,
      files: Object.entries(files).map(([path, text]) => ({ path, contents: base64Of(text) })),
    })
    if (written.status === "conflict") return "conflict"
    if (written.status === "missing") return refused(`${repository.id} isn't the repository this server's deploy recorded, or it's gone`)
    if (written.status === "refused") return refused(written.reason)
    return { status: "committed", package: published.name, version: published.version, commit: written.commit, repository: repository.id }
  }

  return {
    /**
     * Adds a package of Jive's public index to the organization (an owner only): commits it, pinned at npm's latest
     * version, to the organization's own repository, which the organization's pipeline then deploys. Answers the
     * commit, or why nothing was committed.
     */
    add: actionGeneric({
      args: { package: v.string() },
      returns: answer,
      handler: async (ctx, args): Promise<Answer> => {
        const person = personOf(await ctx.auth.getUserIdentity(), organization)
        if (person === null || person.role !== "owner") return refused("Only an owner of the organization adds a connector or a workflow.")
        const kind = kindNamed(args.package)
        if (kind === undefined) return refused(`${args.package} is neither a connector nor a workflow package`)
        const listed = await catalog().listed({ name: args.package, kind })
        if (Result.isFailure(listed)) return refused(listed.failure)
        if (!listed.success) return refused(`${args.package} isn't in Jive's public package index`)
        const repository = sourceRepositoryOf(process.env)
        if (Result.isFailure(repository)) return refused(repository.failure)
        const connections = await gitHostConnections(ctx)
        if (connections.length === 0) return { status: "needsGitHost", reason: `the organization has no git host connection to commit to ${repository.success.id} with` }
        const accounts = input.repositoryAccounts
        const repositoryId = { id: repository.success.immutableId, name: repository.success.id }
        const pinned = accounts === undefined ? connections : (await Promise.all(
          [...new Set(connections.map(({ mount }) => mount))].map(async (mount) => {
            const connection = await accounts.resolve(ctx, mount, repositoryId)
            return connection === null ? [] : [{ mount, connection }]
          }),
        )).flat()
        if (pinned.length !== 1) return refused("Choose one GitHub account for this repository.")
        const git = pinned[0]!
        const published = await catalog().latest(args.package)
        if (Result.isFailure(published)) return refused(published.failure)
        const pin = { instance: repository.success.id, resourceType: "repository", immutableId: repository.success.immutableId }
        await ctx.runMutation(componentOf(git.mount)!.connection.allow, {
          connection: git.connection, organization, holder: DEPENDENCIES_HOLDER,
          grants: [{ ...pin, permission: "read" }, { ...pin, permission: "write-source" }],
        })
        for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
          const outcome = await commitOnce(ctx, { git, repository: repository.success, kind, published: published.success })
          if (outcome === "conflict") continue
          if (outcome.status === "committed") {
            await ctx.runMutation(record, {
              package: outcome.package, kind: kind.indexKind, version: outcome.version, commit: outcome.commit,
              repository: outcome.repository, addedBy: person.account, addedAt: Date.now(),
            })
          }
          return outcome
        }
        return refused(`${repository.success.id}'s ${repository.success.branch} kept moving while ${args.package} was being added; try again`)
      },
    }),
    /**
     * The packages owners added, newest first, each marked deployed once the running server was built with that
     * version (`dependencies`), and deploying until then. A member of the organization may read it.
     */
    additions: queryGeneric({
      args: {},
      handler: async (ctx) => {
        const person = personOf(await ctx.auth.getUserIdentity(), organization)
        if (person === null) return { status: "refused" as const, reason: "Only a member of the organization reads its additions." }
        const rows = await ctx.db.query("dependencyAdditions").order("desc").take(50)
        return {
          status: "read" as const,
          additions: rows.map(({ _id, _creationTime, ...row }: any) => ({ ...row, deployed: input.dependencies[row.package] === row.version })),
        }
      },
    }),
    bindLockRun: internalMutationGeneric({
      args: { runId: v.string(), source: lockSource, dispatch: v.object(lockDispatchFields), expiresAt: v.number() },
      handler: async (ctx, run) => {
        if (await lookupRun(ctx, run.runId) !== null) throw new Error("Run already bound")
        await ctx.db.insert("dependencyLockRuns", run)
        await ctx.scheduler.runAt(run.expiresAt, clearLockRun, { runId: run.runId })
      },
    }),
    readLockRun: internalQueryGeneric({
      args: { runId: v.string() },
      handler: async (ctx, { runId }) => {
        const row = await lookupRun(ctx, runId)
        return row?.result ?? null
      },
    }),
    clearLockRun: internalMutationGeneric({
      args: { runId: v.string() },
      handler: async (ctx, { runId }) => {
        const row = await lookupRun(ctx, runId)
        if (row !== null) await ctx.db.delete(row._id)
      },
    }),
    acceptLockResult: internalMutationGeneric({
      args: { claims: v.record(v.string(), v.string()), result: lockResult },
      handler: async (ctx, { claims, result }) => {
        if (!isLockResult(result) || !/^\d+$/.test(claims.run_id ?? "")) return { status: "refused" }
        const row = await lookupRun(ctx, claims.run_id!)
        if (row === null) return { status: "unbound" }
        if (row.expiresAt <= Date.now() || row.result !== undefined || !matchesLockRun(row, claims, result)) return { status: "refused" }
        await ctx.db.patch(row._id, { result })
        return { status: "accepted" }
      },
    }),
    recordAddition: internalMutationGeneric({
      args: addition.fields,
      returns: v.null(),
      handler: async (ctx, args) => {
        await ctx.db.insert("dependencyAdditions", args)
        return null
      },
    }),
  }
}
