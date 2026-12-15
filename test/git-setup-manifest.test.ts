import { expect, test } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { declaredRepositories } from "../app/git-setup/declarations"
import { decodeOrganizationManifest } from "../src/deploy/manifest"

const site = { host: "github.com", id: "acme/site", immutableId: "42", ownerImmutableId: "9" }
const other = { ...site, id: "acme/docs", immutableId: "43" }
const environment = {
  ORGANIZATION_SOURCE_REPOSITORY: "Acme/Site",
  ORGANIZATION_SOURCE_REPOSITORY_ID: "42",
  ORGANIZATION_GITHUB_OWNER_ID: "9",
}
const manifest = (repositories: unknown) => decodeOrganizationManifest(JSON.stringify({
  name: "acme-infrastructure", jive: { organization: { name: "acme", repositories }, cicd: {} },
}))

test("a package can declare repositories from multiple owners and hosts, with IDs scoped to a host", async () => {
  const repositories = [
    site, other, { ...other, id: "outside/docs", immutableId: "120", ownerImmutableId: "51" },
    { ...site, host: "git.example.com", id: "different/code", ownerImmutableId: "group:abc" },
  ]
  const config = await Effect.runPromise(manifest(repositories))
  expect(config.jive.organization.repositories).toEqual(repositories)
  expect(declaredRepositories({ configuration: config.jive.organization, environment })).toEqual(Option.some(repositories))
})

test("the manifest and the running organization both reject malformed, ambiguous or permission-bearing entries", async () => {
  for (const repositories of [
    null, site, ["acme/site"], [{ id: "acme/site" }], [{ ...site, ownerImmutableId: undefined }],
    [{ ...site, grant: "read" }], [{ ...site, connectionId: "github:one" }], [site, { ...site }],
    [site, { ...site, immutableId: "44" }], [site, { ...other, immutableId: "42" }],
    [site, { ...other, ownerImmutableId: "10" }], [site, { ...other, id: "different/docs" }],
    ...["GitHub.com", "https://github.com", "github.com/path", "a@github.com", "github.com.", "github..com", ""]
      .map((host) => [{ ...site, host }]),
    ...["Acme/Site", "acme", "acme/", "acme/..", "acme/code/other", "acme/%2e", "acme/\nsite"]
      .map((id) => [{ ...site, id }]),
    ...["", "0", "001", "12x", " 1", "1/2", "12345678901234567", 42]
      .flatMap((value) => [[{ ...site, immutableId: value }], [{ ...site, ownerImmutableId: value }]]),
  ]) {
    expect(Exit.isFailure(await Effect.runPromiseExit(manifest(repositories)))).toBe(true)
    expect(declaredRepositories({ configuration: { repositories }, environment: {} })).toEqual(Option.none())
  }
})

test("an exclusive deployment pin can corroborate a declaration but never adds one or assigns a different ID", () => {
  expect(declaredRepositories({ configuration: {}, environment })).toEqual(Option.some([]))
  expect(declaredRepositories({ configuration: { repositories: [other] }, environment })).toEqual(Option.some([other]))
  expect(declaredRepositories({ configuration: { repositories: [site] }, environment: {} })).toEqual(Option.some([site]))
  for (const changed of [
    { ORGANIZATION_SOURCE_REPOSITORY: "acme/other" },
    { ORGANIZATION_SOURCE_REPOSITORY_ID: "45" },
    { ORGANIZATION_GITHUB_OWNER_ID: "10" },
    { ORGANIZATION_SOURCE_REPOSITORY_ID: undefined },
  ]) {
    expect(declaredRepositories({
      configuration: { repositories: [site] }, environment: { ...environment, ...changed },
    })).toEqual(Option.none())
  }
})
