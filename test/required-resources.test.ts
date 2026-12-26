import { describe, expect, mock, test } from "bun:test"
import { gitHost } from "jive-resource-provider-git-host"
import { githubIdentity } from "jive-connector-github"
import { requiredRepositoryFunctions } from "../app/connectors/required-repositories"
import { ORGANIZATION_REQUIRED_RESOURCES } from "../app/required-resources"
import { PLAIN } from "./github-pipeline"

const providers = [gitHost]

test("an organization requires its infra-as-code repository from the git host provider, and nothing else today", () => {
  expect(ORGANIZATION_REQUIRED_RESOURCES).toEqual([
    { name: "infrastructureRepository", provider: "git-host", type: "repository", label: "Infrastructure repository", deploysServer: true },
  ])
})

test.each(ORGANIZATION_REQUIRED_RESOURCES.map((resource) => ({ ...resource })))("$name names a resource type its provider defines", ({ provider, type }) => {
  const defined = providers.find((one) => one.kind === provider)
  expect(defined === undefined ? undefined : String(defined.kind)).toBe(provider)
  expect(Object.keys(defined?.resourceTypes ?? {})).toContain(type)
})

test("each required resource has its own name, so a record keyed by name holds one instance per resource", () => {
  const names = ORGANIZATION_REQUIRED_RESOURCES.map(({ name }) => name)
  expect(new Set(names).size).toBe(names.length)
})

describe("repository choices on the organization's server", () => {
  const organization = "acme"
  const owner = { issuer: "https://api.jive.sh", subject: "owner", organization, role: "owner" }
  const components = {
    github: { connection: { types: "types", forOrganization: "attached", allow: "allow" }, repositories: { list: "list", get: "get" } },
  }
  const actions = requiredRepositoryFunctions({
    organization,
    installed: [{ ...PLAIN, mount: "github", identity: githubIdentity }],
    components,
  })
  const listArgs = { resource: "infrastructureRepository", connection: "github:own" }

  function fixture(identity: typeof owner, failListing = false, input: {
    readonly account?: string
    readonly administers?: boolean
    readonly branch?: string
    readonly ownerId?: string | null
    readonly listed?: boolean
  } = {}) {
    const grants: Array<{ connection: string; organization: string; holder: string; grants: Array<unknown> }> = []
    const list = mock(async (_name: string, _args: unknown) => {
      if (failListing) throw new Error("Git host unavailable")
      return {
        status: "listed",
        resources: [
          ...(input.listed === false ? [] : [{ id: "octo/main", immutableId: "10", organization: "octo", name: "main", ownerImmutableId: "1", defaultBranch: "main" }]),
          { id: "octo/dev", organization: "octo", name: "dev", ownerImmutableId: "1", defaultBranch: "dev" },
          { id: "octo/fork", organization: "octo", name: "fork", ownerImmutableId: "2", defaultBranch: "main" },
        ],
      }
    })
    const ctx = {
      auth: { getUserIdentity: async () => identity },
      runQuery: async (name: string, args: { organization: string }) => name === "types"
        ? [{ provider: "git-host", type: "repository" }]
        : args.organization === organization ? [{ connection: "own", account: { id: input.account ?? "1", name: "octo" } }] : [],
      runMutation: async (name: string, args: (typeof grants)[number]) => {
        expect(name).toBe("allow")
        grants.push(args)
      },
      runAction: async (name: string, args: unknown) => name === "get" ? {
        status: "found", resource: {
          id: "octo/main", immutableId: "10", organization: "octo", name: "main",
          defaultBranch: input.branch ?? "main",
          ...(input.ownerId === null ? {} : { ownerImmutableId: input.ownerId ?? "1" }),
          ...(input.administers === undefined ? {} : { viewerCanAdminister: input.administers }),
        },
      } : await list(name, args),
    }
    const invoke = (args = listArgs) => (actions.repositoryChoices as unknown as { _handler: (context: typeof ctx, args: typeof listArgs) => Promise<unknown> })._handler(ctx, args)
    const verifyArgs = { ...listArgs, instance: "octo/main" }
    const verify = () => (actions.verifyRepositoryChoice as unknown as { _handler: (context: typeof ctx, args: typeof verifyArgs) => Promise<unknown> })._handler(ctx, verifyArgs)
    return { grants, invoke, list, verify }
  }

  test("the owner sees the repositories their account owns that deploy from main", async () => {
    const { grants, invoke, list } = fixture(owner)
    expect(await invoke()).toEqual({
      status: "listed", repositories: [{ id: "octo/main", name: "octo/main", defaultBranch: "main" }],
    })
    const issued = grants[0]!
    expect(issued).toMatchObject({ organization, connection: "own", grants: [{ resourceType: "repository", instance: "*", permission: "read" }] })
    expect(list).toHaveBeenCalledWith("list", { connection: "own", caller: { organization, holder: issued.holder }, parent: { organization: "octo" } })
    expect(grants).toEqual([issued, { ...issued, grants: [] }])
  })

  test("a member or another organization's connection gets no read grant", async () => {
    const member = fixture({ ...owner, role: "member" })
    const outsider = fixture(owner)
    expect(await member.invoke()).toMatchObject({ status: "refused" })
    expect(await outsider.invoke({ ...listArgs, connection: "github:foreign" })).toMatchObject({ status: "refused" })
    expect(member.grants).toEqual([])
    expect(outsider.grants).toEqual([])
    expect(member.list).not.toHaveBeenCalled()
    expect(outsider.list).not.toHaveBeenCalled()
  })

  test("a failed list revokes its grant", async () => {
    const { grants, invoke } = fixture(owner, true)
    await expect(invoke()).rejects.toThrow("Git host unavailable")
    expect(grants).toHaveLength(2)
    expect(grants[1]).toEqual({ ...grants[0], grants: [] })
  })

  test.each([
    { name: "its owner", input: {}, status: "verified" },
    { name: "an administrator the host reports", input: { account: "2", administers: true }, status: "verified" },
    { name: "another account", input: { account: "2" }, status: "refused" },
    { name: "an unknown owner", input: { ownerId: null, administers: true }, status: "refused" },
    { name: "a different default branch", input: { branch: "trunk" }, status: "refused" },
    { name: "a repository absent from the owner's list", input: { listed: false }, status: "refused" },
  ])("verify the choice against its Git host: $name", async ({ input, status }) => {
    const { grants, verify } = fixture(owner, false, input)
    const answer = await verify()
    expect(answer).toMatchObject({ status })
    if (status === "verified") expect(answer).toMatchObject({ repository: { id: "octo/main", immutableId: "10", ownerImmutableId: "1" } })
    expect(grants.at(-1)?.grants).toEqual([])
  })
})
