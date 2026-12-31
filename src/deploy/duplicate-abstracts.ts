import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Array as Arr, Option, Predicate, Result, Schema } from "effect";

const JIVE_ABSTRACT_PACKAGE = /^(?:jive-abstract-|@jive-sh\/(?:jive-)?abstract-)/;
const PLATFORM_BINARY_SUFFIX = /-(?:darwin|linux|win32|windows)-(?:arm64|x64|ia32|arm)$/;

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const UnknownArray = Schema.Array(Schema.Unknown);
const JsonRecord = Schema.fromJsonString(UnknownRecord);
const decodeJsonRecordResult = Schema.decodeUnknownResult(JsonRecord);
const decodeJsonRecordOption = Schema.decodeUnknownOption(JsonRecord);

/** Source where a duplicate abstract copy was discovered. */
export type DuplicateAbstractSource = "bun.lock" | "node_modules";

/** A single resolved or installed copy of a Jive abstract package. */
export interface AbstractCopyLocation {
  /** Resolved version (for example `"0.32.0"`). */
  readonly version: string;
  /** Parent dependency chain (`[]` for a top-level copy, or `["jive-connector-convex"]` for a nested copy). */
  readonly parents: ReadonlyArray<string>;
  /** Lockfile key (for example `"jive-connector-convex/jive-abstract-connector"`) or relative path under `node_modules/`. */
  readonly path: string;
  /** Where this copy was observed (`"bun.lock"` or `"node_modules"`). */
  readonly source: DuplicateAbstractSource;
}

/** A Jive abstract package shipped with more than one copy. */
export interface DuplicateAbstractFinding {
  /** Abstract package name (for example `"jive-abstract-connector"` or `"@jive-sh/abstract-connector"`). */
  readonly packageName: string;
  /** All copies discovered for `packageName`, ordered top-level first then by parent chain and version. */
  readonly copies: ReadonlyArray<AbstractCopyLocation>;
}

/** Whether `packageName` is a Jive abstract package (`jive-abstract-*` or `@jive-sh/abstract-*`), excluding platform binary packages. */
export const isJiveAbstractPackage = (packageName: string): boolean => JIVE_ABSTRACT_PACKAGE.test(packageName) && !PLATFORM_BINARY_SUFFIX.test(packageName);

const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Option.exists(Option.fromNullishOr(value), (nonNull) => !Array.isArray(nonNull) && Schema.is(UnknownRecord)(nonNull));

const hasPlatformRestriction = (record: Readonly<Record<string, unknown>>): boolean =>
  Object.prototype.hasOwnProperty.call(record, "os") || Object.prototype.hasOwnProperty.call(record, "cpu");

const isWhitespace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\r" || ch === "\n";

const nextSignificantCharIndex = (input: string, start: number): number => {
  let index = start;
  while (index < input.length) {
    const ch = input.charAt(index);
    if (isWhitespace(ch)) {
      index += 1;
      continue;
    }
    if (ch === "/" && input.charAt(index + 1) === "/") {
      index += 2;
      while (index < input.length && input.charAt(index) !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && input.charAt(index + 1) === "*") {
      index += 2;
      while (index + 1 < input.length && !(input.charAt(index) === "*" && input.charAt(index + 1) === "/")) index += 1;
      index = Math.min(index + 2, input.length);
      continue;
    }
    return index;
  }
  return input.length;
};

/** Converts JSONC (with line/block comments and trailing commas, as emitted in `bun.lock`) into strict JSON. */
const stripJsoncCommentsAndTrailingCommas = (text: string): string => {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let output = "";
  let inString = false;
  let index = 0;
  while (index < input.length) {
    const ch = input.charAt(index);
    if (inString) {
      output += ch;
      if (ch === "\\" && index + 1 < input.length) {
        output += input.charAt(index + 1);
        index += 2;
        continue;
      }
      if (ch === '"') inString = false;
      index += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      output += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && input.charAt(index + 1) === "/") {
      index += 2;
      while (index < input.length && input.charAt(index) !== "\n") index += 1;
      continue;
    }
    if (ch === "/" && input.charAt(index + 1) === "*") {
      index += 2;
      while (index + 1 < input.length && !(input.charAt(index) === "*" && input.charAt(index + 1) === "/")) index += 1;
      index = Math.min(index + 2, input.length);
      continue;
    }
    if (ch === ",") {
      const nextChar = input.charAt(nextSignificantCharIndex(input, index + 1));
      if (nextChar === "}" || nextChar === "]") {
        index += 1;
        continue;
      }
    }
    output += ch;
    index += 1;
  }
  return output;
};

/** Splits a Bun lockfile `packages` key (such as `"@scope/a/@other/b"` or `"a/b"`) into npm package-name segments. */
const splitLockfilePackageKey = (key: string): ReadonlyArray<string> => {
  const parts = key.split("/");
  const segments: Array<string> = [];
  let index = 0;
  while (index < parts.length) {
    const maybePart = Arr.get(parts, index);
    if (Option.isNone(maybePart)) break;
    const part = maybePart.value;
    if (part.startsWith("@")) {
      const maybeNext = Arr.get(parts, index + 1);
      if (Option.isSome(maybeNext)) {
        segments.push(`${part}/${maybeNext.value}`);
        index += 2;
        continue;
      }
    }
    segments.push(part);
    index += 1;
  }
  return segments;
};

const parseResolutionIdentifier = (resolution: string, fallbackName: string): { readonly name: string; readonly version: string } => {
  const atIndex = resolution.indexOf("@", resolution.startsWith("@") ? 1 : 0);
  if (atIndex <= 0 || atIndex === resolution.length - 1) {
    return { name: fallbackName, version: resolution };
  }
  return { name: resolution.slice(0, atIndex), version: resolution.slice(atIndex + 1) };
};

const compareCopies = (left: AbstractCopyLocation, right: AbstractCopyLocation): number => {
  if (left.parents.length === 0 && right.parents.length > 0) return -1;
  if (left.parents.length > 0 && right.parents.length === 0) return 1;
  const parentOrder = left.parents.join(" > ").localeCompare(right.parents.join(" > "));
  if (parentOrder !== 0) return parentOrder;
  const versionOrder = left.version.localeCompare(right.version);
  if (versionOrder !== 0) return versionOrder;
  return left.path.localeCompare(right.path);
};

const collectDuplicateFindings = (copiesByPackage: ReadonlyMap<string, ReadonlyArray<AbstractCopyLocation>>): ReadonlyArray<DuplicateAbstractFinding> => {
  const findings: Array<DuplicateAbstractFinding> = [];
  for (const [packageName, copies] of copiesByPackage.entries()) {
    if (copies.length <= 1) continue;
    findings.push({ packageName, copies: [...copies].sort(compareCopies) });
  }
  return findings.sort((left, right) => left.packageName.localeCompare(right.packageName));
};

const recordCopy = (copiesByPackage: Map<string, Array<AbstractCopyLocation>>, packageName: string, copy: AbstractCopyLocation): void => {
  const maybeExisting = Option.fromUndefinedOr(copiesByPackage.get(packageName));
  if (Option.isNone(maybeExisting)) {
    copiesByPackage.set(packageName, [copy]);
  } else {
    maybeExisting.value.push(copy);
  }
};

/**
 * Inspects the JSONC contents of a `bun.lock` file and returns every Jive abstract package that appears more than once
 * (for example both top-level and nested under a connector or workflow package).
 */
export const findDuplicateAbstractsInBunLock = (lockfileText: string): Result.Result<ReadonlyArray<DuplicateAbstractFinding>, Error> => {
  const decoded = decodeJsonRecordResult(stripJsoncCommentsAndTrailingCommas(lockfileText));
  if (Result.isFailure(decoded)) {
    return Result.fail(new Error(`Could not parse bun.lock as JSONC: ${String(decoded.failure)}`));
  }
  const root = decoded.success;
  if (!Object.prototype.hasOwnProperty.call(root, "packages")) {
    return Result.succeed([]);
  }
  const rawPackages = root["packages"];
  if (!isPlainRecord(rawPackages)) {
    return Result.fail(new Error('Invalid bun.lock: "packages" must be an object.'));
  }

  const copiesByPackage = new Map<string, Array<AbstractCopyLocation>>();
  for (const [key, entry] of Object.entries(rawPackages)) {
    const segments = splitLockfilePackageKey(key);
    const maybeInstallName = Arr.last(segments);
    if (Option.isNone(maybeInstallName)) continue;
    const installName = maybeInstallName.value;
    if (PLATFORM_BINARY_SUFFIX.test(installName)) continue;

    let isPlatformPackage = false;
    let maybeResolution: Option.Option<string> = Option.none();
    if (Schema.is(UnknownArray)(entry)) {
      maybeResolution = Option.filter(Arr.get(entry, 0), Predicate.isString);
      for (let index = 1; index < entry.length; index += 1) {
        const maybeElement = Arr.get(entry, index);
        if (Option.isSome(maybeElement) && isPlainRecord(maybeElement.value) && hasPlatformRestriction(maybeElement.value)) {
          isPlatformPackage = true;
          break;
        }
      }
    }
    if (isPlatformPackage) continue;

    const maybeParsed = Option.map(maybeResolution, (resolution) => parseResolutionIdentifier(resolution, installName));
    const maybeAbstractName = isJiveAbstractPackage(installName)
      ? Option.some(installName)
      : Option.flatMap(maybeParsed, (parsed) => (isJiveAbstractPackage(parsed.name) ? Option.some(parsed.name) : Option.none()));
    if (Option.isNone(maybeAbstractName)) continue;

    const version = Option.match(maybeParsed, { onNone: () => "unknown", onSome: (parsed) => parsed.version });
    recordCopy(copiesByPackage, maybeAbstractName.value, {
      version,
      parents: segments.slice(0, -1),
      path: key,
      source: "bun.lock",
    });
  }

  return Result.succeed(collectDuplicateFindings(copiesByPackage));
};

const tryLstat = (targetPath: string): Option.Option<Stats> => {
  try {
    return Option.some(lstatSync(targetPath));
  } catch {
    return Option.none();
  }
};

const tryStat = (targetPath: string): Option.Option<Stats> => {
  try {
    return Option.some(statSync(targetPath));
  } catch {
    return Option.none();
  }
};

const tryRealpath = (targetPath: string): Option.Option<string> => {
  try {
    return Option.some(realpathSync(targetPath));
  } catch {
    return Option.none();
  }
};

const isInsideDirectory = (targetPath: string, rootPath: string): boolean => {
  const rel = relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

const parseBunStoreEntryOwner = (entryName: string): Option.Option<string> => {
  const atIndex = entryName.indexOf("@", entryName.startsWith("@") ? 1 : 0);
  if (atIndex <= 0) return Option.none();
  const rawName = entryName.slice(0, atIndex);
  if (rawName.startsWith("@")) {
    const plusIndex = rawName.indexOf("+");
    if (plusIndex > 1 && plusIndex < rawName.length - 1) {
      return Option.some(`${rawName.slice(0, plusIndex)}/${rawName.slice(plusIndex + 1)}`);
    }
  }
  return Option.some(rawName);
};

const readPackageManifestRecord = (packageDir: string): Option.Option<Readonly<Record<string, unknown>>> => {
  const manifestPath = join(packageDir, "package.json");
  if (!existsSync(manifestPath)) return Option.none();
  try {
    return decodeJsonRecordOption(readFileSync(manifestPath, "utf8"));
  } catch {
    return Option.none();
  }
};

/**
 * Walks `node_modules` inside `rootDir` (without following symlinks that escape `rootDir/node_modules`) and returns
 * every Jive abstract package that has more than one distinct physical copy installed.
 */
export const findDuplicateAbstractsInNodeModules = (rootDir: string): ReadonlyArray<DuplicateAbstractFinding> => {
  const nodeModulesDir = resolve(rootDir, "node_modules");
  if (!existsSync(nodeModulesDir)) return [];
  const maybeRealRoot = tryRealpath(nodeModulesDir);
  if (Option.isNone(maybeRealRoot)) return [];
  const realRoot = maybeRealRoot.value;

  const copiesByPackage = new Map<string, Array<AbstractCopyLocation>>();
  const seenRealPathsByPackage = new Map<string, Set<string>>();

  const recordInstalledCopy = (input: {
    readonly packageName: string;
    readonly dirPath: string;
    readonly realDir: string;
    readonly parents: ReadonlyArray<string>;
  }): void => {
    if (PLATFORM_BINARY_SUFFIX.test(input.packageName)) return;
    const maybeManifest = readPackageManifestRecord(input.dirPath);
    if (Option.isSome(maybeManifest) && hasPlatformRestriction(maybeManifest.value)) return;

    const maybeManifestName = Option.flatMap(maybeManifest, (manifest) => {
      const rawName = manifest["name"];
      return Predicate.isString(rawName) ? Option.some(rawName) : Option.none();
    });
    const maybeAbstractName = isJiveAbstractPackage(input.packageName)
      ? Option.some(input.packageName)
      : Option.filter(maybeManifestName, isJiveAbstractPackage);
    if (Option.isNone(maybeAbstractName)) return;

    const abstractName = maybeAbstractName.value;
    const maybeSeen = Option.fromUndefinedOr(seenRealPathsByPackage.get(abstractName));
    if (Option.isSome(maybeSeen)) {
      if (maybeSeen.value.has(input.realDir)) return;
      maybeSeen.value.add(input.realDir);
    } else {
      seenRealPathsByPackage.set(abstractName, new Set([input.realDir]));
    }

    const version = Option.match(
      Option.flatMap(maybeManifest, (manifest) => {
        const rawVersion = manifest["version"];
        return Predicate.isString(rawVersion) ? Option.some(rawVersion) : Option.none();
      }),
      { onNone: () => "unknown", onSome: (value) => value },
    );

    recordCopy(copiesByPackage, abstractName, {
      version,
      parents: input.parents,
      path: relative(rootDir, input.dirPath).split("\\").join("/"),
      source: "node_modules",
    });
  };

  const resolveContainedPackageDir = (pkgPath: string): Option.Option<string> => {
    const maybeEntryStat = tryLstat(pkgPath);
    if (Option.isNone(maybeEntryStat)) return Option.none();
    if (maybeEntryStat.value.isSymbolicLink()) {
      const maybeReal = tryRealpath(pkgPath);
      if (Option.isNone(maybeReal) || !isInsideDirectory(maybeReal.value, realRoot)) return Option.none();
      const maybeTargetStat = tryStat(maybeReal.value);
      return Option.exists(maybeTargetStat, (stat) => stat.isDirectory()) ? maybeReal : Option.none();
    }
    if (!maybeEntryStat.value.isDirectory()) return Option.none();
    return tryRealpath(pkgPath);
  };

  const walkNodeModules = (nmDir: string, parents: ReadonlyArray<string>, activeAncestors: ReadonlySet<string>): void => {
    const maybeRealNm = tryRealpath(nmDir);
    if (Option.isNone(maybeRealNm) || !isInsideDirectory(maybeRealNm.value, realRoot)) return;

    const visitPackage = (pkgName: string, pkgPath: string): void => {
      const maybeRealPkg = resolveContainedPackageDir(pkgPath);
      if (Option.isNone(maybeRealPkg)) return;
      const realPkg = maybeRealPkg.value;
      if (activeAncestors.has(realPkg)) return;

      recordInstalledCopy({ packageName: pkgName, dirPath: pkgPath, realDir: realPkg, parents });

      const nestedNm = join(pkgPath, "node_modules");
      if (existsSync(nestedNm)) {
        const nextAncestors = new Set(activeAncestors);
        nextAncestors.add(realPkg);
        walkNodeModules(nestedNm, [...parents, pkgName], nextAncestors);
      }
    };

    for (const entryName of readdirSync(nmDir).sort()) {
      if (entryName.startsWith(".")) continue;
      const entryPath = join(nmDir, entryName);
      if (entryName.startsWith("@")) {
        const maybeRealScope = resolveContainedPackageDir(entryPath);
        if (Option.isNone(maybeRealScope)) continue;
        for (const scopedName of readdirSync(entryPath).sort()) {
          visitPackage(`${entryName}/${scopedName}`, join(entryPath, scopedName));
        }
      } else {
        visitPackage(entryName, entryPath);
      }
    }
  };

  walkNodeModules(nodeModulesDir, [], new Set());

  const bunStoreDir = join(nodeModulesDir, ".bun");
  const maybeRealBunStore = existsSync(bunStoreDir) ? resolveContainedPackageDir(bunStoreDir) : Option.none();
  if (Option.isSome(maybeRealBunStore)) {
    const storeEntries = readdirSync(bunStoreDir).sort();
    const scanBunStore = (includeSelf: boolean): void => {
      for (const storeEntry of storeEntries) {
        const maybeOwner = parseBunStoreEntryOwner(storeEntry);
        if (Option.isNone(maybeOwner)) continue;
        const storeNm = join(bunStoreDir, storeEntry, "node_modules");
        if (!existsSync(storeNm)) continue;
        const inspectStoreEntry = (pkgName: string, pkgPath: string): void => {
          const isSelf = pkgName === maybeOwner.value;
          if (isSelf !== includeSelf) return;
          const maybeRealPkg = resolveContainedPackageDir(pkgPath);
          if (Option.isNone(maybeRealPkg)) return;
          const parents = isSelf ? [] : [maybeOwner.value];
          recordInstalledCopy({ packageName: pkgName, dirPath: pkgPath, realDir: maybeRealPkg.value, parents });
        };
        for (const entryName of readdirSync(storeNm).sort()) {
          if (entryName.startsWith(".")) continue;
          const entryPath = join(storeNm, entryName);
          if (entryName.startsWith("@")) {
            const maybeRealScope = resolveContainedPackageDir(entryPath);
            if (Option.isNone(maybeRealScope)) continue;
            for (const scopedName of readdirSync(entryPath).sort()) {
              inspectStoreEntry(`${entryName}/${scopedName}`, join(entryPath, scopedName));
            }
          } else {
            inspectStoreEntry(entryName, entryPath);
          }
        }
      }
    };
    scanBunStore(false);
    scanBunStore(true);
  }

  return collectDuplicateFindings(copiesByPackage);
};

/**
 * Checks an organization directory (`bun.lock` when present, plus `node_modules` for any additional installed duplicates)
 * for Jive abstract packages that appear more than once.
 */
export const findDuplicateAbstracts = (rootDir: string): Result.Result<ReadonlyArray<DuplicateAbstractFinding>, Error> => {
  const lockfilePath = resolve(rootDir, "bun.lock");
  const lockfileFindings: Array<DuplicateAbstractFinding> = [];
  if (existsSync(lockfilePath)) {
    const parsed = findDuplicateAbstractsInBunLock(readFileSync(lockfilePath, "utf8"));
    if (Result.isFailure(parsed)) return parsed;
    lockfileFindings.push(...parsed.success);
  }
  const reportedPackages = new Set(lockfileFindings.map((finding) => finding.packageName));
  const nodeModulesFindings = findDuplicateAbstractsInNodeModules(rootDir).filter((finding) => !reportedPackages.has(finding.packageName));
  const combined = [...lockfileFindings, ...nodeModulesFindings].sort((left, right) => left.packageName.localeCompare(right.packageName));
  return Result.succeed(combined);
};

/** Formats duplicate abstract findings into an actionable error message naming each abstract, version, and parent package. */
export const formatDuplicateAbstractFindings = (findings: ReadonlyArray<DuplicateAbstractFinding>): string => {
  const lines: Array<string> = ["Organization ships duplicate copies of Jive abstract package(s):"];
  for (const finding of findings) {
    const versions = [...new Set(finding.copies.map((copy) => copy.version))].sort();
    lines.push(`- ${finding.packageName} (${finding.copies.length} copies: ${versions.join(", ")}):`);
    for (const copy of finding.copies) {
      const location = copy.parents.length === 0 ? "top-level" : `nested under ${copy.parents.join(" > ")}`;
      lines.push(`  - ${copy.version} (${location} in ${copy.source})`);
    }
  }
  lines.push("Align dependencies onto one version of each Jive abstract, remove nested abstract entries from bun.lock, and re-run `bun install`.");
  return lines.join("\n");
};
