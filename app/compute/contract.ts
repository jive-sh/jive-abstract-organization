import type { ConnectorContract } from "@jive-sh/workflow-platform";
import { Option, Record, Schema } from "effect";

/** The resource-provider package whose version determines a compute connector's worker contract. */
export const COMPUTE_PROVIDER_PACKAGE = "jive-resource-provider-compute";

/** First `jive-resource-provider-compute` version defining stateless `createMachine`/`getMachine`/`destroyMachine`/`listMachines`. */
const MACHINE_CONTRACT_MIN_MAJOR = 0;
const MACHINE_CONTRACT_MIN_MINOR = 8;

const ConnectorPackageDependencies = Schema.Struct({
  dependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodeConnectorPackageDependencies = Schema.decodeUnknownOption(ConnectorPackageDependencies);

const COMPARATOR_PATTERN = /^(>=|>|<=|<|\^|~|=)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

interface ParsedComparator {
  readonly operator: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly hasPrerelease: boolean;
}

const parseComparator = (token: string): Option.Option<ParsedComparator> => {
  const maybeMatch = Option.fromNullOr(COMPARATOR_PATTERN.exec(token));
  if (Option.isNone(maybeMatch)) return Option.none();
  const maybeMajor = Option.fromUndefinedOr(maybeMatch.value[2]);
  const maybeMinor = Option.fromUndefinedOr(maybeMatch.value[3]);
  const maybePatch = Option.fromUndefinedOr(maybeMatch.value[4]);
  if (Option.isNone(maybeMajor) || Option.isNone(maybeMinor) || Option.isNone(maybePatch)) return Option.none();
  const major = Number(maybeMajor.value);
  const minor = Number(maybeMinor.value);
  const patch = Number(maybePatch.value);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return Option.none();
  return Option.some({
    operator: Option.getOrElse(Option.fromUndefinedOr(maybeMatch.value[1]), () => ""),
    major,
    minor,
    patch,
    hasPrerelease: Option.isSome(Option.fromUndefinedOr(maybeMatch.value[5])),
  });
};

const satisfiesMachineLowerBound = ({ operator, major, minor, patch, hasPrerelease }: ParsedComparator): boolean => {
  if (operator === "<" || operator === "<=") return false;
  if (major > MACHINE_CONTRACT_MIN_MAJOR) return true;
  if (major < MACHINE_CONTRACT_MIN_MAJOR) return false;
  if (minor > MACHINE_CONTRACT_MIN_MINOR) return true;
  if (minor < MACHINE_CONTRACT_MIN_MINOR) return false;
  // For `>0.8.0-rc.1`, values like `0.8.0-rc.2` are still below `0.8.0`; require stable `>= 0.8.0` or `patch > 0`.
  return patch > 0 || !hasPrerelease;
};

const comparatorSetGuaranteesMachineContract = (set: string): boolean => {
  const trimmed = set.trim();
  const tokens = trimmed.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return false;
  let hasLowerBound = false;
  for (const token of tokens) {
    const maybeParsed = parseComparator(token);
    if (Option.isNone(maybeParsed)) return false;
    if (satisfiesMachineLowerBound(maybeParsed.value)) hasLowerBound = true;
  }
  return hasLowerBound;
};

/**
 * Returns true only when `spec` (a `package.json` dependency version or range for `jive-resource-provider-compute`)
 * guarantees `>= 0.8.0`, the release that introduced the stateless machine contract. Fails closed (false -> `"bound"`)
 * for pre-0.8.0 versions, prereleases below 0.8.0, wildcards, workspace/link protocols, and unreadable ranges.
 */
export const isMachineContractProviderVersion = (spec: string): boolean => {
  const trimmed = spec.trim();
  if (trimmed.length === 0) return false;
  const branches = trimmed.split("||");
  return branches.length > 0 && branches.every(comparatorSetGuaranteesMachineContract);
};

export interface ComputeConnectorContractInput {
  /** The installed compute connector's `package.json` manifest. */
  readonly manifest: unknown;
  /** The system name declared by the installed compute connector's identity (`identity.system`). */
  readonly system: string;
}

/**
 * Determines which compute launcher contract an installed compute connector implements strictly from its own
 * `package.json` dependency on `jive-resource-provider-compute` — never from connector names:
 * - `>= 0.8.0`: `{ contract: "machine", system }` (stateless machine contract; launcher owns machine records)
 * - `< 0.8.0` or absent/unreadable: `{ contract: "bound" }` (legacy bound contract; safe rollback-preserving default)
 */
export const computeConnectorContract = (input: ComputeConnectorContractInput): ConnectorContract => {
  const system = input.system.trim();
  if (system.length === 0) return { contract: "bound" };
  const maybeDeps = decodeConnectorPackageDependencies(input.manifest);
  if (Option.isNone(maybeDeps)) return { contract: "bound" };
  const maybeDepVersion = Option.flatMap(maybeDeps.value.dependencies, Record.get(COMPUTE_PROVIDER_PACKAGE));
  const maybePeerVersion = Option.flatMap(maybeDeps.value.peerDependencies, Record.get(COMPUTE_PROVIDER_PACKAGE));
  const maybeVersion = Option.orElse(maybeDepVersion, () => maybePeerVersion);
  return Option.exists(maybeVersion, isMachineContractProviderVersion) ? { contract: "machine", system } : { contract: "bound" };
};
