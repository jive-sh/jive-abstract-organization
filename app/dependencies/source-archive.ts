import { Array, Option, Predicate, Result } from "effect";
import { gunzipSync } from "fflate";
import { parseTar, type ParsedTarFileItem } from "nanotar";

/** What one archive of the organization's branch holds that adding a dependency reads. */
export interface SourceSnapshot {
  /** The commit the archive is of, which a new commit must be made on (`commitSource`'s `expectedHead`). */
  readonly commit: string;
  /** The wanted files, by path from the repository's root; a wanted file the commit doesn't have is absent. */
  readonly files: Readonly<Record<string, string>>;
  /** Every path the commit has, from the repository's root. */
  readonly paths: ReadonlyArray<string>;
}

const COMMIT = /^[0-9a-f]{40}$/;
/** What git wrote in an entry's pax header. nanotar merges its keys into the attributes, whose type leaves them out. */
const findComment = (entry: ParsedTarFileItem): Option.Option<string> =>
  Option.flatMap(Option.fromUndefinedOr(entry.attrs), (attributes: object) =>
    Predicate.hasProperty(attributes, "comment") ? Option.liftPredicate(Predicate.isString)(attributes.comment) : Option.none(),
  );

const readEntries = (archive: Uint8Array): Result.Result<ReadonlyArray<ParsedTarFileItem>, string> =>
  Result.try({ try: () => parseTar(gunzipSync(archive)), catch: () => "the repository's archive couldn't be read" });

/**
 * Reads a git archive (`.tar.gz`) of one commit: the commit's id, which git writes into the archive's global pax header
 * (`git get-tar-commit-id` reads the same), and the `wanted` files. The archive's one top folder is dropped from each
 * path. An archive without the commit id, or with more than one top folder, is refused.
 */
export const readSourceArchive = ({
  archive,
  wanted,
}: {
  readonly archive: Uint8Array;
  readonly wanted: ReadonlyArray<string>;
}): Result.Result<SourceSnapshot, string> =>
  Result.gen(function* () {
    const entries = yield* readEntries(archive);
    const maybeCommit = Option.filter(Array.head(Array.getSomes(entries.map(findComment))), (comment) => COMMIT.test(comment));
    const commit = yield* Result.fromOption(maybeCommit, () => "the repository's archive doesn't say which commit it is");
    if (new Set(entries.flatMap(({ name }) => name.split("/", 1))).size !== 1) return yield* Result.fail("the repository's archive isn't one folder");
    const files = entries
      .filter((entry) => Option.contains(Option.fromUndefinedOr(entry.type), "file"))
      .map((entry) => ({ path: entry.name.split("/").slice(1).join("/"), maybeData: Option.fromUndefinedOr(entry.data) }));
    const textOf = (maybeData: Option.Option<Uint8Array>): string =>
      Option.getOrElse(
        Option.map(maybeData, (data) => new TextDecoder().decode(data)),
        () => "",
      );
    return {
      commit,
      paths: files.map(({ path }) => path),
      files: Object.fromEntries(files.filter(({ path }) => wanted.includes(path)).map(({ path, maybeData }) => [path, textOf(maybeData)])),
    };
  });
