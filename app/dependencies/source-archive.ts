import { Result } from "effect"
import { gunzipSync } from "fflate"
import { parseTar } from "nanotar"

/** What one archive of the organization's branch holds that adding a dependency reads. */
export interface SourceSnapshot {
  /** The commit the archive is of, which a new commit must be made on (`commitSource`'s `expectedHead`). */
  readonly commit: string
  /** The wanted files, by path from the repository's root; a wanted file the commit doesn't have is absent. */
  readonly files: Readonly<Record<string, string>>
  /** Every path the commit has, from the repository's root. */
  readonly paths: ReadonlyArray<string>
}

const COMMIT = /^[0-9a-f]{40}$/

/** An entry's attributes with the pax keys nanotar merges into them, which its type leaves out (git's `comment`). */
const paxAttributesOf = (entry: { readonly attrs?: object }): Readonly<Record<string, unknown>> => {
  const attributes: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entry.attrs ?? {})) attributes[key] = value
  return attributes
}

/**
 * Reads a git archive (`.tar.gz`) of one commit: the commit's id, which git writes into the archive's global pax header
 * (`git get-tar-commit-id` reads the same), and the `wanted` files. The archive's one top folder is dropped from each
 * path. An archive without the commit id, or with more than one top folder, is refused.
 */
export const readSourceArchive = (input: { readonly archive: Uint8Array; readonly wanted: ReadonlyArray<string> }): Result.Result<SourceSnapshot, string> => {
  let entries
  try {
    entries = parseTar(gunzipSync(input.archive))
  } catch {
    return Result.fail("the repository's archive couldn't be read")
  }
  const commit = entries.map((entry) => paxAttributesOf(entry)["comment"]).find((comment): comment is string => typeof comment === "string")
  if (commit === undefined || !COMMIT.test(commit)) return Result.fail("the repository's archive doesn't say which commit it is")
  const tops = new Set(entries.map((entry) => entry.name.split("/")[0]))
  if (tops.size !== 1) return Result.fail("the repository's archive isn't one folder")
  const files: Record<string, string> = {}
  const paths: Array<string> = []
  for (const entry of entries) {
    if (entry.type !== "file") continue
    const path = entry.name.split("/").slice(1).join("/")
    paths.push(path)
    if (input.wanted.includes(path)) files[path] = new TextDecoder().decode(entry.data ?? new Uint8Array())
  }
  return Result.succeed({ commit, files, paths })
}
