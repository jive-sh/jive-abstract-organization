import type { FunctionReturnType } from "convex/server"
import type { ConnectionApi } from "jive-abstract-connector"

type Accounts = FunctionReturnType<ConnectionApi<string>["forOrganization"]>

/** Resolve the exact attached account and enabled resource. The connector renews its access token on use. */
export function enabledAccount(attached: Accounts, connection: string, provider: string, type: string) {
  const matches = attached.filter((one) => one.connection === connection)
  const account = matches[0]
  if (matches.length !== 1 || !account?.account.id.trim() ||
      account.resources?.filter((one) => one.provider === provider && one.resourceType === type).length !== 1) return null
  return account
}
