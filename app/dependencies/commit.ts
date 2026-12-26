import { makeFunctionReference } from "convex/server";
import { Array, Option, Predicate, Record, Result } from "effect";
import { sha256 } from "../worker-access/sha256";
import type { DependencyContext, SourceAccess } from "./git-host";
import type { DependencyKind, PublishedPackage } from "./kinds";
import { canonicalJson, findLockAnswer, isLockDispatch, type LockAnswer, type LockDispatch } from "./lock-preparation";
import { readSourceArchive } from "./source-archive";
import { withDependency } from "./source-edits";
import type { SourceRepository } from "./source-repository";
import type { LockRun } from "./tables";

const MANIFEST_FILE = "package.json";
const BUN_LOCKFILE = "bun.lock";
/** Lockfiles: a repository that commits one would fail its frozen install on a commit that changes only package.json. */
const LOCKFILES = [BUN_LOCKFILE, "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"];
/** Files that change how Bun resolves a project, which the pipeline doesn't read. */
const INSTALL_CONFIGURATION = ["bunfig.toml", ".npmrc"];
const LOCK_WAIT_MS = 230_000;
const LOCK_POLL_MS = 2_000;
const COMMIT = /^[0-9a-f]{40}$/;

/** Resolves a lockfile some other way than by the organization's pipeline. */
export type ResolveBunLock = (input: { readonly dispatch: LockDispatch; readonly source: SourceRepository }) => Promise<Result.Result<LockAnswer, string>>;
export interface CommitSettings {
  /** The app module `dependencyFunctions` are exported from. */
  readonly module: string;
  /** Whether a repository that tracks `bun.lock` may be committed to, with a lockfile its pipeline prepared. */
  readonly tracksLock: () => boolean;
  /** The commit the branch is at, by a source other than the connector: an archive of any other commit is refused. With none, the branch is read by its name. */
  readonly maybeSourceHead: Option.Option<(repository: SourceRepository) => Promise<Option.Option<string>>>;
  readonly maybeResolveBunLock: Option.Option<ResolveBunLock>;
}

type Refused = { readonly status: "refused"; readonly reason: string };
export type Outcome =
  | Refused
  | { readonly status: "committed"; readonly package: string; readonly version: string; readonly commit: string; readonly repository: string }
  /** The branch moved since it was read. */
  | { readonly status: "conflict" }
  /** A proof ends here: the pipeline's answer was right, and nothing is committed. */
  | { readonly status: "prepared"; readonly repository: string; readonly head: string; readonly runId: string };
type Lock =
  Refused | { readonly status: "conflict" } | { readonly status: "resolved"; readonly answer: LockAnswer; readonly maybeRunId: Option.Option<string> };

export const refused = (reason: string): Refused => ({ status: "refused", reason });
const conflict = { status: "conflict" } as const;

const base64Of = (text: string): string =>
  btoa(
    Array.fromIterable(new TextEncoder().encode(text))
      .map((byte) => String.fromCharCode(byte))
      .join(""),
  );

/** An archive's bytes, or why there are none. */
const download = async (url: string, timeoutMs: number): Promise<Result.Result<Uint8Array, string>> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return response.ok ? Result.succeed(new Uint8Array(await response.arrayBuffer())) : Result.fail(`HTTP ${response.status}`);
};

/** Commits a package to the organization's repository, on its deployed branch as it is now. */
export const dependencyCommitter = ({ module, tracksLock, maybeSourceHead, maybeResolveBunLock }: CommitSettings) => {
  const bindLockRun = makeFunctionReference<"mutation", LockRun>(`${module}:bindLockRun`);
  const readLockRun = makeFunctionReference<"query", { runId: string }, unknown>(`${module}:readLockRun`);
  const clearLockRun = makeFunctionReference<"mutation", { runId: string }>(`${module}:clearLockRun`);

  /** Waits for the pipeline's answer to be stored (`acceptLockResult`), or for its time to be up. */
  const waitForAnswer = async (ctx: DependencyContext, runId: string, expiresAt: number): Promise<Option.Option<LockAnswer>> => {
    while (Date.now() < expiresAt) {
      const maybeAnswer = findLockAnswer(await ctx.runQuery(readLockRun, { runId }));
      if (Option.isSome(maybeAnswer)) return maybeAnswer;
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
    return Option.none();
  };

  /** Whether the branch has left `head`. A branch can advance after the connector looked, just before it dispatched. */
  const hasMoved = async (ctx: DependencyContext, access: SourceAccess, repository: SourceRepository, head: string): Promise<boolean> => {
    if (Option.isSome(maybeSourceHead)) return Option.exists(await maybeSourceHead.value(repository), (latest) => latest !== head);
    const link = await access.archiveLink(ctx, { ref: repository.branch, isPinned: false });
    if (link.status !== "issued") return false;
    const latest = Result.flatMap(await download(link.url, 10_000), (archive) => readSourceArchive({ archive, wanted: [] }));
    return Result.isSuccess(latest) && latest.success.commit !== head;
  };

  /** The lockfile for a dispatch, from the organization's own pipeline. */
  const prepareLock = async (ctx: DependencyContext, access: SourceAccess, repository: SourceRepository, dispatch: LockDispatch): Promise<Lock> => {
    if (Option.isSome(maybeResolveBunLock)) {
      const resolved = await maybeResolveBunLock.value({ dispatch, source: repository });
      return Result.isFailure(resolved) ? refused(resolved.failure) : { status: "resolved", answer: resolved.success, maybeRunId: Option.none() };
    }
    const maybeSent = await access.findDispatch(ctx, dispatch);
    if (Option.isNone(maybeSent)) return refused("the git host cannot dispatch lock preparation");
    const sent = maybeSent.value;
    if (sent.status === "conflict") return conflict;
    if (sent.status !== "dispatched") return refused("the organization workflow could not be dispatched");
    const { runId } = sent;
    const expiresAt = Date.now() + LOCK_WAIT_MS;
    await ctx.runMutation(bindLockRun, { runId, source: repository, dispatch, expiresAt });
    try {
      const maybeAnswer = await waitForAnswer(ctx, runId, expiresAt);
      if (Option.isSome(maybeAnswer)) return { status: "resolved", answer: maybeAnswer.value, maybeRunId: Option.some(runId) };
      return (await hasMoved(ctx, access, repository, dispatch.expectedHead)) ? conflict : refused("the organization workflow did not return a prepared lock");
    } finally {
      await ctx.runMutation(clearLockRun, { runId });
    }
  };

  /** Whether the pipeline made `answer` from what this server read and wrote itself: the dispatch, both manifests, the old lockfile and what npm says of the package. */
  const isMadeFrom = async (
    answer: LockAnswer,
    own: { readonly dispatch: LockDispatch; readonly manifest: string; readonly oldLock: string; readonly published: PublishedPackage },
  ): Promise<boolean> => {
    const { dispatch, manifest, oldLock, published } = own;
    const [manifestSha256, baseLockSha256, jiveSha256] = await Promise.all([sha256(manifest), sha256(oldLock), sha256(canonicalJson(published.maybeJive))]);
    return (
      Option.isSome(findLockAnswer(answer)) &&
      answer.package === dispatch.package &&
      answer.version === dispatch.version &&
      answer.expectedHead === dispatch.expectedHead &&
      answer.manifest === manifest &&
      answer.manifestSha256 === manifestSha256 &&
      answer.baseLockSha256 === baseLockSha256 &&
      answer.jiveSha256 === jiveSha256
    );
  };

  /** The commit's lockfile, for a repository that tracks one. */
  const lockFor = async (
    ctx: DependencyContext,
    input: {
      readonly access: SourceAccess;
      readonly repository: SourceRepository;
      readonly published: PublishedPackage;
      readonly head: string;
      readonly manifest: string;
      readonly oldLock: string;
    },
  ): Promise<Lock> => {
    const { access, repository, published, head, manifest, oldLock } = input;
    const dispatch = { package: published.name, version: published.version, expectedHead: head };
    if (!isLockDispatch(dispatch)) return refused("the package or version cannot be dispatched for lock preparation");
    try {
      const lock = await prepareLock(ctx, access, repository, dispatch);
      if (lock.status !== "resolved") return lock;
      if (!(await isMadeFrom(lock.answer, { dispatch, manifest, oldLock, published })))
        return refused("the prepared lockfile was generated from different inputs");
      return lock.answer.lockfile.trim() === "" || lock.answer.lockfile === oldLock ? refused("Bun returned no updated lockfile") : lock;
    } catch {
      return refused("Bun couldn't update the lockfile");
    }
  };

  const readArchive = async (
    ctx: DependencyContext,
    access: SourceAccess,
    repository: SourceRepository,
    ref: string,
  ): Promise<Result.Result<Uint8Array, string>> => {
    const link = await access.archiveLink(ctx, { ref, isPinned: Option.isSome(maybeSourceHead) });
    if (link.status !== "issued")
      return Result.fail(link.status === "refused" ? link.reason : `${repository.id} has no ${repository.branch} branch the connection can read`);
    try {
      return Result.mapError(await download(link.url, 30_000), (answered) => `the git host answered ${answered} for ${repository.id}'s archive`);
    } catch {
      return Result.fail(`the git host didn't send ${repository.id}'s archive`);
    }
  };

  /** One commit of the package on the branch as it is now. A proof goes as far as the lockfile and commits nothing. */
  return async (
    ctx: DependencyContext,
    input: {
      readonly access: SourceAccess;
      readonly repository: SourceRepository;
      readonly kind: DependencyKind;
      readonly published: PublishedPackage;
      readonly isProof: boolean;
    },
  ): Promise<Outcome> => {
    const { access, repository, kind, published, isProof } = input;
    const maybeHead = Option.isNone(maybeSourceHead)
      ? Option.some(repository.branch)
      : Option.filter(await maybeSourceHead.value(repository), (head) => COMMIT.test(head));
    if (Option.isNone(maybeHead)) return refused("Could not verify the repository’s deployment branch.");
    const archive = await readArchive(ctx, access, repository, maybeHead.value);
    const snapshot = Result.flatMap(archive, (bytes) => readSourceArchive({ archive: bytes, wanted: [MANIFEST_FILE, BUN_LOCKFILE, ...kind.files] }));
    if (Result.isFailure(snapshot)) return refused(snapshot.failure);
    const { commit: head, files: source, paths } = snapshot.success;
    if (Option.isSome(maybeSourceHead) && head !== maybeHead.value) return refused("The archive does not match the verified deployment head.");

    const mayPrepareLock = isProof || tracksLock() || Option.isSome(maybeResolveBunLock);
    const maybeLockfile = Array.findFirst(paths, (path) => LOCKFILES.includes(path) && (path !== BUN_LOCKFILE || !mayPrepareLock));
    if (Option.isSome(maybeLockfile)) {
      return refused(
        `${repository.id} commits ${maybeLockfile.value}, which a commit of package.json alone would leave stale and its pipeline's frozen install would refuse`,
      );
    }
    const maybeManifest = Record.get(source, MANIFEST_FILE);
    if (Option.isNone(maybeManifest)) return refused(`${repository.id} has no ${MANIFEST_FILE}`);
    const pinned = withDependency({ manifest: maybeManifest.value, name: published.name, version: published.version });
    if (Result.isFailure(pinned)) return refused(pinned.failure);
    const installed = kind.install({ files: source, published });
    if (Result.isFailure(installed)) return refused(installed.failure);
    const outside = Object.keys(installed.success).filter((path) => !kind.files.includes(path));
    if (outside.length > 0) return refused(`adding ${published.name} would change ${outside.join(", ")}, which it may not`);

    const maybeOldLock = Record.get(source, BUN_LOCKFILE);
    if (isProof && Option.isNone(maybeOldLock)) return refused("The repository has no tracked Bun lockfile.");
    const locked: Record<string, string> = {};
    if (Option.isSome(maybeOldLock)) {
      // The pipeline resolves from two files. Refuse layouts whose resolver also needs project files or configuration.
      const project: unknown = JSON.parse(maybeManifest.value);
      if (
        Predicate.hasProperty(project, "workspaces") ||
        Predicate.hasProperty(project, "patchedDependencies") ||
        paths.some((path) => INSTALL_CONFIGURATION.includes(path))
      ) {
        return refused("updating bun.lock for this project requires its workspace, patches or install configuration");
      }
      const lock = await lockFor(ctx, { access, repository, published, head, manifest: pinned.success, oldLock: maybeOldLock.value });
      if (lock.status !== "resolved") return lock;
      if (isProof && Option.isSome(lock.maybeRunId)) return { status: "prepared", repository: repository.id, head, runId: lock.maybeRunId.value };
      locked[BUN_LOCKFILE] = lock.answer.lockfile;
    }
    if (isProof) return refused("No signed lockfile preparation result was received.");

    const files = { ...installed.success, [MANIFEST_FILE]: pinned.success, ...locked };
    const written = await access.commit(ctx, {
      expectedHead: head,
      title: `Add ${published.name} ${published.version}`,
      files: Object.entries(files).map(([path, text]) => ({ path, contents: base64Of(text) })),
    });
    if (written.status === "missing") return refused(`${repository.id} isn't the repository this server's deploy recorded, or it's gone`);
    return written.status === "committed"
      ? { status: "committed", package: published.name, version: published.version, commit: written.commit, repository: repository.id }
      : written;
  };
};
