import {
  actionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  queryGeneric,
  type ActionBuilder,
  type Auth,
  type GenericQueryCtx,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import { v } from "convex/values";
import { Array, Option, Record, Result } from "effect";
import { resolvePersonCaller } from "../callers";
import type { SessionSyncAuthCtx, SessionSyncModel } from "../session-sync/index";
import { TEAM_AUTH_DEFAULTS, authorizePersonCapability, type TeamAuthCtx, type TeamAuthSettings, type TeamModel } from "../teams/index";
import { dependencyCommitter, refused, type CommitSettings, type Outcome } from "./commit";
import { gitHosts, type DependencyContext, type GitHostInput } from "./git-host";
import { findKind, type DependencyKind, type PublishedPackage } from "./kinds";
import { findLockAnswer, matchesLockRun } from "./lock-preparation";
import { HttpPackageCatalog, JIVE_PACKAGE_INDEX_URL, NPM_REGISTRY_URL, type PackageCatalog } from "./package-catalog";
import { sourceRepositoryOf, type SourceRepository } from "./source-repository";
import { additionValidator, lockResultValidator, lockRunValidator, type Addition, type DependencyModel } from "./tables";

const query: QueryBuilder<DependencyModel & TeamModel & SessionSyncModel, "public"> = queryGeneric;
const action: ActionBuilder<DependencyModel, "public"> = actionGeneric;
const internalQuery: QueryBuilder<DependencyModel, "internal"> = internalQueryGeneric;
const internalMutation: MutationBuilder<DependencyModel, "internal"> = internalMutationGeneric;
const internalAction: ActionBuilder<DependencyModel, "internal"> = internalActionGeneric;

/** Convex sends null for a function that returns nothing. */
const answerNull = (): void => {};

/** How many times a commit is tried when the branch moved between reading it and committing. */
const ATTEMPTS = 2;

const answer = v.union(
  v.object({ status: v.literal("committed"), package: v.string(), version: v.string(), commit: v.string(), repository: v.string() }),
  /** The organization has no connection of a git host connector, so nothing can commit for it yet. */
  v.object({ status: v.literal("needsGitHost"), reason: v.string() }),
  v.object({ status: v.literal("refused"), reason: v.string() }),
);
type Answer = typeof answer.type;

export interface DependencyInput extends GitHostInput, Pick<CommitSettings, "maybeSourceHead" | "maybeResolveBunLock">, TeamAuthSettings {
  /** What the running server was built with (its own `package.json`'s `dependencies`), which tells a deployed addition from one still deploying. */
  readonly dependencies: Readonly<Record<string, string>>;
  /** The app module these functions are exported from (`dependencies`), for the internal records. */
  readonly module: string;
  /** Whether a package is also added to a repository that tracks `bun.lock`. The variable `JIVE_TRACKED_LOCK_ADD`, set to `enabled`, turns it on too. */
  readonly trackedLockAdd: boolean;
  /** Why the app says that nothing can be added while `trackedLockAdd` is off, or none for an organization where that keeps nothing from being added. */
  readonly maybeInstallBlocked: Option.Option<string>;
  /** Where the packages are read. With none, Jive's public index and npm. */
  readonly maybeCatalog: Option.Option<PackageCatalog>;
}

/**
 * What an organization that says nothing else gets: no package is added to a repository that tracks a lockfile, and
 * packages are read from Jive's public index and npm. Spread it first. It leaves out `maybeRepositoryAccounts`,
 * `checkWriteAccess` and `maybeSourceHead`: without them more accounts may write, and less is checked of the branch, so
 * an organization always says which it means.
 */
export const DEPENDENCY_DEFAULTS: Pick<
  DependencyInput,
  "trackedLockAdd" | "maybeInstallBlocked" | "maybeCatalog" | "maybeResolveBunLock" | "maybeTeams" | "teamsModule"
> = {
  trackedLockAdd: false,
  maybeInstallBlocked: Option.none(),
  maybeCatalog: Option.none(),
  maybeResolveBunLock: Option.none(),
  ...TEAM_AUTH_DEFAULTS,
};

/**
 * The functions that add a connector or a workflow package to the organization: an owner names a package of Jive's
 * public index, and this server commits it to its own repository's deployed branch, through its own git host connector,
 * as one commit that pins the package's latest version in `package.json` and lists it where the template installs it.
 * The organization's pipeline then deploys that commit.
 */
export const dependencyFunctions = (input: DependencyInput) => {
  const { organization, module, checkWriteAccess, maybeSourceHead, maybeResolveBunLock } = input;
  const tracksLock = () => input.trackedLockAdd || Option.contains(Option.fromUndefinedOr(process.env["JIVE_TRACKED_LOCK_ADD"]), "enabled");
  const record = makeFunctionReference<"mutation", Addition>(`${module}:recordAddition`);
  const clearLockRun = makeFunctionReference<"mutation", { runId: string }>(`${module}:clearLockRun`);
  const variable = (name: string, otherwise: string) => Option.getOrElse(Option.fromUndefinedOr(process.env[name]), () => otherwise);
  const catalog = (): PackageCatalog =>
    Option.getOrElse(
      input.maybeCatalog,
      () =>
        new HttpPackageCatalog({
          index: variable("JIVE_PACKAGE_INDEX_URL", JIVE_PACKAGE_INDEX_URL),
          registry: variable("NPM_REGISTRY_URL", NPM_REGISTRY_URL),
        }),
    );
  const { writersOf, grantCommit, accessThrough } = gitHosts(input);
  const commitOnce = dependencyCommitter({ module, tracksLock, maybeSourceHead, maybeResolveBunLock });

  /** The person of this organization a call is from, or none for a call without a valid session/token, with another organization's, a worker's or a job's. */
  const findPerson = async (ctx: SessionSyncAuthCtx & { readonly auth: Auth }, maybeSessionToken: Option.Option<string>) => {
    const who = await resolvePersonCaller(ctx, {
      organization,
      maybeSessionToken,
    });
    return who.status === "allowed" ? Option.some(who.caller) : Option.none();
  };
  const findManager = async (ctx: TeamAuthCtx & SessionSyncAuthCtx & { readonly auth: Auth }, maybeSessionToken: Option.Option<string>) => {
    const maybePerson = await findPerson(ctx, maybeSessionToken);
    if (Option.isNone(maybePerson)) return Option.none();
    const canManage = await authorizePersonCapability(ctx, {
      organization,
      person: maybePerson.value,
      teams: input,
      capability: "dependencies:manage",
      ownerOnlyFallback: true,
    });
    return canManage ? maybePerson : Option.none();
  };
  const needsWriter = (repository: SourceRepository) => ({
    status: "needsGitHost" as const,
    reason: `Needs a git-host account that can write to ${repository.id}`,
  });
  const findRun = async (ctx: Pick<GenericQueryCtx<DependencyModel>, "db">, runId: string) =>
    Option.fromNullOr(
      await ctx.db
        .query("dependencyLockRuns")
        .withIndex("by_run", (q) => q.eq("runId", runId))
        .unique(),
    );

  /** One try to commit a package through the one connection that may write to the repository. */
  const committing = async (
    ctx: DependencyContext,
    writer: Parameters<typeof accessThrough>[0],
    asked: { readonly repository: SourceRepository; readonly kind: DependencyKind; readonly published: PublishedPackage; readonly isProof: boolean },
  ) => {
    await grantCommit(ctx, writer, asked.repository);
    const access = accessThrough(writer, asked.repository);
    return (): Promise<Outcome> => commitOnce(ctx, { access, ...asked });
  };

  return {
    /**
     * Adds a package of Jive's public index to the organization (an owner only): commits it, pinned at npm's latest
     * version, to the organization's own repository, which the organization's pipeline then deploys. Answers the
     * commit, or why nothing was committed.
     */
    add: action({
      args: { package: v.string(), sessionToken: v.optional(v.string()) },
      returns: answer,
      handler: async (ctx, args): Promise<Answer> => {
        const { package: name } = args;
        const maybeOwner = await findManager(ctx, Option.fromUndefinedOr(args.sessionToken));
        if (Option.isNone(maybeOwner)) return refused("Only an owner of the organization adds a connector or a workflow.");
        const maybeKind = findKind(name);
        if (Option.isNone(maybeKind)) return refused(`${name} is neither a connector nor a workflow package`);
        const kind = maybeKind.value;
        const listed = await catalog().listed({ name, kind });
        if (Result.isFailure(listed)) return refused(listed.failure);
        if (!listed.success) return refused(`${name} isn't in Jive's public package index`);
        const source = sourceRepositoryOf(process.env);
        if (Result.isFailure(source)) return refused(source.failure);
        const repository = source.success;
        const writers = await writersOf(ctx, repository);
        const maybeWriter = Option.filter(Array.head(writers), () => writers.length === 1);
        if (Option.isNone(maybeWriter))
          return checkWriteAccess || writers.length === 0 ? needsWriter(repository) : refused("Choose one GitHub account for this repository.");
        const published = await catalog().latest(name);
        if (Result.isFailure(published)) return refused(published.failure);
        const commit = await committing(ctx, maybeWriter.value, { repository, kind, published: published.success, isProof: false });
        for (const _ of Array.range(1, ATTEMPTS)) {
          const outcome = await commit();
          if (outcome.status === "conflict") continue;
          if (outcome.status === "prepared") return refused("Installation did not commit.");
          if (outcome.status === "refused") return outcome;
          const { package: added, version, commit: made, repository: id } = outcome;
          await ctx.runMutation(record, {
            package: added,
            kind: kind.indexKind,
            version,
            commit: made,
            repository: id,
            addedBy: maybeOwner.value.account,
            addedAt: Date.now(),
          });
          return outcome;
        }
        return refused(`${repository.id}'s ${repository.branch} kept moving while ${name} was being added; try again`);
      },
    }),
    installAvailability: action({
      args: { sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        const unavailable = (reason: string) => ({ available: false, reason });
        if (Option.isNone(await findManager(ctx, Option.fromUndefinedOr(args.sessionToken)))) return unavailable("Owners only");
        const source = sourceRepositoryOf(process.env);
        if (Result.isFailure(source)) return unavailable("The organization’s deployment repository is unavailable.");
        if ((await writersOf(ctx, source.success)).length !== 1) return unavailable(needsWriter(source.success).reason);
        return Option.match(
          Option.filter(input.maybeInstallBlocked, () => !tracksLock()),
          { onNone: () => ({ available: true }), onSome: unavailable },
        );
      },
    }),
    /** Internal live proof: accepts the real signed preparation result without writing a source commit. */
    proveLockPreparation: internalAction({
      args: { package: v.string() },
      handler: async (ctx, { package: name }) => {
        const source = sourceRepositoryOf(process.env);
        if (Result.isFailure(source)) return refused(source.failure);
        const repository = source.success;
        const maybeKind = findKind(name);
        if (Option.isNone(maybeKind)) return refused("The package is not indexed.");
        const kind = maybeKind.value;
        const listed = await catalog().listed({ name, kind });
        if (Result.isFailure(listed) || !listed.success) return refused("The package is not indexed.");
        const published = await catalog().latest(name);
        if (Result.isFailure(published)) return refused(published.failure);
        const writers = await writersOf(ctx, repository);
        const maybeWriter = Option.filter(Array.head(writers), () => writers.length === 1);
        if (Option.isNone(maybeWriter)) return needsWriter(repository);
        const prove = await committing(ctx, maybeWriter.value, { repository, kind, published: published.success, isProof: true });
        const outcome = await prove();
        return outcome.status === "conflict" ? refused("The source branch changed during preparation.") : outcome;
      },
    }),
    /**
     * The packages owners added, newest first, each marked deployed once the running server was built with that
     * version (`dependencies`), and deploying until then. A member of the organization may read it.
     */
    additions: query({
      args: { sessionToken: v.optional(v.string()) },
      handler: async (ctx, args) => {
        const maybePerson = await findPerson(ctx, Option.fromUndefinedOr(args.sessionToken));
        if (Option.isNone(maybePerson)) return { status: "refused" as const, reason: "Only a member of the organization reads its additions." };
        const canRead = await authorizePersonCapability(ctx, {
          organization,
          person: maybePerson.value,
          teams: input,
          capability: "dependencies:read",
          ownerOnlyFallback: false,
        });
        if (!canRead) return { status: "refused" as const, reason: "Only a member of the organization reads its additions." };
        const rows = await ctx.db.query("dependencyAdditions").withIndex("by_creation_time").order("desc").take(50);
        return {
          status: "read" as const,
          additions: rows.map(({ _id, _creationTime, ...row }) => ({
            ...row,
            deployed: Option.contains(Record.get(input.dependencies, row.package), row.version),
          })),
        };
      },
    }),
    bindLockRun: internalMutation({
      args: lockRunValidator.fields,
      handler: async (ctx, run) => {
        if (Option.isSome(await findRun(ctx, run.runId))) throw new Error("Run already bound");
        await ctx.db.insert("dependencyLockRuns", run);
        await ctx.scheduler.runAt(run.expiresAt, clearLockRun, { runId: run.runId });
      },
    }),
    readLockRun: internalQuery({
      args: { runId: v.string() },
      handler: async (ctx, { runId }) => {
        const maybeAnswer = Option.flatMap(await findRun(ctx, runId), (run) => Option.fromUndefinedOr(run.result));
        return Option.isNone(maybeAnswer) ? answerNull() : maybeAnswer.value;
      },
    }),
    clearLockRun: internalMutation({
      args: { runId: v.string() },
      handler: async (ctx, { runId }) => {
        const maybeRun = await findRun(ctx, runId);
        if (Option.isSome(maybeRun)) await ctx.db.delete(maybeRun.value._id);
      },
    }),
    /** Keeps a prepared lockfile for the run that waits for it. A run is answered once, in its time, and by its own pipeline run. */
    acceptLockResult: internalMutation({
      args: { claims: v.record(v.string(), v.string()), result: lockResultValidator },
      handler: async (ctx, { claims, result }) => {
        const maybeAsked = Option.all({ answer: findLockAnswer(result), runId: Option.filter(Record.get(claims, "run_id"), (id) => /^\d+$/.test(id)) });
        if (Option.isNone(maybeAsked)) return { status: "refused" };
        const maybeRun = await findRun(ctx, maybeAsked.value.runId);
        if (Option.isNone(maybeRun)) return { status: "unbound" };
        const run = maybeRun.value;
        if (run.expiresAt <= Date.now() || Option.isSome(Option.fromUndefinedOr(run.result)) || !matchesLockRun(run, claims, maybeAsked.value.answer))
          return { status: "refused" };
        await ctx.db.patch(run._id, { result });
        return { status: "accepted" };
      },
    }),
    recordAddition: internalMutation({
      args: additionValidator.fields,
      returns: v.null(),
      handler: async (ctx, addition) => {
        await ctx.db.insert("dependencyAdditions", addition);
        return answerNull();
      },
    }),
  };
};
