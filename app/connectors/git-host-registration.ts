import { createFunctionHandle, makeFunctionReference, type FunctionReference, type GenericActionCtx, type GenericDataModel } from "convex/server"
import type { GitHostComponentApi, GitHostConnectionHooks } from "jive-abstract-resource-provider-git-host"

type PinnedRead = Parameters<GitHostConnectionHooks["commitIdentity"]>[0]
type Registered = { status: "registered"; accountId: string; organizationId: string; publicKey: string }
type Evidence = Registered | { status: "authorizationRequired" } | { status: "refused"; reason: string }
type Registration = FunctionReference<"action", "internal", PinnedRead & { lookup: string }, Evidence>
export const organizationKeyLookup = makeFunctionReference<"query", {}, { organizationId: string; publicKey: string } | null>("ssh:lookup")

/** A connection receipt never establishes current registration. Require both key purposes on this account on every use. */
export async function registeredForGit(input: {
  ctx: GenericActionCtx<GenericDataModel>
  host: GitHostComponentApi & { connection: { organizationSshRegistration?: Registration } }
  read: PinnedRead
  expected: Omit<Registered, "status">
}) {
  const { ctx, host, read, expected } = input
  const check = host.connection.organizationSshRegistration
  if (!check) return false
  const result = await ctx.runAction(check, { ...read, lookup: await createFunctionHandle(organizationKeyLookup) })
  return result?.status === "registered" && result.accountId === expected.accountId &&
    result.organizationId === expected.organizationId && result.publicKey === expected.publicKey
}
