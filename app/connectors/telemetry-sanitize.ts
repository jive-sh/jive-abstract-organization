import { CONNECTOR_TELEMETRY_NAMESPACE } from "./telemetry-types";

export const VALID_STREAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_REASON_LENGTH = 256;

const stripControlChars = (value: string): string => {
  let cleaned = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const ch = code < 0x20 || code === 0x7f ? " " : value.charAt(index);
    cleaned += ch;
  }
  return cleaned.replace(/\s+/g, " ").trim();
};

const BEARER_PATTERN = /\bBearer\s+\S+/gi;
const URL_USERINFO_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/g;
const URL_QUERY_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s?#]+)\?[^\s#]*/g;
const KNOWN_TOKEN_PATTERN = /\b(?:jive_org|ghp|gho|ghs|ghu|github_pat|npm|mpl)_[A-Za-z0-9._-]+/g;
const SK_TOKEN_PATTERN = /\bsk-[A-Za-z0-9._-]+/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g;
const HEX_SECRET_PATTERN = /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g;
const BASE64_SECRET_PATTERN = /(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/=]*[+=])[A-Za-z0-9+/]{30,}={0,2}(?![A-Za-z0-9+/=])/g;
const MIXED_SECRET_PATTERN = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g;
const PLAIN_B64_PATTERN = /(?<=^|[\s"'=(:,;])(?=[A-Za-z0-9+/]*[A-Z])(?=[A-Za-z0-9+/]*[0-9/])[A-Za-z0-9+/]{32,}={0,2}(?=$|[\s"'),;])/g;

/**
 * Strips control characters/newlines, redacts bearer tokens, Jive/GitHub/npm/Maple/API prefixes, JWTs, URL userinfo
 * and query strings, and 32+ character hex/base64 runs, then caps the result at 256 characters.
 */
export const sanitizeReason = (reason: string): string => {
  let redacted = stripControlChars(reason);
  redacted = redacted.replace(BEARER_PATTERN, "Bearer [REDACTED]");
  redacted = redacted.replace(URL_USERINFO_PATTERN, "$1[REDACTED]@");
  redacted = redacted.replace(URL_QUERY_PATTERN, "$1?[REDACTED]");
  redacted = redacted.replace(KNOWN_TOKEN_PATTERN, "[REDACTED]");
  redacted = redacted.replace(SK_TOKEN_PATTERN, "[REDACTED]");
  redacted = redacted.replace(JWT_PATTERN, "[REDACTED]");
  redacted = redacted.replace(HEX_SECRET_PATTERN, "[REDACTED]");
  redacted = redacted.replace(BASE64_SECRET_PATTERN, "[REDACTED]");
  redacted = redacted.replace(MIXED_SECRET_PATTERN, "[REDACTED]");
  redacted = redacted.replace(PLAIN_B64_PATTERN, "[REDACTED]");
  if (redacted.length <= MAX_REASON_LENGTH) return redacted;
  return redacted.slice(0, MAX_REASON_LENGTH).trimEnd();
};

export const connectorLabelOf = (connectorSystem: string): string => {
  if (VALID_STREAM_NAME.test(connectorSystem)) return connectorSystem;
  return "runtime";
};

/** Validated log stream id (`connectors/<connector.system>`, fallback `connectors/runtime`). */
export const connectorLogStream = (connectorSystem: string): string => `${CONNECTOR_TELEMETRY_NAMESPACE}/${connectorLabelOf(connectorSystem)}`;
