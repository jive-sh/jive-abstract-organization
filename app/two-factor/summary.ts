import { Option, Predicate, Record } from "effect";
import type { TwoFactorActor } from "../../src/shared/organization-declaration";
import { sha256Hex } from "../session-sync/crypto";
import { toBase64Url } from "./webauthn";

/** Domain separation prefix for bound WebAuthn 2FA challenges. */
export const TWO_FACTOR_WEBAUTHN_CHALLENGE_PREFIX = "jive-2fa-v1:";

const MAX_CHANGE_SUMMARY_LENGTH = 200;
const MAX_INLINE_VALUE_LENGTH = 60;
const MAX_LISTED_PATHS = 3;
const MAX_LISTED_FIELDS = 5;

const TRANSPORT_ARG_KEYS: ReadonlySet<string> = new Set(["sessionToken", "twoFactorApprovalId"]);

const SENSITIVE_KEY_FRAGMENTS: ReadonlyArray<string> = [
  "secret",
  "token",
  "password",
  "passwd",
  "key",
  "auth",
  "cookie",
  "credential",
  "private",
  "bearer",
  "signature",
  "proof",
];

const textEncoder = new TextEncoder();

/** Deterministic canonical JSON serialization with recursively sorted object keys. */
export const canonicalJson = (value: unknown): string => {
  if (Predicate.isString(value)) return JSON.stringify(value);
  if (Predicate.isBoolean(value)) return value ? "true" : "false";
  if (Predicate.isNumber(value)) return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value instanceof Uint8Array) return JSON.stringify({ $bytes: toBase64Url(value) });
  if (value instanceof ArrayBuffer) return JSON.stringify({ $bytes: toBase64Url(new Uint8Array(value)) });
  if (Array.isArray(value)) {
    const items = value.map((item) => (Option.isNone(Option.fromUndefinedOr(item)) ? "null" : canonicalJson(item)));
    return `[${items.join(",")}]`;
  }
  if (Predicate.isObject(value)) {
    const entries = Object.entries(value)
      .filter(([, entryValue]) => Option.isSome(Option.fromUndefinedOr(entryValue)))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
};

const stripTransportArgs = (args: unknown): unknown => {
  const maybeArgs = Option.fromNullishOr(args);
  if (Option.isNone(maybeArgs)) return {};
  const value = maybeArgs.value;
  if (!Predicate.isObject(value) || Array.isArray(value)) return value;
  const cleaned: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (TRANSPORT_ARG_KEYS.has(key)) continue;
    if (Option.isNone(Option.fromUndefinedOr(entryValue))) continue;
    cleaned[key] = entryValue;
  }
  return cleaned;
};

/**
 * Deterministic lowercase hex SHA-256 digest of an action's arguments, excluding auth/approval transport fields
 * (`sessionToken`, `twoFactorApprovalId`) and sorting object keys recursively.
 */
export const hashActionArgs = async (args: unknown): Promise<string> => await sha256Hex(canonicalJson(stripTransportArgs(args)));

/** Full context bound into the cryptographic WebAuthn challenge signed by the approving passkey. */
export interface BoundWebAuthnChallengeInput {
  readonly organization: string;
  readonly challengeId: string;
  readonly challengeNonce: string;
  readonly actor: TwoFactorActor;
  readonly requestedBy: string;
  readonly approverAccountId: string;
  readonly provider: string;
  readonly resourceType: string;
  readonly connectorMount: string;
  readonly maybeConnectionId: Option.Option<string>;
  readonly instance: string;
  readonly permission: string;
  readonly functionName: string;
  readonly maybeStep: Option.Option<string>;
  readonly argsHash: string;
  readonly expiresAt: number;
}

/**
 * Derives the cryptographic WebAuthn challenge (`base64url(SHA-256("jive-2fa-v1:" + canonicalJson(...)))`) binding
 * organization, challenge identity and nonce, caller, approving account, action, resolved connection, target resource,
 * step, exact args digest, and expiry.
 */
export const computeBoundWebAuthnChallenge = async (input: BoundWebAuthnChallengeInput): Promise<string> => {
  const payload = canonicalJson({
    organization: input.organization,
    challengeId: input.challengeId,
    challengeNonce: input.challengeNonce,
    actor: input.actor,
    requestedBy: input.requestedBy,
    approverAccountId: input.approverAccountId,
    provider: input.provider,
    resourceType: input.resourceType,
    connectorMount: input.connectorMount,
    ...Record.getSomes({ connectionId: input.maybeConnectionId }),
    instance: input.instance,
    permission: input.permission,
    functionName: input.functionName,
    step: Option.getOrElse(input.maybeStep, () => ""),
    argsHash: input.argsHash,
    expiresAt: input.expiresAt,
  });
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(TWO_FACTOR_WEBAUTHN_CHALLENGE_PREFIX + payload)));
  return toBase64Url(digest);
};

/** Returns `true` when `key` may carry credentials, tokens, or other secret material and must be omitted from summaries. */
export const isSensitiveArgKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  return TRANSPORT_ARG_KEYS.has(key) || SENSITIVE_KEY_FRAGMENTS.some((fragment) => lower.includes(fragment));
};

const collapseWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

const truncateText = (text: string, maxLength: number): string => {
  const normalized = collapseWhitespace(text);
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
};

interface SanitizedValue {
  readonly value: unknown;
  readonly redactedCount: number;
}

const sanitizeValue = (value: unknown, depth: number): SanitizedValue => {
  if (depth > 6) return { value: "[nested]", redactedCount: 0 };
  if (Array.isArray(value)) {
    let redactedCount = 0;
    const items: Array<unknown> = [];
    for (const item of value) {
      const sub = sanitizeValue(item, depth + 1);
      redactedCount += sub.redactedCount;
      items.push(sub.value);
    }
    return { value: items, redactedCount };
  }
  if (Predicate.isObject(value)) {
    let redactedCount = 0;
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (TRANSPORT_ARG_KEYS.has(key)) continue;
      if (Option.isNone(Option.fromUndefinedOr(entryValue))) continue;
      if (isSensitiveArgKey(key)) {
        redactedCount += 1;
        continue;
      }
      const sub = sanitizeValue(entryValue, depth + 1);
      redactedCount += sub.redactedCount;
      out[key] = sub.value;
    }
    return { value: out, redactedCount };
  }
  return { value, redactedCount: 0 };
};

const extractPathList = (value: unknown): ReadonlyArray<string> => {
  if (!Array.isArray(value)) return [];
  const paths: Array<string> = [];
  for (const item of value) {
    if (Predicate.isString(item) && item.trim().length > 0) {
      paths.push(collapseWhitespace(item));
    } else if (Predicate.isObject(item) && !Array.isArray(item)) {
      const rawPath = item["path"];
      if (Predicate.isString(rawPath) && rawPath.trim().length > 0) {
        paths.push(collapseWhitespace(rawPath));
      }
    }
  }
  return paths;
};

const formatPathCount = (paths: ReadonlyArray<string>, singular: string, plural: string): string => {
  const label = paths.length === 1 ? singular : plural;
  const shown = paths.slice(0, MAX_LISTED_PATHS);
  const extra = paths.length - shown.length;
  const suffix = extra > 0 ? `, +${extra} more` : "";
  return `${paths.length} ${label}: ${shown.join(", ")}${suffix}`;
};

const maybeSummarizeCommitShape = (record: Readonly<Record<string, unknown>>): Option.Option<string> => {
  const hasFiles = Array.isArray(record["files"]);
  const hasDeletions = Array.isArray(record["deletions"]);
  const maybeBranch = Option.filter(Option.fromUndefinedOr(record["branch"]), (value): value is string => Predicate.isString(value) && value.trim().length > 0);
  const maybeTitle = Option.filter(Option.fromUndefinedOr(record["title"]), (value): value is string => Predicate.isString(value) && value.trim().length > 0);
  if (!hasFiles && !hasDeletions && (Option.isNone(maybeBranch) || Option.isNone(maybeTitle))) {
    return Option.none();
  }
  const filePaths = extractPathList(record["files"]);
  const deletionPaths = extractPathList(record["deletions"]);
  const prefix = Option.match(maybeBranch, {
    onNone: () => "Commit",
    onSome: (branch) => `Commit to ${truncateText(branch, 40)}`,
  });
  const titlePart = Option.match(maybeTitle, {
    onNone: () => "",
    onSome: (title) => `: "${truncateText(title, 60)}"`,
  });
  const details: Array<string> = [];
  if (filePaths.length > 0) {
    details.push(formatPathCount(filePaths, "file", "files"));
  } else if (hasFiles) {
    details.push("0 files");
  }
  if (deletionPaths.length > 0) {
    details.push(formatPathCount(deletionPaths, "deletion", "deletions"));
  }
  const detailPart = details.length > 0 ? ` (${details.join("; ")})` : "";
  return Option.some(truncateText(`${prefix}${titlePart}${detailPart}`, MAX_CHANGE_SUMMARY_LENGTH));
};

const formatSafeValue = (value: unknown): string => {
  if (Predicate.isString(value)) return JSON.stringify(truncateText(value, MAX_INLINE_VALUE_LENGTH));
  if (Predicate.isNumber(value) || Predicate.isBoolean(value)) return String(value);
  if (Array.isArray(value)) return `[${value.length} ${value.length === 1 ? "item" : "items"}]`;
  if (Predicate.isObject(value)) {
    const nestedKeys = Object.keys(value).sort();
    if (nestedKeys.length === 0) return "{}";
    const shown = nestedKeys.slice(0, 4).join(", ");
    const extra = nestedKeys.length > 4 ? `, +${nestedKeys.length - 4} more` : "";
    return `{${shown}${extra}}`;
  }
  return "empty";
};

const formatFieldEntries = (record: Readonly<Record<string, unknown>>): string => {
  const entries = Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const shown = entries.slice(0, MAX_LISTED_FIELDS).map(([key, entryValue]) => `${key}=${formatSafeValue(entryValue)}`);
  const extra = entries.length - shown.length;
  const suffix = extra > 0 ? `, +${extra} more` : "";
  return `${shown.join(", ")}${suffix}`;
};

/** Contextual metadata enabling natural human-sentence approval summaries for common resource actions. */
export interface ActionSummaryContext {
  readonly functionName: string;
  readonly actionLabel: string;
  readonly resourceType: string;
  readonly resourceTypeLabel: string;
  readonly targetLabel: string;
}

/** Input to `summarizeResourceAction`. */
export interface SummarizeResourceActionInput extends ActionSummaryContext {
  readonly args: unknown;
}

const nonEmptyStringField = (record: Readonly<Record<string, unknown>>, keys: ReadonlyArray<string>): Option.Option<string> => {
  for (const key of keys) {
    const raw = record[key];
    if (Predicate.isString(raw)) {
      const normalized = collapseWhitespace(raw);
      if (normalized.length > 0) return Option.some(normalized);
    }
  }
  return Option.none();
};

const numberOrStringField = (record: Readonly<Record<string, unknown>>, keys: ReadonlyArray<string>): Option.Option<string> => {
  for (const key of keys) {
    const raw = record[key];
    if (Predicate.isNumber(raw) && Number.isFinite(raw)) return Option.some(String(raw));
    if (Predicate.isString(raw)) {
      const normalized = collapseWhitespace(raw);
      if (normalized.length > 0) return Option.some(normalized);
    }
  }
  return Option.none();
};

const omitKeys = (record: Readonly<Record<string, unknown>>, excluded: ReadonlySet<string>): Readonly<Record<string, unknown>> => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (excluded.has(key)) continue;
    out[key] = value;
  }
  return out;
};

const humanizeIdentifierLower = (raw: string): string =>
  raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[-_./]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

const stripBranchRefPrefix = (branch: string): string => (branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch);

const resourceNoun = (context: ActionSummaryContext): string => {
  const fromType = humanizeIdentifierLower(context.resourceType);
  if (fromType.length > 0) return fromType;
  const fromLabel = collapseWhitespace(context.resourceTypeLabel).toLowerCase();
  return fromLabel.length > 0 ? fromLabel : "resource";
};

const maybeSummarizeWithContext = (record: Readonly<Record<string, unknown>>, redactedCount: number, context: ActionSummaryContext): Option.Option<string> => {
  const fnLower = context.functionName.trim().toLowerCase();
  const rtLower = context.resourceType.trim().toLowerCase();
  const redactedSuffix = redactedCount > 0 ? ` (${redactedCount} redacted)` : "";
  const noun = resourceNoun(context);

  const isPullContext = fnLower.includes("pull") || fnLower.includes("pr") || rtLower.includes("pull");
  const maybePrNum = numberOrStringField(record, ["pullNumber", "prNumber", "pullRequestNumber", "number"]);
  if (fnLower.includes("merge") && (isPullContext || Option.isSome(maybePrNum))) {
    const maybeBase = nonEmptyStringField(record, ["base", "baseBranch", "into", "targetBranch", "branch"]);
    const maybeTitle = nonEmptyStringField(record, ["commitTitle", "title"]);
    const maybeMethod = nonEmptyStringField(record, ["mergeMethod", "method"]);
    const subject = Option.match(maybePrNum, {
      onNone: () => "Merge pull request",
      onSome: (num) => `Merge pull request ${truncateText(num, 20)}`,
    });
    const intoPart = Option.match(maybeBase, {
      onNone: () => "",
      onSome: (base) => ` into ${truncateText(stripBranchRefPrefix(base), 40)}`,
    });
    let detailPart = "";
    if (Option.isSome(maybeMethod) && Option.isSome(maybeTitle)) {
      detailPart = ` (${truncateText(maybeMethod.value, 16)}: "${truncateText(maybeTitle.value, 50)}")`;
    } else if (Option.isSome(maybeTitle)) {
      detailPart = `: "${truncateText(maybeTitle.value, 60)}"`;
    } else if (Option.isSome(maybeMethod)) {
      detailPart = ` (${truncateText(maybeMethod.value, 16)})`;
    }
    return Option.some(truncateText(`${subject}${intoPart}${detailPart}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
  }

  const isDeleteVerb = fnLower === "delete" || fnLower === "remove" || fnLower.startsWith("delete") || fnLower.startsWith("remove");
  const isBranchContext = fnLower.includes("branch") || rtLower.includes("branch");
  if (isDeleteVerb && isBranchContext) {
    const maybeBranch = nonEmptyStringField(record, ["branch", "branchName", "ref", "name"]);
    if (Option.isSome(maybeBranch)) {
      const branch = truncateText(stripBranchRefPrefix(maybeBranch.value), 60);
      return Option.some(truncateText(`Delete branch ${branch}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  if (fnLower.includes("create") && isBranchContext) {
    const maybeBranch = nonEmptyStringField(record, ["branch", "branchName", "ref", "name"]);
    if (Option.isSome(maybeBranch)) {
      const branch = truncateText(stripBranchRefPrefix(maybeBranch.value), 60);
      const maybeFrom = nonEmptyStringField(record, ["from", "base", "baseBranch", "fromBranch", "sha"]);
      const fromPart = Option.match(maybeFrom, {
        onNone: () => "",
        onSome: (from) => ` from ${truncateText(stripBranchRefPrefix(from), 40)}`,
      });
      return Option.some(truncateText(`Create branch ${branch}${fromPart}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  if ((fnLower.includes("create") || fnLower.includes("open")) && isPullContext) {
    const maybeTitle = nonEmptyStringField(record, ["title"]);
    const maybeHead = nonEmptyStringField(record, ["head", "headBranch", "branch"]);
    const maybeBase = nonEmptyStringField(record, ["base", "baseBranch"]);
    const titlePart = Option.match(maybeTitle, {
      onNone: () => "",
      onSome: (title) => `: "${truncateText(title, 60)}"`,
    });
    const branchPart =
      Option.isSome(maybeHead) && Option.isSome(maybeBase)
        ? ` (${truncateText(stripBranchRefPrefix(maybeHead.value), 30)} -> ${truncateText(stripBranchRefPrefix(maybeBase.value), 30)})`
        : "";
    if (titlePart.length > 0 || branchPart.length > 0) {
      return Option.some(truncateText(`Create pull request${titlePart}${branchPart}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  if ((fnLower.includes("create") || fnLower.includes("publish")) && (fnLower.includes("release") || rtLower.includes("release"))) {
    const maybeTag = nonEmptyStringField(record, ["tagName", "tag", "version", "name"]);
    const maybeTitle = nonEmptyStringField(record, ["title", "releaseName"]);
    const verb = fnLower.includes("publish") ? "Publish" : "Create";
    if (Option.isSome(maybeTag)) {
      const titlePart = Option.match(maybeTitle, {
        onNone: () => "",
        onSome: (title) => (title === maybeTag.value ? "" : `: "${truncateText(title, 60)}"`),
      });
      return Option.some(truncateText(`${verb} release ${truncateText(maybeTag.value, 40)}${titlePart}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  const rawChanges = record["changes"];
  const hasChangesObject = Predicate.isObject(rawChanges) && !Array.isArray(rawChanges);
  const isUpdateVerb = fnLower === "update" || fnLower.startsWith("update") || fnLower.startsWith("set");
  if (hasChangesObject || (isUpdateVerb && fnLower.includes("setting"))) {
    const fields = hasChangesObject ? rawChanges : omitKeys(record, new Set(["id"]));
    if (Object.keys(fields).length > 0) {
      return Option.some(truncateText(`Update ${noun} settings: ${formatFieldEntries(fields)}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
    if (redactedCount > 0) {
      return Option.some(truncateText(`Update ${noun} settings${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  if (isUpdateVerb) {
    const fields = omitKeys(record, new Set(["id"]));
    if (Object.keys(fields).length > 0) {
      return Option.some(truncateText(`Update ${noun} settings: ${formatFieldEntries(fields)}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
    if (redactedCount > 0) {
      return Option.some(truncateText(`Update ${noun} settings${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  if (isDeleteVerb) {
    const subject = Option.getOrElse(nonEmptyStringField(record, ["name", "id", "path"]), () => context.targetLabel);
    if (subject.trim().length > 0) {
      return Option.some(truncateText(`Delete ${noun} ${truncateText(subject, 60)}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
    }
  }

  if (fnLower === "create") {
    const maybeSubject = nonEmptyStringField(record, ["name", "title", "id"]);
    const rest = omitKeys(record, new Set(["id", "name", "title"]));
    const prefix = Option.match(maybeSubject, {
      onNone: () => `Create ${noun}`,
      onSome: (subject) => `Create ${noun} ${truncateText(subject, 50)}`,
    });
    const detail = Object.keys(rest).length > 0 ? `: ${formatFieldEntries(rest)}` : "";
    return Option.some(truncateText(`${prefix}${detail}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
  }

  if (fnLower === "run" || fnLower === "deploy" || fnLower === "launch" || fnLower === "trigger") {
    const verb = fnLower.charAt(0).toUpperCase() + fnLower.slice(1);
    const rest = omitKeys(record, new Set(["id"]));
    const detail = Object.keys(rest).length > 0 ? `: ${formatFieldEntries(rest)}` : "";
    const target = context.targetLabel.trim().length > 0 ? ` ${truncateText(context.targetLabel, 50)}` : "";
    return Option.some(truncateText(`${verb} ${noun}${target}${detail}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH));
  }

  return Option.none();
};

/**
 * Produces a server-generated, plain-English summary of an action's arguments strictly free of secrets (bounded to
 * <= 200 characters). When `maybeContext` is supplied, common resource actions render natural human sentences while
 * falling back cleanly to the sanitized argument summary.
 */
export const summarizeActionArgs = (args: unknown, maybeContext: Option.Option<ActionSummaryContext> = Option.none()): string => {
  const maybeArgs = Option.fromNullishOr(args);
  if (Option.isNone(maybeArgs)) return "No arguments";
  const sanitized = sanitizeValue(maybeArgs.value, 0);
  if (!Predicate.isObject(sanitized.value) || Array.isArray(sanitized.value)) {
    return truncateText(formatSafeValue(sanitized.value), MAX_CHANGE_SUMMARY_LENGTH);
  }
  const record = sanitized.value;
  const maybeCommit = maybeSummarizeCommitShape(record);
  if (Option.isSome(maybeCommit)) return maybeCommit.value;

  if (Option.isSome(maybeContext)) {
    const maybeContextual = maybeSummarizeWithContext(record, sanitized.redactedCount, maybeContext.value);
    if (Option.isSome(maybeContextual)) return maybeContextual.value;
  }

  const rawChanges = record["changes"];
  if (Predicate.isObject(rawChanges) && !Array.isArray(rawChanges) && Object.keys(rawChanges).length > 0) {
    const maybeSubject = Option.orElse(
      Option.filter(Option.fromUndefinedOr(record["name"]), (value): value is string => Predicate.isString(value) && value.trim().length > 0),
      () => Option.filter(Option.fromUndefinedOr(record["id"]), (value): value is string => Predicate.isString(value) && value.trim().length > 0),
    );
    const prefix = Option.match(maybeSubject, {
      onNone: () => "Update",
      onSome: (subject) => `Update ${truncateText(subject, 40)}`,
    });
    const redactedSuffix = sanitized.redactedCount > 0 ? ` (${sanitized.redactedCount} redacted)` : "";
    return truncateText(`${prefix}: ${formatFieldEntries(rawChanges)}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH);
  }

  const keys = Object.keys(record);
  if (keys.length === 0) {
    return sanitized.redactedCount > 0 ? "Sensitive fields redacted" : "No arguments";
  }
  const redactedSuffix = sanitized.redactedCount > 0 ? ` (${sanitized.redactedCount} redacted)` : "";
  return truncateText(`${formatFieldEntries(record)}${redactedSuffix}`, MAX_CHANGE_SUMMARY_LENGTH);
};

/** Produces a contextual, secret-free human sentence summarizing a resource action for 2FA approval screens. */
export const summarizeResourceAction = (input: SummarizeResourceActionInput): string => summarizeActionArgs(input.args, Option.some(input));

const humanizeIdentifier = (raw: string): string => {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[-_./]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (spaced.length === 0) return "";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** Plain human-readable action label (e.g. `"commitSource"` -> `"Commit source"`). */
export const humanizeActionLabel = (functionName: string, permission: string): string => {
  const fromFn = humanizeIdentifier(functionName);
  if (fromFn.length > 0) return fromFn;
  const fromPerm = humanizeIdentifier(permission);
  return fromPerm.length > 0 ? fromPerm : "Action";
};

/** Plain human-readable resource type label, preferring connector schema `label` when available. */
export const humanizeResourceTypeLabel = (resourceType: string, maybeSchemaLabel: Option.Option<string>): string => {
  const maybeTrimmed = Option.filter(Option.map(maybeSchemaLabel, collapseWhitespace), (label) => label.length > 0);
  if (Option.isSome(maybeTrimmed)) return maybeTrimmed.value;
  const humanized = humanizeIdentifier(resourceType);
  return humanized.length > 0 ? humanized : "Resource";
};

const pluralizeLower = (word: string): string => {
  const lower = word.toLowerCase();
  if (lower.endsWith("s")) return lower;
  if (lower.endsWith("y") && !/[aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`;
  return `${lower}s`;
};

/** Clear human target label for an approval screen, never exposing raw `"*"`. */
export const humanizeTargetLabel = (input: {
  readonly instance: string;
  readonly resourceTypeLabel: string;
  readonly connectorMount: string;
  readonly maybeResourceName: Option.Option<string>;
}): string => {
  const trimmedInstance = input.instance.trim();
  if (trimmedInstance === "" || trimmedInstance === "*") {
    const trimmedType = input.resourceTypeLabel.trim();
    if (trimmedType.length > 0) {
      return `All ${pluralizeLower(trimmedType)}`;
    }
    return `Organization-wide (${input.connectorMount})`;
  }
  const maybeTrimmedName = Option.map(input.maybeResourceName, (name) => name.trim());
  const maybeNamed = Option.filter(maybeTrimmedName, (name) => name.length > 0);
  return Option.getOrElse(maybeNamed, () => trimmedInstance);
};
