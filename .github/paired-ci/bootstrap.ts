import { expect, expectTypeOf, test } from "bun:test"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType, type GenericQueryCtx } from "convex/server"
import { computeLauncherFunctions, taskMigration, type MigrationOwner } from "@jive-sh/workflow-platform"
import type { ComponentApi as Platform } from "@jive-sh/workflow-platform/component/_generated/component.js"
import { getRefusal } from "jive-abstract-connector"
import { gitHost, type GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host"
import { objectStore } from "jive-abstract-resource-provider-object-store"
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host"
import type { TaskWritePolicy } from "jive-abstract-organization/app/index.js"
import { githubGitHost, githubIdentity } from "jive-connector-github"
import type { ComponentApi as GitHub } from "jive-connector-github/_generated/component.js"
import { api, internal, type components } from "../src/convex/_generated/api"
import type { DataModel, Doc } from "../src/convex/_generated/dataModel"
import type { QueryCtx } from "../src/convex/_generated/server"
import { connectors, organization, workflowNames } from "../src/convex/installed"
import { organizationSshKey } from "../src/convex/connectors"
import { ensure, publicKey, sign } from "../src/convex/ssh"
import schema from "../src/convex/schema"

test("the default bootstrap mounts the packed GitHub provider and no workflows", () => {
  expect(organization).toBe("paired-studio")
  expect(workflowNames).toEqual([])
  expect(connectors).toEqual([{ mount: "github", identity: githubIdentity, gitHost: githubGitHost, requestedResources: true }])
  expect(githubGitHost.registration.name).toBe("registerOrganizationSshKey")
  expect(gitHost.connectionHooks.commitIdentity.requires).toBe("read")
  expect(gitHost.connectionHooks.checkoutTree.requires).toBe("read")
  expect(getRefusal.fields.code.value).toBe("accessDenied")
  expect(schema.tables.organizationSshKeys).toBeDefined()
  expect(ensure.isInternal && organizationSshKey.isInternal).toBe(true)
  expect(publicKey.isPublic && sign.isPublic).toBe(true)

  const modules = resolve("node_modules")
  const app = realpathSync(resolve(modules, "jive-abstract-organization/app"))
  const connector = "jive-abstract-connector"
  const provider = "jive-abstract-resource-provider-git-host"
  const github = resolve(modules, "jive-connector-github/dist")
  for (const from of [resolve(app, "connectors"), resolve(app, "ssh"), resolve(github, "component"), resolve(github, "git-host")]) {
    expect(Bun.resolveSync(provider, from)).toBe(resolve(modules, provider, "dist/index.js"))
    expect(Bun.resolveSync(connector, from)).toBe(resolve(modules, connector, "dist/index.js"))
  }
  expect(objectStore.resourceTypes.bucket.operations.listObjects.requires).toBe("read")
  expect(staticSiteHost.resourceTypes.site.operations.provision).toMatchObject({
    args: {}, requires: "administer", idempotent: true,
  })
  const siteProvider = "jive-abstract-resource-provider-static-site-host"
  expect(Bun.resolveSync(siteProvider, resolve(github, "component"))).toBe(resolve(modules, siteProvider, "dist/index.js"))
  for (const name of [provider, "jive-abstract-resource-provider-static-site-host", "jive-abstract-resource-provider-object-store"]) {
    expect(Bun.resolveSync(connector, resolve(modules, name, "dist"))).toBe(resolve(modules, connector, "dist/index.js"))
  }
  expect(Bun.resolveSync("@jive-sh/workflow-platform", resolve(app, "workflows")))
    .toBe(resolve(modules, "@jive-sh/workflow-platform/dist/index.js"))
})

test("the packed platform exposes task migration and compute against the generated component", () => {
  expect(typeof taskMigration).toBe("function")
  expect(typeof computeLauncherFunctions).toBe("function")
  expectTypeOf<Platform>().toExtend<Parameters<typeof taskMigration>[0]>()
  expectTypeOf<FunctionReturnType<Platform["tasks"]["migrationOwner"]>>().toEqualTypeOf<MigrationOwner>()
  expectTypeOf<Platform["worker"]["machineDemand"]>().toExtend<FunctionReference<"mutation", "internal">>()
})

// Refer to the generated declarations from a checked .ts file. The template skips library diagnostics.
test("the generated app API separates member actions from provisioning and uses the mounted component types", () => {
  expectTypeOf<keyof typeof components>().toEqualTypeOf<"github">()
  expectTypeOf<typeof components.github>().toEqualTypeOf<GitHub<"github">>()
  type Connection = typeof components.github.connection
  type Sites = typeof components.github.sites
  expectTypeOf<FunctionArgs<Sites["provision"]>>().toEqualTypeOf<FunctionArgs<Sites["get"]>>()
  type SiteReady<Reply> = Extract<Reply, { status: "ready" }>
  expectTypeOf<SiteReady<FunctionReturnType<Sites["provision"]>>>().toEqualTypeOf<SiteReady<FunctionReturnType<Sites["create"]>>>()
  type Read = Parameters<GitHostConnectionHooks["commitIdentity"]>[0]
  expectTypeOf<FunctionArgs<Connection["commitIdentity"]>["pin"]>().toEqualTypeOf<Read["pin"]>()
  expectTypeOf<FunctionArgs<Connection["checkoutTree"]>["pin"]>().toEqualTypeOf<Read["pin"]>()
  expectTypeOf<FunctionArgs<Connection["organizationSshRegistration"]>["lookup"]>().toEqualTypeOf<string>()
  expectTypeOf<FunctionArgs<Connection["ensureOrganizationSshKey"]>["authority"]>().toEqualTypeOf<string>()
  type Refusal = Extract<FunctionReturnType<typeof components.github.repositories.get>, { status: "refused" }>
  expectTypeOf<Refusal["code"]>().toEqualTypeOf<"accessDenied" | undefined>()
  expectTypeOf<keyof typeof api.ssh>().toEqualTypeOf<"publicKey" | "sign">()
  expectTypeOf<keyof typeof internal.ssh>().toEqualTypeOf<"ensure" | "lookup" | "sealedKey" | "store">()
  expectTypeOf<Extract<keyof typeof api.connectors, "organizationSshKey">>().toEqualTypeOf<never>()
  expectTypeOf<keyof typeof api.gitSetup>().toEqualTypeOf<"repositories" | "access" | "identity" | "tree">()
  expectTypeOf<keyof typeof api.namedResources>().toEqualTypeOf<"index" | "call">()
  expectTypeOf<keyof typeof api.repositoryAccounts>().toEqualTypeOf<"reassign">()
  expectTypeOf<FunctionArgs<typeof api.repositoryAccounts.reassign>>().toEqualTypeOf<{
    mount: string
    repositoryId: string
    connectionId: string
  }>()
  expectTypeOf<FunctionReturnType<typeof api.repositoryAccounts.reassign>>().toEqualTypeOf<boolean>()
  expectTypeOf<QueryCtx>().toEqualTypeOf<GenericQueryCtx<DataModel>>()
  expectTypeOf<Doc<"organizationSshKeys">["organizationId"]>().toEqualTypeOf<string>()
  type Ids = Platform["tasks"]["ids"]
  expectTypeOf<FunctionArgs<typeof api.workflowView.taskIds>>().toEqualTypeOf<FunctionArgs<Ids>>()
  expectTypeOf<FunctionReturnType<typeof api.workflowView.taskIds>>().toEqualTypeOf<FunctionReturnType<Ids>>()

  // The action accepts v.any(). Compare the decoded request that actually reaches the policy.
  type Move = Platform["tasks"]["moveTo"]
  type Write = Parameters<NonNullable<TaskWritePolicy["MoveTo"]>>[0]["write"]
  type Request = Extract<Write, { _tag: "MoveTo" }>
  expectTypeOf<Omit<Request, "_tag">>().toEqualTypeOf<Readonly<FunctionArgs<Move>>>()
  type Reply = FunctionReturnType<typeof api.workflows.writeTask>
  type Success = Extract<Reply, { status: "ok" }>["value"]
  type MoveResult = Exclude<Success, string> | Extract<Reply, { status: "active" }>
  expectTypeOf<MoveResult>().toEqualTypeOf<FunctionReturnType<Move>>()
  expect(getFunctionName(internal.connectors.organizationSshKey)).toBe("connectors:organizationSshKey")
  expect(getFunctionName(api.dependencies.changeConnector)).toBe("dependencies:changeConnector")
  expect(getFunctionName(api.repositoryAccounts.reassign)).toBe("repositoryAccounts:reassign")
  expect(getFunctionName(api.workflows.writeTask)).toBe("workflows:writeTask")
})
