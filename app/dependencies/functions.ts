import type { RepositoryAccounts } from "../connectors/repository-accounts"
import { actionGeneric, defineTable, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, makeFunctionReference, queryGeneric, type FunctionReference } from "convex/server"
import { v } from "convex/values"
import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { Effect, Result } from "effect"
import type { ConnectorOperator } from "./connector-authority"
import { connectorOperator } from "./connector-operator"
import { ConnectorManagement, type ConnectorManagementOptions } from "./connector-management"
import type { ConnectorCommit, IConnectorManagement } from "./connector-management-contract"
import { withoutConnector } from "./connector-management-removal"
import { isLockDispatch, isLockResult, matchesLockRun, sha256, type LockDispatch, type LockResult } from "./lock-preparation"
import { connectorKind, kindNamed, type DependencyKind, type PublishedPackage } from "./kinds"
import { HttpPackageCatalog, JIVE_PACKAGE_INDEX_URL, NPM_REGISTRY_URL, type PackageCatalog } from "./package-catalog"
import { personOf } from "./person"
import { readSourceArchive } from "./source-archive"
import { withDependency } from "./source-edits"
import { sourceRepositoryOf, type SourceRepository } from "./source-repository"
import { withoutReplacedWriters, type ReplacingConnector } from "./writers"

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

const addition = v.object({
  package: v.string(),
  kind: v.union(v.literal("connector"), v.literal("workflow")),
  version: v.string(),
  commit: v.string(),
  repository: v.string(),
  addedBy: v.string(),
  addedAt: v.number(),
  // Proposal: retain the owner's selection as private intent only. It cannot enable a resource or confer a grant.
  requested: v.optional(v.array(v.object({ provider: v.string(), resourceType: v.string() }))),
})

export const dependencyTables = {
  dependencyLockRuns: defineTable({
    runId: v.string(), source: lockSource, dispatch: v.object(lockDispatchFields), expiresAt: v.number(), result: v.optional(lockResult),
  }).index("by_run", ["runId"]),
  dependencyAdditions: defineTable(addition.fields).index("by_package", ["package"]),
}

const answer = v.union(
  v.object({ status: v.literal("committed"), package: v.string(), version: v.string(), commit: v.string(), repository: v.string() }),
  /** The organization has no connection of a git host connector, so nothing can commit for it yet. */
  v.object({ status: v.literal("needsGitHost"), reason: v.string() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
)
type Answer = typeof answer.type
type Prepared = { readonly status: "prepared"; readonly repository: string; readonly head: string; readonly runId: string }
type CommitResult = Answer | Prepared | "conflict"

/** One of a git host connector's connections, as a call to it names it. */
interface GitHostConnection {
  readonly mount: string
  readonly connection: string
}

/**
 * What this module calls on a connector whose connections provide git-host repositories (jive-connector-github's): the
 * connection functions every connector has, and the repository operations of `jive-abstract-resource-provider-git-host`.
 */
interface GitHostComponent {
  readonly connection: {
    readonly types: FunctionReference<"query", "internal", Record<string, never>, ReadonlyArray<{ provider: string; type: string }>>
    readonly forOrganization: FunctionReference<"query", "internal", { organization: string }, ReadonlyArray<{ connection: string }>>
    readonly allow: FunctionReference<"mutation", "internal", { connection: string; organization: string; holder: string; grants: Array<{ resourceType: string; instance: string; permission: string; immutableId?: string }> }, null>
  }
  readonly repositories: {
    readonly sourceWriteAccess?: FunctionReference<"action", "internal", {
      connection: string; caller: { holder: string; organization: string }; id: string
      repositoryImmutableId: string; ownerImmutableId: string
    }, { writable: boolean } | { status: "refused"; reason: string }>
    readonly dispatchLockPreparation?: FunctionReference<"action", "internal", {
      connection: string; caller: { holder: string; organization: string }; id: string
      repositoryImmutableId: string; ownerImmutableId: string; branch: string
    } & LockDispatch, { status: "dispatched"; runId: string } | { status: "conflict" | "missing" } | { status: "refused"; reason: string }>

    readonly archiveLink: FunctionReference<"action", "internal", { connection: string; caller: { holder: string; organization: string }; id: string; ref: string
      pin?: { repositoryImmutableId: string; ownerImmutableId: string } },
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
 * the one `installConnectors` mounts; the git host connectors among them are found by the provider they declare, and a
 * connector that replaces another (`movesFrom`) is used instead of it when both can write to the repository.
 * `components` is the app's `components`. `dependencies` is what the running server was built with (its own
 * `package.json`'s `dependencies`), which tells a deployed addition from one still deploying. `module` is the app
 * module these are exported from (`dependencies`), for the internal record.
 */
export const dependencyFunctions = (input: {
  readonly organization: string
  readonly connectors: ReadonlyArray<ReplacingConnector>
  readonly components: Readonly<Record<string, object>>
  readonly dependencies: Readonly<Record<string, string>>
  readonly module: string
  /** Tests give fakes; unset, Jive's public index and npm. */
  readonly catalog?: PackageCatalog
  /** Dispatches a preparation run and awaits its verified result. Unset, tracked-lock Add stays disabled. */
  readonly repositoryAccounts?: RepositoryAccounts
  readonly checkWriteAccess?: boolean
  readonly trackedLockAdd?: boolean
  readonly sourceHead?: (repository: SourceRepository) => Promise<string | null>
  readonly installBlocked?: string
  /** Proposal. Only the tenant can supply current membership, provider offers and existing grants. */
  readonly management?: ConnectorManagementOptions
  /** Mount the managed CLI actions with the issuer and only the read side of the repository registry. */
  readonly operator?: ConnectorOperator
  readonly resolveBunLock?: (input: {
    readonly dispatch: LockDispatch
    readonly source: SourceRepository
  }) => Promise<Result.Result<LockResult, string>>
}) => {
  const { organization } = input
  const trackedLockAdd = () => input.trackedLockAdd === true || process.env["JIVE_TRACKED_LOCK_ADD"] === "enabled"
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

  async function pinnedGit(ctx: Parameters<RepositoryAccounts["resolve"]>[0] & {
    runQuery: (reference: any, args: any) => Promise<any>
    runAction: (reference: any, args: any) => Promise<any>
  }, repository: SourceRepository) {
    const connections = await gitHostConnections(ctx)
    const accounts = input.repositoryAccounts
    if (accounts === undefined) return withoutReplacedWriters({ writers: connections, connectors: input.connectors })
    const writers = (await Promise.all([...new Set(connections.map(({ mount }) => mount))].map(async (mount) => {
      const connection = await accounts.resolve(ctx, mount, { id: repository.immutableId, name: repository.id })
      if (connection === null) return []
      if (!input.checkWriteAccess) return [{ mount, connection }]
      const component = componentOf(mount)!
      const probe = component.repositories.sourceWriteAccess
      if (probe === undefined) return []
      const holder = `${DEPENDENCIES_HOLDER}:access:${crypto.randomUUID()}`
      const grant = { connection, organization, holder }
      try {
        await ctx.runMutation(component.connection.allow, {
          ...grant,
          grants: [{ resourceType: "repository", instance: repository.id, permission: "read", immutableId: repository.immutableId }],
        })
        const access = await ctx.runAction(probe, {
          connection, caller: { organization, holder }, id: repository.id,
          repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
        })
        return access.writable === true ? [{ mount, connection }] : []
      } catch {
        return []
      } finally {
        await ctx.runMutation(component.connection.allow, { ...grant, grants: [] }).catch(() => {})
      }
    }))).flat()
    return withoutReplacedWriters({ writers, connectors: input.connectors })
  }

  const needsWriter = (repository: string) => ({ status: "needsGitHost" as const, reason: `Needs a git-host account that can write to ${repository}` })
  const grantCommit = (ctx: Parameters<RepositoryAccounts["resolve"]>[0], git: GitHostConnection, repository: SourceRepository) => {
    const pin = { instance: repository.id, resourceType: "repository", immutableId: repository.immutableId }
    return ctx.runMutation(componentOf(git.mount)!.connection.allow, {
      connection: git.connection, organization, holder: DEPENDENCIES_HOLDER,
      grants: [{ ...pin, permission: "read" }, { ...pin, permission: "write-source" }],
    })
  }

  /** One commit of the package on the branch as it is now: `conflict` when the branch moved since the archive was read. */
  const commitOnce = async (ctx: any, args: {
    readonly git: GitHostConnection
    readonly repository: SourceRepository
    readonly kind: DependencyKind
    readonly published: PublishedPackage
    readonly proof?: boolean
    readonly management?: ConnectorCommit
  }): Promise<CommitResult> => {
    const { git, repository, kind, published } = args
    const component = componentOf(git.mount)!
    const caller = { holder: DEPENDENCIES_HOLDER, organization }
    const expected = args.management?.access.head
    const pinnedRead = expected !== undefined || input.sourceHead !== undefined
    const head = input.sourceHead === undefined ? (expected ?? repository.branch) : await input.sourceHead(repository)
    if (head === null || (pinnedRead && !/^[0-9a-f]{40}$/.test(head)) || (expected !== undefined && expected !== head)) {
      return refused("Could not verify the repository’s deployment branch.")
    }
    const archiveArgs = {
      connection: git.connection, caller, id: repository.id, ref: head,
      ...(pinnedRead ? { pin: { repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId } } : {}),
    }
    const link = await ctx.runAction(component.repositories.archiveLink, archiveArgs)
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
    if (pinnedRead && snapshot.success.commit !== head) return refused("The archive does not match the verified deployment head.")
    const change = args.management?.change
    if (change?._tag === "Uninstall" && snapshot.success.paths.some((path) => LOCKFILES.includes(path))) {
      return refused("The signed lock preparation workflow only supports additions.")
    }
    const enabled = args.proof === true || trackedLockAdd()
    const lockfile = snapshot.success.paths.find((path) => LOCKFILES.includes(path) && (path !== BUN_LOCKFILE || (!enabled && input.resolveBunLock === undefined)))
    if (lockfile !== undefined) return refused(`${repository.id} commits ${lockfile}, which a commit of package.json alone would leave stale and its pipeline's frozen install would refuse`)
    const manifest = snapshot.success.files[MANIFEST_FILE]
    if (manifest === undefined) return refused(`${repository.id} has no ${MANIFEST_FILE}`)
    const edits = change?._tag === "Uninstall"
      ? withoutConnector({ manifest, files: snapshot.success.files, published, mount: change.mount })
      : Result.gen(function* () {
        const updated = yield* withDependency({ manifest, name: published.name, version: published.version })
        const config = yield* kind.install({ files: snapshot.success.files, published })
        return { manifest: updated, config }
      })
    if (Result.isFailure(edits)) return refused(edits.failure)
    const { manifest: updated, config } = edits.success
    const files: Record<string, string> = { ...config, [MANIFEST_FILE]: updated }
    const allowed = new Set([MANIFEST_FILE, ...kind.files])
    const outside = Object.keys(files).filter((path) => !allowed.has(path))
    if (outside.length > 0) return refused(`adding ${published.name} would change ${outside.join(", ")}, which it may not`)
    const oldLock = snapshot.success.files[BUN_LOCKFILE]
    if (args.proof === true && oldLock === undefined) return refused("The repository has no tracked Bun lockfile.")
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
        if (args.management && !await Effect.runPromise(args.management.recheck)) return refused("Connector access changed.")
        let result: LockResult
        let proofRunId: string | undefined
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
          proofRunId = sent.runId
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
              if (args.management) return refused("The organization workflow did not return a prepared lock.")
              if (input.sourceHead !== undefined) {
                const latest = await input.sourceHead(repository)
                if (latest !== null && latest !== dispatch.expectedHead) return "conflict"
                return refused("the organization workflow did not return a prepared lock")
              }
              const current = await ctx.runAction(component.repositories.archiveLink, archiveArgs)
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
            result.manifest !== updated || result.manifestSha256 !== await sha256(updated) ||
            result.baseLockSha256 !== await sha256(oldLock) ||
            Object.keys(result.config).length !== Object.keys(config).length ||
            Object.entries(config).some(([path, text]) => result.config[path] !== text)) {
          return refused("the prepared lockfile was generated from different inputs")
        }
        if (result.lockfile.trim() === "" || result.lockfile === oldLock) return refused("Bun returned no updated lockfile")
        if (args.proof === true && proofRunId !== undefined) {
          return { status: "prepared", repository: repository.id, head: dispatch.expectedHead, runId: proofRunId }
        }
        files[BUN_LOCKFILE] = result.lockfile
      } catch {
        return refused("Bun couldn't update the lockfile")
      }
    }
    if (args.proof === true) return refused("No signed lockfile preparation result was received.")
    if (args.management && !await Effect.runPromise(args.management.recheck)) return refused("Connector access changed.")
    const written = await ctx.runAction(component.repositories.commitSource, {
      connection: git.connection, caller, id: repository.id,
      repositoryImmutableId: repository.immutableId, ownerImmutableId: repository.ownerImmutableId,
      branch: repository.branch, expectedHead: snapshot.success.commit,
      title: `${change?._tag === "Uninstall" ? "Remove" : "Add"} ${published.name} ${published.version}`,
      files: Object.entries(files).map(([path, text]) => ({ path, contents: base64Of(text) })),
    })
    if (written.status === "conflict") return "conflict"
    if (written.status === "missing") return refused(`${repository.id} isn't the repository this server's deploy recorded, or it's gone`)
    if (written.status === "refused") return refused(written.reason)
    return { status: "committed", package: published.name, version: published.version, commit: written.commit, repository: repository.id }
  }

  // Both the mounted operator and callers embedding the service use the same guarded writer.
  const connectorManagement = (
    ctx: Pick<GenericActionCtx<GenericDataModel>, "auth" | "runQuery" | "runAction" | "runMutation">,
    management = input.management,
    releases: PackageCatalog = catalog(),
  ): IConnectorManagement =>
    new ConnectorManagement({ ...input, management }, {
      ctx, holder: DEPENDENCIES_HOLDER, catalog: releases,
      source: () => sourceRepositoryOf(process.env),
      installBlocked: () => !trackedLockAdd() && input.installBlocked !== undefined,
      async commit(management) {
        const { access, published, change } = management
        // Never call pinnedGit or grantCommit here. A conflict invalidates the selection, so there is no retry.
        const outcome = await commitOnce(ctx, {
          git: access.writer, repository: access.repository, kind: connectorKind, published, management,
        })
        if (outcome === "conflict" || outcome.status !== "committed" || !/^[0-9a-f]{40}$/.test(outcome.commit)) return false
        if (change._tag === "Install") {
          await ctx.runMutation(record, {
            package: outcome.package, kind: "connector", version: outcome.version, commit: outcome.commit,
            repository: outcome.repository, addedBy: access.account, addedAt: Date.now(),
            requested: change.requested.map(({ provider, resourceType }) => ({ provider, resourceType })),
          })
        }
        return true
      },
    })

  const actions = connectorOperator(input.operator ? { ...input, operator: input.operator } : undefined, connectorManagement)
  return {
    connectorManagement,
    connectorWriter: actions.connectorWriter,
    connectorIndex: actions.connectorIndex,
    changeConnector: actions.changeConnector,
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
        if (input.operator && kind === connectorKind) return refused("Choose connector resources through changeConnector.")
        const listed = await catalog().listed({ name: args.package, kind })
        if (Result.isFailure(listed)) return refused(listed.failure)
        if (!listed.success) return refused(`${args.package} isn't in Jive's public package index`)
        const repository = sourceRepositoryOf(process.env)
        if (Result.isFailure(repository)) return refused(repository.failure)
        const pinned = await pinnedGit(ctx, repository.success)
        if (pinned.length !== 1) return input.checkWriteAccess || pinned.length === 0 ? needsWriter(repository.success.id) : refused("Choose one GitHub account for this repository.")
        const git = pinned[0]!
        const published = await catalog().latest(args.package)
        if (Result.isFailure(published)) return refused(published.failure)
        await grantCommit(ctx, git, repository.success)
        for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
          const outcome = await commitOnce(ctx, { git, repository: repository.success, kind, published: published.success })
          if (outcome === "conflict") continue
          if (outcome.status === "prepared") return refused("Installation did not commit.")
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
    installAvailability: actionGeneric({
      args: {},
      handler: async (ctx) => {
        const person = personOf(await ctx.auth.getUserIdentity(), organization)
        if (person?.role !== "owner") return { available: false, reason: "Owners only" }
        const repository = sourceRepositoryOf(process.env)
        if (Result.isFailure(repository)) return { available: false, reason: "The organization’s deployment repository is unavailable." }
        // resolve seeds pins and pinnedGit may create grants. Neither is a read-only availability check.
        if (input.operator) {
          if (!await actions.available(ctx)) return { available: false, reason: needsWriter(repository.success.id).reason }
        } else if (input.management) {
          const service = connectorManagement(ctx)
          const index = await Effect.runPromise(Effect.result(Effect.gen(() => service.index({ _tag: "Install", name: organization }))))
          if (Result.isFailure(index)) return { available: false, reason: needsWriter(repository.success.id).reason }
        } else {
          if (input.repositoryAccounts || input.checkWriteAccess) return { available: false, reason: needsWriter(repository.success.id).reason }
          const writers = withoutReplacedWriters({ writers: await gitHostConnections(ctx), connectors: input.connectors })
          if (writers.length !== 1) return { available: false, reason: needsWriter(repository.success.id).reason }
        }
        const blocked = trackedLockAdd() ? undefined : input.installBlocked
        return blocked === undefined ? { available: true } : { available: false, reason: blocked }
      },
    }),
    /** Internal live proof: accepts the real signed preparation result without writing a source commit. */
    proveLockPreparation: internalActionGeneric({
      args: { package: v.string() },
      handler: async (ctx, args) => {
        const repository = sourceRepositoryOf(process.env)
        if (Result.isFailure(repository)) return refused(repository.failure)
        const kind = kindNamed(args.package)
        if (kind === undefined) return refused("The package is not indexed.")
        const listed = await catalog().listed({ name: args.package, kind })
        if (Result.isFailure(listed) || !listed.success) return refused("The package is not indexed.")
        const published = await catalog().latest(args.package)
        if (Result.isFailure(published)) return refused(published.failure)
        const pinned = await pinnedGit(ctx, repository.success)
        if (pinned.length !== 1) return needsWriter(repository.success.id)
        const git = pinned[0]!
        await grantCommit(ctx, git, repository.success)
        const result = await commitOnce(ctx, { git, repository: repository.success, kind, published: published.success, proof: true })
        return result === "conflict" ? refused("The source branch changed during preparation.") : result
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
          additions: rows.map(({ _id, _creationTime, requested: _privateIntent, ...row }) => ({ ...row, deployed: input.dependencies[row.package] === row.version })),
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
