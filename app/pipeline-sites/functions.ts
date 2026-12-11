import type { RepositoryAccounts } from "../connectors/repository-accounts"
import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { actionGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric } from "convex/server"
import { v, type GenericId } from "convex/values"
import { DEFAULT_BRANCH_REF, PIPELINE_WORKFLOW_FILE, pipelineIdentitiesOf, type PipelineJob } from "../ci-gate/claims"
import type { InstalledConnector } from "../connectors/inventory"
import { callerArgument, callerOfCall } from "../connectors/caller"
import { ciArguments, ciOperation } from "../ci-gate/http"
import { LARGEST_ARCHIVE_BYTES, pipelineArchives } from "./archives"
import { pipelinePublications } from "./publications"
export { LARGEST_ARCHIVE_BYTES } from "./archives"

/**
 * A verified deploy publishes its own repository's site through the selected GitHub account. In repository-deploy
 * mode the route authorizes exactly one immutable Pages grant for a reserved holder that generic callers cannot
 * assume. The job never chooses a site ID or a connection and never receives the account's credential.
 *
 * The job asks for an upload address (`archiveUploadUrl`), posts its site there as a gzipped tar (at most
 * `LARGEST_ARCHIVE_BYTES`), publishes the stored archive (`publish`), then follows its revision (`publication`).
 */

const refused = (reason: string) => ({ status: "refused" as const, reason })

/** The GitHub Pages connector's component, as the functions here call it. */
interface PagesComponent {
  readonly connection: { readonly forOrganization: any; readonly allow: any }
  readonly sites: { readonly publish: any; readonly publication: any }
}

export const pipelineSiteFunctions = (input: {
  readonly organization: string
  /** The connectors the organization installs: only a job from one of its git host connectors' pipelines publishes. */
  readonly installed: ReadonlyArray<InstalledConnector>
  /** The mount that supplies the organization’s GitHub Pages account. */
  readonly mount: string
  readonly components: Readonly<Record<string, object>>
  /** The app module that exports these functions (`pipelineSites`), so its own internal reference can be made. */
  readonly module: string
} & (
  | { readonly repositoryDeploy: true; readonly repositoryAccounts: RepositoryAccounts }
  | { readonly repositoryDeploy?: false; readonly repositoryAccounts?: RepositoryAccounts }
)) => {
  const { organization } = input
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const component = input.components[input.mount] as PagesComponent | undefined
  if (component === undefined) throw new Error(`the GitHub Pages connector ${input.mount} has no component; convex.config.ts installs it with installConnectors`)
  const archiveSize = makeFunctionReference<"query", { archive: string }, number | null>(`${input.module}:archiveSize`)

  /** The job the CI gate lets in, and the organization's one GitHub Pages connection; a person's token is refused. */
  const gated = async (ctx: GenericActionCtx<GenericDataModel>) => {
    const who = await callerOfCall(ctx, { organization, pipelineIdentities })
    if (who.status !== "allowed") return refused(who.reason)
    if (who.caller.kind !== "job") return refused("a site is published by its repository's own deploy job, never a person")
    const job = who.caller.job
    const { id, owner, name } = job.repository
    const site = `${owner}/${name}`
    if (input.repositoryDeploy && (!/^[1-9][0-9]*$/.test(id) || !/^[1-9][0-9]*$/.test(job.repositoryOwnerId) ||
      job.workflowRef !== `${site}/.github/workflows/${PIPELINE_WORKFLOW_FILE}@${DEFAULT_BRANCH_REF}`)) {
      return refused("This Pages deploy must come from its repository's pipeline.yml on main.")
    }
    const connections: ReadonlyArray<{ readonly connection: string }> = await ctx.runQuery(component.connection.forOrganization, { organization })
    if (connections.length === 0) return refused("the organization has no GitHub Pages connection")
    if (input.repositoryAccounts === undefined && connections.length > 1) return refused("the organization has several GitHub Pages connections; a site is published through one")
    const connection = input.repositoryAccounts === undefined
      ? (connections.length === 1 ? connections[0]!.connection : null)
      : await input.repositoryAccounts.resolve(ctx, input.mount, { id, name: site })
    if (connection === null || !connections.some((attached) => attached.connection === connection)) return refused("Choose a GitHub Pages account for this repository.")
    const binding = input.repositoryDeploy ? { ownerId: job.repositoryOwnerId, connection } : undefined
    const caller = binding === undefined
      ? callerArgument(who.caller, organization)
      : { organization, holder: `pages-deploy:${binding.ownerId}:${id}` }
    return { status: "allowed" as const, repositoryId: id, site, caller, connection, ...(binding === undefined ? {} : { binding }) }
  }

  const archives = pipelineArchives(input.module)
  const publications = pipelinePublications(input.module)
  const publish = async (ctx: GenericActionCtx<GenericDataModel>, args: { archive: GenericId<"_storage">; message: string }): Promise<{ status: "published"; revision: string } | ReturnType<typeof refused>> => {
    const allowed = await gated(ctx)
    if (allowed.status !== "allowed") return allowed
    const { binding, caller, connection, repositoryId, site } = allowed
    const ticket = await ctx.runMutation(archives.claim, { storageId: args.archive, repositoryId, ...(binding === undefined ? {} : { binding }) })
    if (ticket === null) return refused("No available Pages archive is bound to this repository.")
    try {
      const size = await ctx.runQuery(archiveSize, { archive: args.archive })
      if (size === null) return refused("no archive of that id is stored")
      if (size > LARGEST_ARCHIVE_BYTES) return refused(`the archive is ${size} bytes; a site is at most ${LARGEST_ARCHIVE_BYTES}`)
      const archiveUrl = await ctx.storage.getUrl(args.archive)
      if (archiveUrl === null) return refused("no archive of that id is stored")
      if (binding !== undefined) {
        // Only this route can assume the reserved holder. It never changes a repository's ordinary grants.
        await ctx.runMutation(component.connection.allow, {
          connection, organization, holder: caller.holder,
          grants: [{ resourceType: "site", instance: site, permission: "publish", immutableId: repositoryId }],
        })
      }
      const published = await ctx.runAction(component.sites.publish, { connection, caller, id: site, archiveUrl, message: args.message }) as
        { status: "published"; revision: string } | { status: "missing" } | { status: "refused"; reason: string }
      if (published.status === "missing") return refused(`the repository ${site} has no GitHub Pages site`)
      if (published.status !== "published") return refused(published.reason)
      if (binding !== undefined) await ctx.runMutation(publications.record, { ...binding, repositoryId, revision: published.revision })
      return { status: "published", revision: published.revision }
    } finally {
      await ctx.runMutation(archives.dispose, { ticket })
    }
  }

  const publication = async (ctx: GenericActionCtx<GenericDataModel>, args: { revision: string }): Promise<{ status: "building" } | { status: "served" } | { status: "failed"; reason: string } | ReturnType<typeof refused>> => {
    const allowed = await gated(ctx)
    if (allowed.status !== "allowed") return allowed
    const { binding, repositoryId, site } = allowed
    if (binding !== undefined && !await ctx.runQuery(publications.contains, { ...binding, repositoryId, revision: args.revision })) {
      return refused("No recent Pages publication is bound to this repository and GitHub account.")
    }
    const state = await ctx.runAction(component.sites.publication, { connection: allowed.connection, caller: allowed.caller, id: site, revision: args.revision }) as
      { status: "building" } | { status: "served" } | { status: "failed"; reason: string } | { status: "missing" } | { status: "refused"; reason: string }
    if (state.status === "missing") return refused(`the repository ${site} has no GitHub Pages site, or no such revision`)
    return state
  }

  const functions = {
    /** An address the job posts its site's archive to once; Convex answers it with the stored archive's id. */
    archiveUploadUrl: mutationGeneric({
      args: {},
      handler: async () => refused("Request a Pages upload URL through /ci/pages/archive-upload-url."),
    }),
    /** Compatibility refusal for callers using the old Convex action. */
    publish: actionGeneric({
      args: { archive: v.id("_storage"), message: v.string() },
      handler: async () => refused("Publish a Pages archive through /ci/pages/publish."),
    }),
    publication: actionGeneric({
      args: { revision: v.string() },
      handler: async () => refused("Look up a Pages publication through /ci/pages/publication."),
    }),
    /** The stored archive's size in bytes, or null when none is stored under that id. Internal: `publish` reads it. */
    archiveSize: internalQueryGeneric({
      args: { archive: v.id("_storage") },
      handler: async (ctx, args): Promise<number | null> => (await ctx.db.system.get(args.archive))?.size ?? null,
    }),
  }

  return {
    ...functions,
    ...archives.mutations,
    ...publications.functions,
    upload: archives.upload,
    ci: {
      "/ci/pages/archive-upload-url": async (ctx: Parameters<typeof archives.issue>[0], args: Record<string, unknown>, job: PipelineJob) => {
        if (!ciArguments.empty(args)) return undefined
        if (!input.repositoryDeploy) return archives.issue(ctx, { repositoryId: job.repository.id })
        const allowed = await gated(ctx)
        if (allowed.status !== "allowed") return allowed
        const { repositoryId, binding } = allowed
        return archives.issue(ctx, { repositoryId, ...(binding === undefined ? {} : { binding }) })
      },
      "/ci/pages/publish": ciOperation(publish, { archive: ciArguments.string, message: (value) => typeof value === "string" }),
      "/ci/pages/publication": ciOperation(publication, { revision: ciArguments.string }),
    },
  }
}
