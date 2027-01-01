import { makeFunctionReference, type FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Schema } from "effect";
import { DEFAULT_CONNECTORS_MODULE } from "./connectors-on";

export { DEFAULT_CONNECTORS_MODULE };

/** Canonical public Convex action name for resolving a member's Git commit author (`connectors:resolveGitAuthor`). */
export const CONNECTORS_RESOLVE_GIT_AUTHOR_ACTION = `${DEFAULT_CONNECTORS_MODULE}:resolveGitAuthor` as const;

export const gitAuthorFieldValidator = v.union(v.literal("name"), v.literal("email"));
export type GitAuthorField = Infer<typeof gitAuthorFieldValidator>;

export const gitAuthorUnavailableCodeValidator = v.union(
  v.literal("missing_name"),
  v.literal("missing_email"),
  v.literal("missing_author"),
  v.literal("unverified_email"),
  v.literal("unsupported_connector"),
  v.literal("provider_unavailable"),
);
export type GitAuthorUnavailableCode = Infer<typeof gitAuthorUnavailableCodeValidator>;

/** Canonical `missing` fields paired with each `unavailable` code so callers never parse prose `reason`. */
export const GIT_AUTHOR_MISSING_BY_CODE: Readonly<Record<GitAuthorUnavailableCode, ReadonlyArray<GitAuthorField>>> = {
  missing_name: ["name"],
  missing_email: ["email"],
  missing_author: ["name", "email"],
  unverified_email: ["email"],
  unsupported_connector: [],
  provider_unavailable: [],
};

export const gitAuthorValidator = v.object({
  name: v.string(),
  email: v.string(),
});
export type GitAuthor = Infer<typeof gitAuthorValidator>;

export const resolveGitAuthorArgsFields = {
  owner: v.string(),
  connection: v.string(),
  sessionToken: v.string(),
};

/** Convex validator for the public `connectors:resolveGitAuthor` action arguments, shared between server and clients. */
export const resolveGitAuthorArgsValidator = v.object(resolveGitAuthorArgsFields);
export type ResolveGitAuthorArgs = Infer<typeof resolveGitAuthorArgsValidator>;

/**
 * Convex validator for the public `connectors:resolveGitAuthor` action response. Strictly whitelisted to author
 * metadata and typed status fields — never tokens, credentials, secrets, or signing material.
 */
export const resolveGitAuthorResultValidator = v.union(
  v.object({
    status: v.literal("resolved"),
    author: gitAuthorValidator,
    connectionId: v.string(),
    mount: v.string(),
  }),
  v.object({
    status: v.literal("unavailable"),
    code: gitAuthorUnavailableCodeValidator,
    missing: v.array(gitAuthorFieldValidator),
    reason: v.string(),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
export type ResolveGitAuthorResult = Infer<typeof resolveGitAuthorResultValidator>;

export const GitAuthorFieldSchema = Schema.Literals(["name", "email"]);

export const GitAuthorUnavailableCodeSchema = Schema.Literals([
  "missing_name",
  "missing_email",
  "missing_author",
  "unverified_email",
  "unsupported_connector",
  "provider_unavailable",
]);

export const GitAuthorSchema = Schema.Struct({
  name: Schema.String,
  email: Schema.String,
});

/** Effect Schema codec for `connectors:resolveGitAuthor` action arguments. */
export const ResolveGitAuthorArgsSchema = Schema.Struct({
  owner: Schema.String,
  connection: Schema.String,
  sessionToken: Schema.String,
});
export type DecodedResolveGitAuthorArgs = typeof ResolveGitAuthorArgsSchema.Type;

export const ResolveGitAuthorResolvedResultSchema = Schema.Struct({
  status: Schema.Literal("resolved"),
  author: GitAuthorSchema,
  connectionId: Schema.String,
  mount: Schema.String,
});
export type DecodedResolveGitAuthorResolvedResult = typeof ResolveGitAuthorResolvedResultSchema.Type;

export const ResolveGitAuthorUnavailableResultSchema = Schema.Struct({
  status: Schema.Literal("unavailable"),
  code: GitAuthorUnavailableCodeSchema,
  missing: Schema.Array(GitAuthorFieldSchema),
  reason: Schema.String,
});
export type DecodedResolveGitAuthorUnavailableResult = typeof ResolveGitAuthorUnavailableResultSchema.Type;

export const ResolveGitAuthorRefusedResultSchema = Schema.Struct({
  status: Schema.Literal("refused"),
  reason: Schema.String,
});
export type DecodedResolveGitAuthorRefusedResult = typeof ResolveGitAuthorRefusedResultSchema.Type;

/** Effect Schema codec for `connectors:resolveGitAuthor` responses (`resolved`, `unavailable`, and `refused`). */
export const ResolveGitAuthorResultSchema = Schema.Union([
  ResolveGitAuthorResolvedResultSchema,
  ResolveGitAuthorUnavailableResultSchema,
  ResolveGitAuthorRefusedResultSchema,
]);
export type DecodedResolveGitAuthorResult = typeof ResolveGitAuthorResultSchema.Type;

/** Typed Convex public action reference for `connectors:resolveGitAuthor` (or `<module>:resolveGitAuthor`). */
export type ConnectorsResolveGitAuthorReference = FunctionReference<"action", "public", ResolveGitAuthorArgs, ResolveGitAuthorResult>;

/** Returns a typed Convex function reference for `connectors:resolveGitAuthor` (or `<module>:resolveGitAuthor` for a custom module name). */
export const connectorsResolveGitAuthorReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsResolveGitAuthorReference =>
  makeFunctionReference<"action", ResolveGitAuthorArgs, ResolveGitAuthorResult>(`${module}:resolveGitAuthor`);

/** Default typed Convex function reference for `connectors:resolveGitAuthor`. */
export const connectorsResolveGitAuthor: ConnectorsResolveGitAuthorReference = connectorsResolveGitAuthorReference();

/**
 * Minimal Convex action runner accepted by `invokeResolveGitAuthor` and `createConnectorsResolveGitAuthorClient`.
 * Compatible with `ConvexHttpClient`, `convex-test`, and `jive-daemon` proxies.
 */
export interface ConnectorsResolveGitAuthorRunner {
  action(reference: ConnectorsResolveGitAuthorReference, args: ResolveGitAuthorArgs): Promise<unknown>;
}

/** Typed call input for resolving a verified Git commit author through `connectors:resolveGitAuthor`. */
export interface ResolveGitAuthorCall {
  readonly owner: string;
  readonly connection: string;
  readonly sessionToken: string;
}

export interface ConnectorsResolveGitAuthorClientOptions {
  /** Convex module exporting `connectorFunctions` (defaults to `DEFAULT_CONNECTORS_MODULE`, `"connectors"`). */
  readonly module: string;
}

export const CONNECTORS_RESOLVE_GIT_AUTHOR_CLIENT_DEFAULTS: ConnectorsResolveGitAuthorClientOptions = {
  module: DEFAULT_CONNECTORS_MODULE,
};

export interface ConnectorsResolveGitAuthorClient {
  readonly reference: ConnectorsResolveGitAuthorReference;
  readonly resolveGitAuthor: (call: ResolveGitAuthorCall) => Promise<DecodedResolveGitAuthorResult>;
}

/** Encodes a `ResolveGitAuthorCall` into wire `ResolveGitAuthorArgs` matching `resolveGitAuthorArgsValidator`. */
export const encodeResolveGitAuthorArgs = (call: ResolveGitAuthorCall): ResolveGitAuthorArgs =>
  Schema.encodeSync(ResolveGitAuthorArgsSchema)({
    owner: call.owner,
    connection: call.connection,
    sessionToken: call.sessionToken,
  });

/**
 * Invokes `connectors:resolveGitAuthor` (or `<module>:resolveGitAuthor`) through any minimal Convex action runner
 * (`ConvexHttpClient`, `convex-test`, or a `jive-daemon` proxy) and decodes the response with
 * `ResolveGitAuthorResultSchema`.
 */
export const invokeResolveGitAuthor = async (
  runner: ConnectorsResolveGitAuthorRunner,
  call: ResolveGitAuthorCall,
  options: ConnectorsResolveGitAuthorClientOptions = CONNECTORS_RESOLVE_GIT_AUTHOR_CLIENT_DEFAULTS,
): Promise<DecodedResolveGitAuthorResult> => {
  const reference = connectorsResolveGitAuthorReference(options.module);
  const raw = await runner.action(reference, encodeResolveGitAuthorArgs(call));
  return Schema.decodeUnknownSync(ResolveGitAuthorResultSchema)(raw);
};

/**
 * Creates a reusable typed client for resolving verified Git commit authors (`connectors:resolveGitAuthor`) over any
 * minimal Convex action runner (`ConvexHttpClient`, `convex-test`, or a `jive-daemon` proxy).
 */
export const createConnectorsResolveGitAuthorClient = (
  runner: ConnectorsResolveGitAuthorRunner,
  options: ConnectorsResolveGitAuthorClientOptions = CONNECTORS_RESOLVE_GIT_AUTHOR_CLIENT_DEFAULTS,
): ConnectorsResolveGitAuthorClient => {
  const reference = connectorsResolveGitAuthorReference(options.module);
  return {
    reference,
    resolveGitAuthor: async (call) => {
      const raw = await runner.action(reference, encodeResolveGitAuthorArgs(call));
      return Schema.decodeUnknownSync(ResolveGitAuthorResultSchema)(raw);
    },
  };
};
