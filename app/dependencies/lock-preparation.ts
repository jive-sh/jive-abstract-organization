import { Option, Predicate, Schema } from "effect"
import { kindNamed, type SourceFiles } from "./kinds"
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


const oid = /^[0-9a-f]{40}$/
const hash = /^[0-9a-f]{64}$/
const version = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function isLockDispatch(value: Record<string, unknown>): value is Record<string, unknown> & LockDispatch {
  return typeof value["package"] === "string" && value["package"].length <= 214 &&
    /^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value["package"]) &&
    typeof value["version"] === "string" && value["version"].length <= 128 && version.test(value["version"]) &&
    typeof value["expectedHead"] === "string" && oid.test(value["expectedHead"])
}

const textUpTo = (limit: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(limit))
const Sha256 = Schema.String.check(Schema.isPattern(hash))

/** What the shared pipeline answers for a dispatch: the lockfile, and what it was made from. */
const LockAnswer = Schema.Struct({
  package: Schema.String,
  version: Schema.String,
  expectedHead: Schema.String,
  /** `package.json` with the package pinned, which the lockfile was resolved from. */
  manifest: textUpTo(ARTIFACT_LIMIT),
  /** The other files that install the package, as the pipeline edited them. The lockfile doesn't depend on them, so a pipeline may leave them out. */
  config: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, textUpTo(ARTIFACT_LIMIT))),
  /** The package's `jive` block as the pipeline read it from npm: the SHA-256 of its `canonicalJson`. A pipeline that sends the edited files needn't. */
  jiveSha256: Schema.OptionFromOptionalKey(Sha256),
  manifestSha256: Sha256,
  baseLockSha256: Sha256,
  lockfile: textUpTo(LOCK_LIMIT),
})
export type LockAnswer = typeof LockAnswer.Type
/** The answer as it is sent and stored. */
export type LockResult = typeof LockAnswer.Encoded

const decodeLockAnswer = Schema.decodeUnknownOption(LockAnswer, { onExcessProperty: "error" })

/** The answer `value` is, none when a field is missing, wrong, too large or not one of these. */
export const lockAnswerOf = (value: Readonly<Record<string, unknown>>): Option.Option<LockAnswer> =>
  Option.filter(decodeLockAnswer(value), (answer) => {
    const paths = Option.match(Option.fromUndefinedOr(kindNamed(answer.package)), { onNone: () => [], onSome: (kind) => kind.files })
    const editsThoseOnly = Option.match(answer.config, {
      onNone: () => true,
      onSome: (config) => Object.keys(config).length === paths.length && paths.every((path) => Object.hasOwn(config, path)),
    })
    const edited = Option.match(answer.config, { onNone: () => [], onSome: (config: SourceFiles) => Object.values(config) })
    const size = [answer.manifest, ...edited].reduce((total, text) => total + utf8.encode(text).length, 0)
    const lockSize = utf8.encode(answer.lockfile).length
    return isLockDispatch(value) && editsThoseOnly && size <= ARTIFACT_LIMIT && lockSize <= LOCK_LIMIT && size + lockSize <= TOTAL_LIMIT
  })

export const isLockResult = (value: Record<string, unknown>): value is Record<string, unknown> & LockResult => Option.isSome(lockAnswerOf(value))

/**
 * `value` as JSON with every object's keys in order, so that two readings of one value are the same text whatever order
 * npm gave its keys in; empty for no value. The shared pipeline has the same function.
 */
export const canonicalJson = (value: unknown): string =>
  Option.getOrElse(
    Option.fromUndefinedOr<string | undefined>(JSON.stringify(value, (_key, part: unknown) =>
      Predicate.isObject(part) ? Object.fromEntries(Object.entries(part).sort(([left], [right]) => (left < right ? -1 : 1))) : part)),
    () => "",
  )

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
