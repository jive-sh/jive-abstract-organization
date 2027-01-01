import { Option, Schema } from "effect";
import type { SourceRepository } from "./source-repository";

/** What GitHub says of a repository, as far as it tells one from another. */
const Metadata = Schema.Struct({
  id: Schema.Number,
  owner: Schema.Struct({ id: Schema.Number }),
  full_name: Schema.String,
  default_branch: Schema.String,
  private: Schema.Boolean,
});
/** A branch that points at a commit. */
const Branch = Schema.Struct({ object: Schema.Struct({ type: Schema.Literal("commit"), sha: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)) }) });

/** The deployment repository is public. Resolve its exact head without handling the pinned account's credential. */
export async function findPublicSourceHead(repository: SourceRepository): Promise<Option.Option<string>> {
  const api = "https://api.github.com";
  const options = {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Jive organization" },
    redirect: "error" as const,
    signal: AbortSignal.timeout(10_000),
  };
  try {
    const metadata = await fetch(`${api}/repositories/${repository.immutableId}`, options);
    if (!metadata.ok) return Option.none();
    const isRecorded = Option.exists(
      Schema.decodeUnknownOption(Metadata)(await metadata.json()),
      (found) =>
        String(found.id) === repository.immutableId &&
        String(found.owner.id) === repository.ownerImmutableId &&
        found.full_name.toLowerCase() === repository.id &&
        found.default_branch === repository.branch &&
        !found.private,
    );
    if (!isRecorded) return Option.none();
    const ref = await fetch(`${api}/repos/${repository.id}/git/ref/heads/${encodeURIComponent(repository.branch)}`, options);
    if (!ref.ok) return Option.none();
    return Option.map(Schema.decodeUnknownOption(Branch)(await ref.json()), ({ object }) => object.sha);
  } catch {
    // Unreachable, too slow or no JSON: nothing is committed on a head nobody could verify.
    return Option.none();
  }
}
