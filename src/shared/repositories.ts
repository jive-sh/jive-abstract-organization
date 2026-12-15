import { Schema } from "effect"
import { gitHost } from "jive-abstract-resource-provider-git-host"

const repositoryId = gitHost.resourceTypes.repository.id
const hostId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/))
const githubId = /^[1-9][0-9]{0,15}$/
const Repository = Schema.Struct({
  host: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/), Schema.makeFilter((host) => Schema.is(Schema.DomainName)(host))),
  id: Schema.String.check(Schema.makeFilter((id) => repositoryId.parse(id)?.id === id)),
  immutableId: hostId,
  ownerImmutableId: hostId,
})
export type DeclaredRepository = typeof Repository.Type

/** A deployment pin can corroborate a declaration, but cannot add a repository to the list. */
export function consistentRepositories(repositories: readonly DeclaredRepository[]): boolean {
  const names = new Map<string, string>()
  const ids = new Map<string, string>()
  const owners = new Map<string, string>()
  const logins = new Map<string, string>()
  for (const { host, id, immutableId, ownerImmutableId } of repositories) {
    const owner = id.slice(0, id.indexOf("/"))
    const nameKey = host + "/" + id
    const idKey = host + "/" + immutableId
    const loginKey = host + "/" + owner
    const ownerKey = host + "/" + ownerImmutableId
    if ((names.has(nameKey) && names.get(nameKey) !== immutableId) ||
        (ids.has(idKey) && ids.get(idKey) !== id) ||
        (owners.has(loginKey) && owners.get(loginKey) !== ownerImmutableId) ||
        (logins.has(ownerKey) && logins.get(ownerKey) !== owner)) return false
    names.set(nameKey, immutableId)
    ids.set(idKey, id)
    owners.set(loginKey, ownerImmutableId)
    logins.set(ownerKey, owner)
  }
  return true
}

// Preserve unrecognized fields until the size check so a misspelled pin or a purported
// grant fails here. The surrounding package manifest intentionally allows unrelated fields.
const Declaration = Schema.StructWithRest(Repository, [Schema.Record(Schema.String, Schema.Unknown)]).check(
  Schema.isMaxProperties(Object.keys(Repository.fields).length),
  Schema.makeFilter(({ host, immutableId, ownerImmutableId }) =>
    host !== "github.com" || (githubId.test(immutableId) && githubId.test(ownerImmutableId))),
)
export const DeclaredRepositories = Schema.Array(Declaration).check(
  Schema.isUnique(),
  Schema.makeFilter(consistentRepositories, { expected: "consistent repository and owner IDs for each Git host" }),
)
