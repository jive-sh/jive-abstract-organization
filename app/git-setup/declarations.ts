import { Option, Result, Schema } from "effect"
import { consistentRepositories, DeclaredRepositories, type DeclaredRepository } from "../../src/shared/repositories"
import { SOURCE_REPOSITORY_ID_VARIABLE, SOURCE_REPOSITORY_VARIABLE, sourceRepositoryOf } from "../dependencies/source-repository"

export type { DeclaredRepository }

const decode = Schema.decodeUnknownOption(DeclaredRepositories, { onExcessProperty: "error" })

/** Only the deployed package declares Git repositories. Never seed this list from CI or a connection. */
export function declaredRepositories(input: {
  readonly configuration: { readonly repositories?: unknown }
  readonly environment: Readonly<Record<string, string | undefined>>
}): Option.Option<readonly DeclaredRepository[]> {
  const { configuration, environment } = input
  const maybeList = decode(Object.hasOwn(configuration, "repositories") ? configuration.repositories : [])
  if (Option.isNone(maybeList)) return Option.none()

  // The managed bootstrap precedes the first source deployment. Once the deploy records
  // its own GitHub identity, the package cannot give that name or either ID a second meaning.
  if (environment[SOURCE_REPOSITORY_VARIABLE] !== undefined || environment[SOURCE_REPOSITORY_ID_VARIABLE] !== undefined) {
    const source = sourceRepositoryOf(environment)
    if (Result.isFailure(source) || !consistentRepositories([...maybeList.value, { host: "github.com", ...source.success }])) {
      return Option.none()
    }
  }
  return maybeList
}
