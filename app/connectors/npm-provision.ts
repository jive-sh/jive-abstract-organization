import type { FunctionReference, GenericActionCtx, GenericDataModel } from "convex/server"
import { jobHolder, PIPELINE_WORKFLOW_FILE, type PipelineJob } from "../ci-gate/claims"
import type { InstalledConnector } from "./inventory"
import type { RepositoryAccounts } from "./repository-accounts"

export const CI_NPM_PROVISION_PATH = "/ci/package-registry/provision"

type CreateReply =
  | { readonly status: "ready"; readonly resource: unknown }
  | { readonly status: "inProgress"; readonly retryAfterSeconds: number }
  | { readonly status: "personNeeded"; readonly reason: string; readonly url: string }
  | { readonly status: "passkeyApproval"; readonly reason: string; readonly url: string; readonly rpId: string; readonly passkeyId?: string }
  | { readonly status: "refused"; readonly reason: string }

interface NpmComponent {
  readonly packages: {
    readonly create: FunctionReference<"action", "public", {
      connection: string
      caller: { holder: string; organization: string }
      spec: {
        name: string
        access: "public"
        publishers: Array<{ repository: { owner: string; name: string }; workflowFile: string; environment: string }>
      }
    }, CreateReply>
  }
  readonly resource: {
    readonly instanceId: FunctionReference<"query", "public", { packageName: string }, string | null>
  }
}

const refused = (reason: string) => ({ status: "refused" as const, reason })

/**
 * The authenticated deploy job can provision only through its pinned npm connection. The component checks
 * the repository's existing publish grant and binding before it opens the credential. This route grants
 * nothing and derives the trusted publisher from signed GitHub claims, never from the request body.
 */
export const npmProvision = (input: {
  readonly organization: string
  readonly installed: ReadonlyArray<InstalledConnector>
  readonly components: Readonly<Record<string, object>>
  readonly repositoryAccounts?: Pick<RepositoryAccounts, "resolve">
  readonly npmProvisionOnUnprotectedRef?: boolean
}) => async (ctx: GenericActionCtx<GenericDataModel>, args: Record<string, unknown>, job: PipelineJob) => {
  const { packageName } = args
  if (Object.keys(args).length !== 1 || typeof packageName !== "string" || packageName.length === 0 || packageName.length > 214) return undefined

  const identity = await ctx.auth.getUserIdentity()
  if (input.npmProvisionOnUnprotectedRef !== true && identity?.["ref_protected"] !== true && identity?.["ref_protected"] !== "true") {
    return refused("The deploy job must run on a protected GitHub ref to provision npm packages.")
  }

  const mounts = input.installed.filter(({ identity }) => identity.system === "npm")
  if (mounts.length !== 1 || input.repositoryAccounts === undefined) {
    return refused("The organization must configure one npm connector and repository account pins.")
  }
  const mount = mounts[0]!.mount
  const component = input.components[mount] as NpmComponent | undefined
  if (component === undefined) return refused("The organization's npm connector is unavailable.")

  const { id, owner, name } = job.repository
  const connection = await input.repositoryAccounts.resolve(ctx, mount, { id, name: `${owner}/${name}` })
  if (connection === null) return refused("The repository has no pinned npm connection.")

  const result = await ctx.runAction(component.packages.create, {
    connection,
    caller: { holder: jobHolder(job), organization: input.organization },
    spec: {
      name: packageName,
      access: "public",
      publishers: [{ repository: { owner, name }, workflowFile: PIPELINE_WORKFLOW_FILE, environment: job.environment }],
    },
  })
  if (result.status === "personNeeded") return refused("npm requires interactive confirmation before provisioning can continue.")
  if (result.status === "passkeyApproval") return refused("npm requires passkey approval before provisioning can continue.")
  if (result.status !== "ready") return result
  const instanceId = await ctx.runQuery(component.resource.instanceId, { packageName })
  return instanceId === null
    ? refused("The npm connector did not record the provisioned package.")
    : { status: "ready" as const, instanceId, instance: { packageName } }
}
