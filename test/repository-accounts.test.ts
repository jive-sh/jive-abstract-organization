import { afterEach, beforeEach, expect, test } from "bun:test"
import { repositoryAccountFunctions } from "../app/connectors/repository-accounts"
import { organizationAccessAudience, WORKER_ISSUER } from "../app/worker-access/claims"
import { githubIdentity } from "jive-connector-github"
import { PLAIN } from "./github-pipeline"

const mount = "github"
const organization = "acme"
const alpha = { id: "1000", name: "acme/alpha" }
const beta = { id: "2000", name: "acme/beta" }
const name = "repositoryAccounts"
const sourceVariables = ["ORGANIZATION_SOURCE_REPOSITORY", "ORGANIZATION_SOURCE_REPOSITORY_ID", "ORGANIZATION_GITHUB_OWNER_ID"] as const
let previous: ReadonlyArray<string | undefined>
beforeEach(() => {
  previous = sourceVariables.map((key) => process.env[key])
  for (const key of sourceVariables) delete process.env[key]
})
afterEach(() => {
  for (const [index, key] of sourceVariables.entries()) {
    const value = previous[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function fixture() {
  const repo = repositoryAccountFunctions({
    organization, module: name, installed: [{ ...PLAIN, mount, identity: githubIdentity }],
    components: { [mount]: { connection: { forOrganization: "connections", activateAdditionalAccounts: "enable" } } },
    additionalAccountMounts: [mount],
  })
  const rows = new Map<string, Array<Record<string, string>>>()
  let accounts: string[] = []
  let active = false
  const ctx = {
    auth: { getUserIdentity: async () => ({ issuer: WORKER_ISSUER, tokenIdentifier: "member", subject: "actor",
      audience: organizationAccessAudience(organization), organization, role: "owner" }) },
    runQuery: async () => accounts.map((connection) => ({ connection })),
    runMutation: async () => { active = true },
    db: {
      query(table: string) {
        const read = rows.get(table) ?? []
        return {
          collect: async () => read,
          withIndex(_index: string, filter: (q: object) => unknown) {
            let selected = read
            const builder = { eq(field: string, value: string) { selected = selected.filter((row) => row[field] === value); return builder } }
            filter(builder)
            return { unique: async () => selected[0] ?? null, collect: async () => selected }
          },
        }
      },
      async insert(table: string, row: Record<string, string>) {
        const list = rows.get(table) ?? []
        list.push({ ...row, _id: table + list.length })
        rows.set(table, list)
      },
      async patch(id: string, values: Record<string, string>) {
        const row = [...rows.values()].flat().find(({ _id }) => _id === id)!
        Object.assign(row, values)
      },
    },
  }
  const invoke = (fn: "ensure" | "observe" | "reconcile" | "reassign", args: object, role: "member" | "owner" = "owner") =>
    (repo[fn] as any)._handler({ ...ctx, auth: { getUserIdentity: async () => ({ ...await ctx.auth.getUserIdentity(), role }) } }, args)
  return {
    invoke, attached: (...values: string[]) => { accounts = values },
    active: () => active,
    list: (selectedMount = mount) => repo.list(ctx as never, selectedMount),
    seedPin: (row: { mount: string; repositoryId: string; connection: string }) =>
      ctx.db.insert("repositoryConnectorAccounts", row),
    movePins: (input: { from: string; to: string }) => repo.movePins(ctx as never, input),
  }
}

test("moves the saved Pages account without changing the old choice or a conflicting destination choice", async () => {
  const f = fixture()
  const pages = "staticSiteHostGithubPages"
  await f.invoke("observe", alpha)
  await f.invoke("observe", beta)
  await f.seedPin({ mount: pages, repositoryId: alpha.id, connection: "selected" })
  await f.seedPin({ mount: pages, repositoryId: beta.id, connection: "fallback" })
  await f.seedPin({ mount: "github", repositoryId: beta.id, connection: "different" })
  const move = { from: `${pages}:selected`, to: "github:migrated" }
  await f.movePins(move)
  await f.movePins(move)
  await expect(f.movePins({ from: `${pages}:fallback`, to: "github:fallback-migrated" })).rejects.toThrow("different account saved")
  expect(await f.list(pages)).toEqual([
    { ...alpha, connectionId: `${pages}:selected` },
    { ...beta, connectionId: `${pages}:fallback` },
  ])
  expect(await f.list("github")).toEqual([
    { ...alpha, connectionId: "github:migrated" },
    { ...beta, connectionId: "github:different" },
  ])
})

test("observed repositories are pinned to the first account before another is admitted", async () => {
  const f = fixture()
  await f.invoke("observe", alpha)
  await f.invoke("observe", beta)
  f.attached("primary")
  await f.invoke("reconcile", { mount, activate: true })
  expect(f.active()).toBe(true)
  f.attached("secondary", "primary")
  expect(await f.invoke("ensure", { ...alpha, mount })).toBe("primary")
  expect(await f.invoke("ensure", { ...beta, mount })).toBe("primary")
  expect(await f.list()).toEqual([{ ...alpha, connectionId: `${mount}:primary` }, { ...beta, connectionId: `${mount}:primary` }])
})

test("only an owner may deliberately reassign one known repository to one of the mount's accounts", async () => {
  const f = fixture()
  f.attached("primary")
  await f.invoke("observe", alpha)
  await f.invoke("observe", beta)
  f.attached("primary", "secondary")
  const assignment = { mount, repositoryId: alpha.id, connectionId: `${mount}:secondary` }
  expect(await f.invoke("reassign", assignment, "member")).toBe(false)
  expect(await f.invoke("reassign", { ...assignment, repositoryId: "3000" })).toBe(false)
  expect(await f.invoke("reassign", { ...assignment, connectionId: "other:secondary" })).toBe(false)
  expect(await f.invoke("reassign", assignment)).toBe(true)
  expect(await f.invoke("ensure", { ...alpha, mount })).toBe("secondary")
  expect(await f.invoke("ensure", { ...beta, mount })).toBe("primary")
})

test("a disconnected pin is never replaced by the only remaining account", async () => {
  const f = fixture()
  f.attached("primary")
  expect(await f.invoke("ensure", { ...alpha, mount })).toBe("primary")
  f.attached("secondary")
  await f.invoke("reconcile", { mount, activate: true })
  expect(await f.invoke("ensure", { ...alpha, mount })).toBeNull()
  expect(await f.list()).toEqual([{ ...alpha, connectionId: `${mount}:primary` }])
})

test("a newly observed repository with multiple accounts waits for its own pin", async () => {
  const f = fixture()
  f.attached("first", "second")
  expect(await f.invoke("ensure", { ...alpha, mount })).toBeNull()
  expect(await f.list()).toEqual([{ ...alpha, connectionId: null }])
})
