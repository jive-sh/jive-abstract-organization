import type { FunctionReturnType } from "convex/server"
import type { ConnectionApi } from "jive-abstract-connector"

type Accounts = FunctionReturnType<ConnectionApi<string>["forOrganization"]>

/** Both named operations and workflow bindings require one live account with the exact provider and type enabled. */
export function enabledAccount(attached: Accounts, connection: string, provider: string, type: string) {
  const matches = attached.filter((one) => one.connection === connection)
  const account = matches[0]
  if (matches.length !== 1 || !account?.account.id.trim() ||
      (account.expiresAt !== null && (!Number.isSafeInteger(account.expiresAt) || account.expiresAt <= Date.now())) ||
      account.resources?.filter((one) => one.provider === provider && one.resourceType === type).length !== 1) return null
  return account
}
