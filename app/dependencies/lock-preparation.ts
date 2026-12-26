import { kindNamed } from "./kinds"
import type { SourceRepository } from "./source-repository"

export const PREPARATION_WORKFLOW = "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main"
export const PREPARATION_CALLBACK = "/ci/dependencies/lock"
export const LOCK_LIMIT = 700_000
const ARTIFACT_LIMIT = 100_000
const TOTAL_LIMIT = 740_000
const utf8 = new TextEncoder()

export type LockDispatch = {
  readonly package: string
  readonly version: string
  readonly expectedHead: string
}

export interface LockRun {
  readonly source: SourceRepository
  readonly dispatch: LockDispatch
  readonly runId: string | null
}

export type LockResult = LockDispatch & {
  readonly manifest: string
  readonly config: Readonly<Record<string, string>>
  readonly manifestSha256: string
  readonly baseLockSha256: string
  readonly lockfile: string
}

const oid = /^[0-9a-f]{40}$/
const hash = /^[0-9a-f]{64}$/
const version = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function isLockDispatch(value: Record<string, unknown>): value is Record<string, unknown> & LockDispatch {
  return typeof value["package"] === "string" && value["package"].length <= 214 &&
    /^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value["package"]) &&
    typeof value["version"] === "string" && value["version"].length <= 128 && version.test(value["version"]) &&
    typeof value["expectedHead"] === "string" && oid.test(value["expectedHead"])
}

export function isLockResult(value: Record<string, unknown>): value is Record<string, unknown> & LockResult {
  if (Object.keys(value).length !== 8 || !isLockDispatch(value) ||
      typeof value["manifestSha256"] !== "string" || !hash.test(value["manifestSha256"]) ||
      typeof value["baseLockSha256"] !== "string" || !hash.test(value["baseLockSha256"]) ||
      typeof value["manifest"] !== "string" || value["manifest"].length === 0 || value["manifest"].length > ARTIFACT_LIMIT ||
      typeof value["lockfile"] !== "string" || value["lockfile"].length === 0 || value["lockfile"].length > LOCK_LIMIT ||
      typeof value["config"] !== "object" || value["config"] === null || Array.isArray(value["config"])) return false
  const kind = kindNamed(value.package)
  if (kind === undefined) return false
  const paths = kind.files
  const files = Object.entries(value["config"])
  if (files.length !== paths.length) return false
  let size = utf8.encode(value["manifest"]).length
  for (const [path, text] of files) {
    if (!paths.includes(path) || typeof text !== "string" || text.length === 0 || text.length > ARTIFACT_LIMIT) return false
    size += utf8.encode(text).length
  }
  const lockSize = utf8.encode(value["lockfile"]).length
  return size <= ARTIFACT_LIMIT && lockSize <= LOCK_LIMIT && size + lockSize <= TOTAL_LIMIT
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Authorizes a single already-bound run. The caller verifies the GitHub signature before supplying claims. */
export function matchesLockRun(run: LockRun, claims: Record<string, unknown>, result: LockResult): boolean {
  const { source, dispatch, runId } = run
  const ref = `refs/heads/${source.branch}`
  return runId !== null && claims["run_id"] === runId && claims["run_attempt"] === "1" &&
    claims["repository_id"] === source.immutableId && claims["repository_owner_id"] === source.ownerImmutableId &&
    typeof claims["repository"] === "string" && claims["repository"].toLowerCase() === source.id &&
    claims["workflow_ref"] === `${claims["repository"]}/.github/workflows/pipeline.yml@${ref}` &&
    claims["job_workflow_ref"] === PREPARATION_WORKFLOW && claims["ref"] === ref &&
    claims["event_name"] === "workflow_dispatch" && claims["runner_environment"] === "github-hosted" &&
    claims["sha"] === dispatch.expectedHead &&
    result.package === dispatch.package && result.version === dispatch.version && result.expectedHead === dispatch.expectedHead
}
