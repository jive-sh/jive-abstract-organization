import { Option, Predicate, Result } from "effect";

/**
 * The environment variables that name the organization's own repository, the one its server is deployed from and the
 * only one Add connector and Add workflow commit to. The organization's deploy sets them from its own job's
 * `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID` and `GITHUB_REPOSITORY_OWNER_ID`, so nobody types them, and a deploy
 * from another repository can't point them elsewhere without also deploying this server from there.
 */
export const SOURCE_REPOSITORY_VARIABLE = "ORGANIZATION_SOURCE_REPOSITORY";
export const SOURCE_REPOSITORY_ID_VARIABLE = "ORGANIZATION_SOURCE_REPOSITORY_ID";
/** Shared with the CI gate, which reads the same owner from the same deploy. */
export const SOURCE_OWNER_ID_VARIABLE = "ORGANIZATION_GITHUB_OWNER_ID";

/** The branch the organization's pipeline deploys from, the only one a dependency is committed to. */
export const DEPLOYED_BRANCH = "main";

/** The organization's repository at its git host, by name and by the host's own lasting ids. */
export interface SourceRepository {
  /** `owner/name`, lowercased: the git host connector's repository id. */
  readonly id: string;
  readonly immutableId: string;
  readonly ownerImmutableId: string;
  readonly branch: string;
}

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const NUMERIC_ID = /^[1-9][0-9]{0,15}$/;

/** The repository the deploy recorded, or which variable is missing or malformed. */
export const sourceRepositoryOf = (env: Readonly<Record<string, unknown>>): Result.Result<SourceRepository, string> => {
  const wellFormed = (variable: string, form: RegExp) => Option.filter(Option.liftPredicate(Predicate.isString)(env[variable]), (value) => form.test(value));
  const maybeName = wellFormed(SOURCE_REPOSITORY_VARIABLE, NAME);
  const maybeImmutableId = wellFormed(SOURCE_REPOSITORY_ID_VARIABLE, NUMERIC_ID);
  const maybeOwnerImmutableId = wellFormed(SOURCE_OWNER_ID_VARIABLE, NUMERIC_ID);
  if (Option.isNone(maybeName))
    return Result.fail(`this server doesn't know its own repository yet (${SOURCE_REPOSITORY_VARIABLE}); the organization's deploy sets it`);
  if (Option.isNone(maybeImmutableId))
    return Result.fail(`this server doesn't know its repository's GitHub id yet (${SOURCE_REPOSITORY_ID_VARIABLE}); the organization's deploy sets it`);
  if (Option.isNone(maybeOwnerImmutableId))
    return Result.fail(`this server doesn't know its repository's owner id yet (${SOURCE_OWNER_ID_VARIABLE}); the organization's deploy sets it`);
  return Result.succeed({
    id: maybeName.value.toLowerCase(),
    immutableId: maybeImmutableId.value,
    ownerImmutableId: maybeOwnerImmutableId.value,
    branch: DEPLOYED_BRANCH,
  });
};
