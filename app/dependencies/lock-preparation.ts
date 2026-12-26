import { Option, Predicate, Schema } from "effect";
import { findKind } from "./kinds";
import type { LockRun } from "./tables";

export const PREPARATION_WORKFLOW = "jive-sh/jive/.github/workflows/reusable-pipeline.yml@refs/heads/main";
export const PREPARATION_CALLBACK = "/ci/dependencies/lock";
const LOCK_LIMIT = 700_000;
const MANIFEST_LIMIT = 100_000;
const TOTAL_LIMIT = 740_000;

const matching = (pattern: RegExp) => Schema.String.check(Schema.isPattern(pattern));
const Sha256 = matching(/^[0-9a-f]{64}$/);
const bytesOf = (text: string): number => new TextEncoder().encode(text).length;
/** Text of at least a character and at most this many bytes. */
const textUpTo = (limit: number) => Schema.NonEmptyString.check(Schema.makeFilter((text) => bytesOf(text) <= limit));

/** The package, version and commit a lockfile is prepared for, as the git host dispatches them to the pipeline. */
const LockDispatch = Schema.Struct({
  package: matching(/^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/).check(Schema.isMaxLength(214)),
  version: matching(
    /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
  ).check(Schema.isMaxLength(128)),
  expectedHead: matching(/^[0-9a-f]{40}$/),
});
export type LockDispatch = typeof LockDispatch.Type;
export const isLockDispatch = Schema.is(LockDispatch);

/** What the shared pipeline answers for a dispatch: the lockfile, and what it was made from. */
const LockAnswer = Schema.Struct({
  ...LockDispatch.fields,
  /** `package.json` with the package pinned, which the lockfile was resolved from. */
  manifest: textUpTo(MANIFEST_LIMIT),
  /** The package's `jive` block as the pipeline read it from npm: the SHA-256 of its `canonicalJson`. */
  jiveSha256: Sha256,
  manifestSha256: Sha256,
  baseLockSha256: Sha256,
  lockfile: textUpTo(LOCK_LIMIT),
});
export type LockAnswer = typeof LockAnswer.Type;
const decodeLockAnswer = Schema.decodeUnknownOption(LockAnswer, { onExcessProperty: "error" });

/** The answer `value` is, or none when a field is missing, wrong, too large or not one of these. */
export const findLockAnswer = (value: unknown): Option.Option<LockAnswer> =>
  Option.filter(
    decodeLockAnswer(value),
    (answer) => Option.isSome(findKind(answer.package)) && bytesOf(answer.manifest) + bytesOf(answer.lockfile) <= TOTAL_LIMIT,
  );

/**
 * `value` as JSON with every object's keys in order, so that two readings of one value are the same text whatever order
 * npm gave its keys in; empty for no value. The shared pipeline has the same function.
 */
export const canonicalJson = (maybeValue: Option.Option<unknown>): string =>
  Option.match(maybeValue, {
    onNone: () => "",
    onSome: (value) =>
      JSON.stringify(value, (_key, part: unknown) =>
        Predicate.isObject(part) ? Object.fromEntries(Object.entries(part).toSorted(([left], [right]) => (left < right ? -1 : 1))) : part,
      ),
  });

/** Authorizes a single already-bound run. The caller verifies the GitHub signature before supplying claims. */
export const matchesLockRun = ({ source, dispatch, runId }: LockRun, claims: Readonly<Record<string, unknown>>, answer: LockAnswer): boolean => {
  const ref = `refs/heads/${source.branch}`;
  const { repository } = claims;
  return (
    claims["run_id"] === runId &&
    claims["run_attempt"] === "1" &&
    claims["repository_id"] === source.immutableId &&
    claims["repository_owner_id"] === source.ownerImmutableId &&
    typeof repository === "string" &&
    repository.toLowerCase() === source.id &&
    claims["workflow_ref"] === `${repository}/.github/workflows/pipeline.yml@${ref}` &&
    claims["job_workflow_ref"] === PREPARATION_WORKFLOW &&
    claims["ref"] === ref &&
    claims["event_name"] === "workflow_dispatch" &&
    claims["runner_environment"] === "github-hosted" &&
    claims["sha"] === dispatch.expectedHead &&
    answer.package === dispatch.package &&
    answer.version === dispatch.version &&
    answer.expectedHead === dispatch.expectedHead
  );
};
