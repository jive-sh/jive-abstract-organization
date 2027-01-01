import { makeFunctionReference, type FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Result, Schema } from "effect";
import {
  DEFAULT_CONNECTORS_MODULE,
  ResolvedConnectionSchema,
  TwoFactorRequiredSchema,
  resolvedConnectionValidator,
  twoFactorRequiredFields,
  type ResolvedConnection,
} from "./connectors-on";

export { DEFAULT_CONNECTORS_MODULE };

/** Canonical public Convex query name for authoritative per-repository read connection selection. */
export const CONNECTORS_RESOLVE_REPOSITORY_READ_CONNECTION_QUERY = `${DEFAULT_CONNECTORS_MODULE}:resolveRepositoryReadConnection` as const;

/** Canonical public Convex action name for member-authorized read-only repository submodule metadata reads. */
export const CONNECTORS_READ_REPOSITORY_SUBMODULES_ACTION = `${DEFAULT_CONNECTORS_MODULE}:readRepositorySubmodules` as const;

const COMMIT_SHA_PATTERN = /^(?!0{40}$)[0-9a-f]{40}$/;
const REPOSITORY_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const UNSAFE_PATH_CHAR_PATTERN = /[\\:<>"|?*\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd]/u;
const RESERVED_PATH_SEGMENT_PATTERN = /^(?:\.git|git~1|(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\..*)?)$/i;
const NON_BLANK_PATTERN = /\S/;

/** Whether `commit` is an exact 40-character lowercase hexadecimal Git commit SHA (excluding the all-zero null SHA). */
export const isValidRepositorySubmoduleCommit = (commit: string): boolean => COMMIT_SHA_PATTERN.test(commit);

/** Whether `path` is a safe, normalized repo-relative POSIX path suitable for a direct submodule entry. */
export const isSafeSubmodulePath = (path: string): boolean => {
  if (path.length === 0 || UNSAFE_PATH_CHAR_PATTERN.test(path)) return false;
  return path.split("/").every((segment) => {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    if (/[. ]$/.test(segment)) return false;
    return !RESERVED_PATH_SEGMENT_PATTERN.test(segment);
  });
};

/** Whether `repository` is a canonical `<owner>/<repo>` Git host repository identifier without `.git`, URLs, or unsafe segments. */
export const isCanonicalGitHostRepositoryId = (repository: string): boolean => {
  if (!REPOSITORY_ID_PATTERN.test(repository) || /\.git$/i.test(repository)) return false;
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash >= repository.length - 1) return false;
  const owner = repository.slice(0, slash);
  const name = repository.slice(slash + 1);
  if (owner.endsWith("-") || owner.includes("--")) return false;
  if (/[. ]$/.test(name) || RESERVED_PATH_SEGMENT_PATTERN.test(name)) return false;
  return true;
};

export const resolveRepositoryReadConnectionArgsFields = {
  repository: v.string(),
  repositoryImmutableId: v.optional(v.string()),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:resolveRepositoryReadConnection` query arguments. */
export const resolveRepositoryReadConnectionArgsValidator = v.object(resolveRepositoryReadConnectionArgsFields);
export type ResolveRepositoryReadConnectionArgs = Infer<typeof resolveRepositoryReadConnectionArgsValidator>;

export const resolveRepositoryReadConnectionSourceValidator = v.union(v.literal("binding"), v.literal("unique"));
export type ResolveRepositoryReadConnectionSource = Infer<typeof resolveRepositoryReadConnectionSourceValidator>;

/** Convex validator for the public `connectors:resolveRepositoryReadConnection` query result. */
export const resolveRepositoryReadConnectionResultValidator = v.union(
  v.object({
    status: v.literal("active"),
    source: resolveRepositoryReadConnectionSourceValidator,
    connectionId: v.string(),
    ref: v.string(),
    mount: v.string(),
  }),
  v.object({
    status: v.literal("unavailable"),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("unbound"),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("ambiguous"),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("conflict"),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type ResolveRepositoryReadConnectionResult = Infer<typeof resolveRepositoryReadConnectionResultValidator>;

export const ResolveRepositoryReadConnectionSourceSchema = Schema.Literals(["binding", "unique"]);

/** Effect Schema codec for `connectors:resolveRepositoryReadConnection` query arguments. */
export const ResolveRepositoryReadConnectionArgsSchema = Schema.Struct({
  repository: Schema.String,
  repositoryImmutableId: Schema.OptionFromOptionalKey(Schema.String),
  sessionToken: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionArgs = typeof ResolveRepositoryReadConnectionArgsSchema.Type;

export const ResolveRepositoryReadConnectionActiveResultSchema = Schema.Struct({
  status: Schema.Literal("active"),
  source: ResolveRepositoryReadConnectionSourceSchema,
  connectionId: Schema.String,
  ref: Schema.String,
  mount: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionActiveResult = typeof ResolveRepositoryReadConnectionActiveResultSchema.Type;

export const ResolveRepositoryReadConnectionUnavailableResultSchema = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionUnavailableResult = typeof ResolveRepositoryReadConnectionUnavailableResultSchema.Type;

export const ResolveRepositoryReadConnectionUnboundResultSchema = Schema.Struct({
  status: Schema.Literal("unbound"),
  reason: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionUnboundResult = typeof ResolveRepositoryReadConnectionUnboundResultSchema.Type;

export const ResolveRepositoryReadConnectionAmbiguousResultSchema = Schema.Struct({
  status: Schema.Literal("ambiguous"),
  reason: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionAmbiguousResult = typeof ResolveRepositoryReadConnectionAmbiguousResultSchema.Type;

export const ResolveRepositoryReadConnectionConflictResultSchema = Schema.Struct({
  status: Schema.Literal("conflict"),
  reason: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionConflictResult = typeof ResolveRepositoryReadConnectionConflictResultSchema.Type;

export const ResolveRepositoryReadConnectionRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedResolveRepositoryReadConnectionRefusedResult = typeof ResolveRepositoryReadConnectionRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:resolveRepositoryReadConnection` responses. */
export const ResolveRepositoryReadConnectionResultSchema = Schema.Union([
  ResolveRepositoryReadConnectionActiveResultSchema,
  ResolveRepositoryReadConnectionUnavailableResultSchema,
  ResolveRepositoryReadConnectionUnboundResultSchema,
  ResolveRepositoryReadConnectionAmbiguousResultSchema,
  ResolveRepositoryReadConnectionConflictResultSchema,
  ResolveRepositoryReadConnectionRefusedResultSchema,
]);
export type DecodedResolveRepositoryReadConnectionResult = typeof ResolveRepositoryReadConnectionResultSchema.Type;

/** One direct submodule declared in a repository at a single parent commit. */
export const repositorySubmoduleEntryValidator = v.object({
  path: v.string(),
  repository: v.string(),
  commit: v.string(),
});
export type RepositorySubmoduleEntry = Infer<typeof repositorySubmoduleEntryValidator>;

export const readRepositorySubmodulesArgsFields = {
  repository: v.string(),
  connector: v.string(),
  commit: v.optional(v.string()),
  repositoryImmutableId: v.optional(v.string()),
  twoFactorApprovalId: v.optional(v.string()),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:readRepositorySubmodules` action arguments. */
export const readRepositorySubmodulesArgsValidator = v.object(readRepositorySubmodulesArgsFields);
export type ReadRepositorySubmodulesArgs = Infer<typeof readRepositorySubmodulesArgsValidator>;

/** Convex validator for the public `connectors:readRepositorySubmodules` action result. */
export const readRepositorySubmodulesResultValidator = v.union(
  v.object({
    status: v.literal("complete"),
    connection: resolvedConnectionValidator,
    commit: v.string(),
    submodules: v.array(repositorySubmoduleEntryValidator),
  }),
  v.object({
    status: v.literal("incomplete"),
    connection: resolvedConnectionValidator,
    reason: v.string(),
  }),
  v.object({
    status: v.literal("missing"),
    connection: resolvedConnectionValidator,
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
    connection: v.optional(resolvedConnectionValidator),
  }),
  v.object({
    ...twoFactorRequiredFields,
    connection: resolvedConnectionValidator,
  }),
);
export type ReadRepositorySubmodulesResult = Infer<typeof readRepositorySubmodulesResultValidator>;

export const RepositorySubmoduleEntrySchema = Schema.Struct({
  path: Schema.String,
  repository: Schema.String,
  commit: Schema.String.check(Schema.isPattern(COMMIT_SHA_PATTERN)),
});
export type DecodedRepositorySubmoduleEntry = typeof RepositorySubmoduleEntrySchema.Type;

/** Strict Effect Schema matching the Git host provider's `repositories.submodules` payload (`complete` | `incomplete` | `missing`). */
export const RepositorySubmodulesOutcomeSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("complete"),
    commit: Schema.String.check(Schema.isPattern(COMMIT_SHA_PATTERN)),
    submodules: Schema.Array(RepositorySubmoduleEntrySchema),
  }),
  Schema.Struct({
    status: Schema.Literal("incomplete"),
    reason: Schema.String.check(Schema.isPattern(NON_BLANK_PATTERN)),
  }),
  Schema.Struct({
    status: Schema.Literal("missing"),
  }),
]);
export type RepositorySubmodulesOutcome = typeof RepositorySubmodulesOutcomeSchema.Type;

/** Effect Schema codec for `connectors:readRepositorySubmodules` action arguments, representing optional wire keys as `Option`. */
export const ReadRepositorySubmodulesArgsSchema = Schema.Struct({
  repository: Schema.String,
  connector: Schema.String,
  commit: Schema.OptionFromOptionalKey(Schema.String),
  repositoryImmutableId: Schema.OptionFromOptionalKey(Schema.String),
  twoFactorApprovalId: Schema.OptionFromOptionalKey(Schema.String),
  sessionToken: Schema.String,
});
export type DecodedReadRepositorySubmodulesArgs = typeof ReadRepositorySubmodulesArgsSchema.Type;

export const ReadRepositorySubmodulesCompleteResultSchema = Schema.Struct({
  status: Schema.Literal("complete"),
  connection: ResolvedConnectionSchema,
  commit: Schema.String.check(Schema.isPattern(COMMIT_SHA_PATTERN)),
  submodules: Schema.Array(RepositorySubmoduleEntrySchema),
});
export type DecodedReadRepositorySubmodulesCompleteResult = typeof ReadRepositorySubmodulesCompleteResultSchema.Type;

export const ReadRepositorySubmodulesIncompleteResultSchema = Schema.Struct({
  status: Schema.Literal("incomplete"),
  connection: ResolvedConnectionSchema,
  reason: Schema.String.check(Schema.isPattern(NON_BLANK_PATTERN)),
});
export type DecodedReadRepositorySubmodulesIncompleteResult = typeof ReadRepositorySubmodulesIncompleteResultSchema.Type;

export const ReadRepositorySubmodulesMissingResultSchema = Schema.Struct({
  status: Schema.Literal("missing"),
  connection: ResolvedConnectionSchema,
});
export type DecodedReadRepositorySubmodulesMissingResult = typeof ReadRepositorySubmodulesMissingResultSchema.Type;

export const ReadRepositorySubmodulesRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
  connection: Schema.OptionFromOptionalKey(ResolvedConnectionSchema),
});
export type DecodedReadRepositorySubmodulesRefusedResult = typeof ReadRepositorySubmodulesRefusedResultSchema.Type;

export const ReadRepositorySubmodulesTwoFactorRequiredResultSchema = Schema.Struct({
  ...TwoFactorRequiredSchema.fields,
  connection: ResolvedConnectionSchema,
});
export type DecodedReadRepositorySubmodulesTwoFactorRequiredResult = typeof ReadRepositorySubmodulesTwoFactorRequiredResultSchema.Type;

/** Effect Schema codec for `connectors:readRepositorySubmodules` responses. */
export const ReadRepositorySubmodulesResultSchema = Schema.Union([
  ReadRepositorySubmodulesCompleteResultSchema,
  ReadRepositorySubmodulesIncompleteResultSchema,
  ReadRepositorySubmodulesMissingResultSchema,
  ReadRepositorySubmodulesRefusedResultSchema,
  ReadRepositorySubmodulesTwoFactorRequiredResultSchema,
]);
export type DecodedReadRepositorySubmodulesResult = typeof ReadRepositorySubmodulesResultSchema.Type;

/**
 * Validates every direct submodule entry for safe relative POSIX path, canonical `<owner>/<repo>` identity, exact
 * 40-character lowercase hex commit SHA, and case-insensitive path uniqueness. Returns sanitized plain entries or a reason.
 */
export const validateSubmoduleEntries = (submodules: ReadonlyArray<RepositorySubmoduleEntry>): Result.Result<Array<RepositorySubmoduleEntry>, string> => {
  const seenPaths = new Set<string>();
  const sanitized: Array<RepositorySubmoduleEntry> = [];
  for (const entry of submodules) {
    if (!isSafeSubmodulePath(entry.path)) {
      return Result.fail(`Submodule path "${entry.path}" is unsafe or not a normalized relative POSIX path.`);
    }
    const lowerPath = entry.path.toLowerCase();
    if (seenPaths.has(lowerPath)) {
      return Result.fail(`Duplicate submodule path "${entry.path}".`);
    }
    seenPaths.add(lowerPath);
    if (!isCanonicalGitHostRepositoryId(entry.repository)) {
      return Result.fail(`Submodule at "${entry.path}" has a non-canonical repository identity.`);
    }
    if (!isValidRepositorySubmoduleCommit(entry.commit)) {
      return Result.fail(`Submodule at "${entry.path}" has an invalid commit SHA.`);
    }
    sanitized.push({
      path: entry.path,
      repository: entry.repository,
      commit: entry.commit,
    });
  }
  return Result.succeed(sanitized);
};

/** Whether every entry in `submodules` passes `validateSubmoduleEntries`. */
export const hasValidSubmoduleEntries = (submodules: ReadonlyArray<RepositorySubmoduleEntry>): boolean =>
  Result.isSuccess(validateSubmoduleEntries(submodules));

/**
 * Strictly decodes a `connectors:readRepositorySubmodules` response with `onExcessProperty: "error"` (rejecting any
 * unexpected token/credential fields) and verifies safe paths, distinct paths, canonical repository IDs, valid commit
 * SHAs, and commit match against `maybeExpectedCommit` when present.
 */
export const decodeReadRepositorySubmodulesResult = (
  raw: unknown,
  maybeExpectedCommit: Option.Option<string> = Option.none(),
): DecodedReadRepositorySubmodulesResult => {
  const decoded = Schema.decodeUnknownSync(ReadRepositorySubmodulesResultSchema, { onExcessProperty: "error" })(raw);
  if (decoded.status === "complete") {
    if (Option.exists(maybeExpectedCommit, (expected) => expected !== decoded.commit)) {
      throw new Error(`Submodule response commit ${decoded.commit} does not match requested commit.`);
    }
    const validated = validateSubmoduleEntries(decoded.submodules);
    if (Result.isFailure(validated)) {
      throw new Error(validated.failure);
    }
  }
  return decoded;
};

/** Typed Convex public query reference for `connectors:resolveRepositoryReadConnection`. */
export type ConnectorsResolveRepositoryReadConnectionReference = FunctionReference<
  "query",
  "public",
  ResolveRepositoryReadConnectionArgs,
  ResolveRepositoryReadConnectionResult
>;

/** Returns a typed Convex function reference for `connectors:resolveRepositoryReadConnection` (or `<module>:resolveRepositoryReadConnection`). */
export const connectorsResolveRepositoryReadConnectionReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsResolveRepositoryReadConnectionReference =>
  makeFunctionReference<"query", ResolveRepositoryReadConnectionArgs, ResolveRepositoryReadConnectionResult>(`${module}:resolveRepositoryReadConnection`);

/** Default typed Convex function reference for `connectors:resolveRepositoryReadConnection`. */
export const connectorsResolveRepositoryReadConnection: ConnectorsResolveRepositoryReadConnectionReference =
  connectorsResolveRepositoryReadConnectionReference();

/** Typed Convex public action reference for `connectors:readRepositorySubmodules`. */
export type ConnectorsReadRepositorySubmodulesReference = FunctionReference<"action", "public", ReadRepositorySubmodulesArgs, ReadRepositorySubmodulesResult>;

/** Returns a typed Convex function reference for `connectors:readRepositorySubmodules` (or `<module>:readRepositorySubmodules`). */
export const connectorsReadRepositorySubmodulesReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsReadRepositorySubmodulesReference =>
  makeFunctionReference<"action", ReadRepositorySubmodulesArgs, ReadRepositorySubmodulesResult>(`${module}:readRepositorySubmodules`);

/** Default typed Convex function reference for `connectors:readRepositorySubmodules`. */
export const connectorsReadRepositorySubmodules: ConnectorsReadRepositorySubmodulesReference = connectorsReadRepositorySubmodulesReference();

/** Minimal Convex query runner accepted by `resolveRepositoryReadConnection` and `createRepositorySubmodulesClient`. */
export interface RepositorySubmodulesQueryRunner {
  query(reference: ConnectorsResolveRepositoryReadConnectionReference, args: ResolveRepositoryReadConnectionArgs): Promise<unknown>;
}

/** Minimal Convex action runner accepted by `readRepositorySubmodules` and `createRepositorySubmodulesClient`. */
export interface RepositorySubmodulesActionRunner {
  action(reference: ConnectorsReadRepositorySubmodulesReference, args: ReadRepositorySubmodulesArgs): Promise<unknown>;
}

/** Minimal Convex runner compatible with `ConvexHttpClient`, `convex-test`, and `jive-daemon` proxies. */
export interface RepositorySubmodulesRunner extends RepositorySubmodulesQueryRunner, RepositorySubmodulesActionRunner {}

/** Typed call input for authoritative per-repository read connection selection (`connectors:resolveRepositoryReadConnection`). */
export interface ResolveRepositoryReadConnectionCall {
  readonly repository: string;
  readonly maybeRepositoryImmutableId: Option.Option<string>;
  readonly sessionToken: string;
}

/** Default optional fields for a `connectors:resolveRepositoryReadConnection` call. */
export const RESOLVE_REPOSITORY_READ_CONNECTION_CALL_DEFAULTS: Pick<ResolveRepositoryReadConnectionCall, "maybeRepositoryImmutableId"> = {
  maybeRepositoryImmutableId: Option.none(),
};

/** Typed call input for member-authorized read-only submodule metadata lookup (`connectors:readRepositorySubmodules`). */
export interface ReadRepositorySubmodulesCall {
  readonly repository: string;
  readonly connector: string;
  readonly maybeCommit: Option.Option<string>;
  readonly maybeRepositoryImmutableId: Option.Option<string>;
  readonly maybeTwoFactorApprovalId: Option.Option<string>;
  readonly sessionToken: string;
}

/** Default optional fields for a `connectors:readRepositorySubmodules` call. */
export const READ_REPOSITORY_SUBMODULES_CALL_DEFAULTS: Pick<
  ReadRepositorySubmodulesCall,
  "maybeCommit" | "maybeRepositoryImmutableId" | "maybeTwoFactorApprovalId"
> = {
  maybeCommit: Option.none(),
  maybeRepositoryImmutableId: Option.none(),
  maybeTwoFactorApprovalId: Option.none(),
};

export interface RepositorySubmodulesClientOptions {
  /** Convex module exporting `connectorFunctions` (defaults to `DEFAULT_CONNECTORS_MODULE`, `"connectors"`). */
  readonly module: string;
}

export const REPOSITORY_SUBMODULES_CLIENT_DEFAULTS: RepositorySubmodulesClientOptions = {
  module: DEFAULT_CONNECTORS_MODULE,
};

export interface RepositorySubmodulesClient {
  readonly resolveConnectionReference: ConnectorsResolveRepositoryReadConnectionReference;
  readonly readSubmodulesReference: ConnectorsReadRepositorySubmodulesReference;
  readonly resolveConnection: (call: ResolveRepositoryReadConnectionCall) => Promise<DecodedResolveRepositoryReadConnectionResult>;
  readonly readSubmodules: (call: ReadRepositorySubmodulesCall) => Promise<DecodedReadRepositorySubmodulesResult>;
}

/** Encodes a `ResolveRepositoryReadConnectionCall` into wire `ResolveRepositoryReadConnectionArgs`. */
export const encodeResolveRepositoryReadConnectionArgs = (call: ResolveRepositoryReadConnectionCall): ResolveRepositoryReadConnectionArgs =>
  Schema.encodeSync(ResolveRepositoryReadConnectionArgsSchema)({
    repository: call.repository,
    repositoryImmutableId: call.maybeRepositoryImmutableId,
    sessionToken: call.sessionToken,
  });

/** Encodes a `ReadRepositorySubmodulesCall` into wire `ReadRepositorySubmodulesArgs`. */
export const encodeReadRepositorySubmodulesArgs = (call: ReadRepositorySubmodulesCall): ReadRepositorySubmodulesArgs =>
  Schema.encodeSync(ReadRepositorySubmodulesArgsSchema)({
    repository: call.repository,
    connector: call.connector,
    commit: call.maybeCommit,
    repositoryImmutableId: call.maybeRepositoryImmutableId,
    twoFactorApprovalId: call.maybeTwoFactorApprovalId,
    sessionToken: call.sessionToken,
  });

/**
 * Invokes `connectors:resolveRepositoryReadConnection` (or `<module>:resolveRepositoryReadConnection`) and strictly
 * decodes the response with `ResolveRepositoryReadConnectionResultSchema` (`onExcessProperty: "error"`).
 */
export const resolveRepositoryReadConnection = async (
  runner: RepositorySubmodulesQueryRunner,
  call: ResolveRepositoryReadConnectionCall,
  options: RepositorySubmodulesClientOptions = REPOSITORY_SUBMODULES_CLIENT_DEFAULTS,
): Promise<DecodedResolveRepositoryReadConnectionResult> => {
  const reference = connectorsResolveRepositoryReadConnectionReference(options.module);
  const raw = await runner.query(reference, encodeResolveRepositoryReadConnectionArgs(call));
  return Schema.decodeUnknownSync(ResolveRepositoryReadConnectionResultSchema, { onExcessProperty: "error" })(raw);
};

/**
 * Invokes `connectors:readRepositorySubmodules` (or `<module>:readRepositorySubmodules`) with an explicit `connector`
 * and strictly decodes and validates the response (zero excess fields, safe paths, canonical repos, exact commit SHAs).
 */
export const readRepositorySubmodules = async (
  runner: RepositorySubmodulesActionRunner,
  call: ReadRepositorySubmodulesCall,
  options: RepositorySubmodulesClientOptions = REPOSITORY_SUBMODULES_CLIENT_DEFAULTS,
): Promise<DecodedReadRepositorySubmodulesResult> => {
  if (Option.isSome(call.maybeCommit) && !isValidRepositorySubmoduleCommit(call.maybeCommit.value)) {
    throw new Error("Expected a 40-character lowercase hexadecimal commit SHA.");
  }
  const reference = connectorsReadRepositorySubmodulesReference(options.module);
  const raw = await runner.action(reference, encodeReadRepositorySubmodulesArgs(call));
  return decodeReadRepositorySubmodulesResult(raw, call.maybeCommit);
};

/**
 * Creates a reusable typed client for authoritative per-repository read connection selection and read-only submodule
 * metadata lookups over any minimal Convex runner (`ConvexHttpClient`, `convex-test`, or a `jive-daemon` proxy).
 */
export const createRepositorySubmodulesClient = (
  runner: RepositorySubmodulesRunner,
  options: RepositorySubmodulesClientOptions = REPOSITORY_SUBMODULES_CLIENT_DEFAULTS,
): RepositorySubmodulesClient => {
  const resolveConnectionReference = connectorsResolveRepositoryReadConnectionReference(options.module);
  const readSubmodulesReference = connectorsReadRepositorySubmodulesReference(options.module);
  return {
    resolveConnectionReference,
    readSubmodulesReference,
    resolveConnection: async (call) => await resolveRepositoryReadConnection(runner, call, options),
    readSubmodules: async (call) => await readRepositorySubmodules(runner, call, options),
  };
};

export type { ResolvedConnection };
