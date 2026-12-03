import type { RepositoryAccounts } from "../connectors/repository-accounts"
import type { GenericActionCtx, GenericDataModel } from "convex/server"
import { actionGeneric, internalQueryGeneric, makeFunctionReference, mutationGeneric } from "convex/server"
import { v, type GenericId } from "convex/values"
import type { PipelineJob } from "../ci-gate/claims"
import { callerArgument, callerOfCall } from "../connectors/caller"
import { ciArguments, ciOperation } from "../ci-gate/http"
import { LARGEST_ARCHIVE_BYTES, pipelineArchives } from "./archives"
export { LARGEST_ARCHIVE_BYTES } from "./archives"

/**
 * Publishing a repository's static site from its own deploy job, through the CI gate and the organization's GitHub
 * Pages connector (`jive-connector-static-site-host-github-pages`). The site is always the job's own repository, from
 * its token's `repository` claim, never an argument: a job publishes only its own repository's site, and only once an
 * owner has granted its repository (`repository:<GitHub repository id>`) `publish` on that site. The connection's
 * GitHub token stays inside the connector; the job holds no GitHub credential.
 *
 * The job asks for an upload address (`archiveUploadUrl`), posts its site there as a gzipped tar (at most
 * `LARGEST_ARCHIVE_BYTES`), publishes the stored archive (`publish`), then follows its revision (`publication`).
 */

const refused = (reason: string) => ({ status: "refused" as const, reason })

/** The GitHub Pages connector's component, as the functions here call it. */
interface PagesComponent {
  readonly connection: { readonly forOrganization: any }
  readonly sites: { readonly publish: any; readonly publication: any }
}

export const pipelineSiteFunctions = (input: {
  readonly organization: string
  /** The name the GitHub Pages connector is mounted under (`staticSiteHostGithubPages`). */
  readonly mount: string
  readonly components: Readonly<Record<string, object>>
  /** The app module that exports these functions (`pipelineSites`), so its own internal reference can be made. */
  readonly module: string
  readonly repositoryAccounts?: RepositoryAccounts
}) => {
  const { organization } = input
  const component = input.components[input.mount] as PagesComponent | undefined
  if (component === undefined) throw new Error(`the GitHub Pages connector ${input.mount} has no component; convex.config.ts installs it with installConnectors`)
  const archiveSize = makeFunctionReference<"query", { archive: string }, number | null>(`${input.module}:archiveSize`)

  /** The job the CI gate lets in, and the organization's one GitHub Pages connection; a person's token is refused. */
  const gated = async (ctx: any): Promise<{ readonly status: "allowed"; readonly job: PipelineJob; readonly caller: { holder: string; organization: string }; readonly connection: string } | ReturnType<typeof refused>> => {
    const who = await callerOfCall(ctx, organization)
    if (who.status !== "allowed") return refused(who.reason)
    if (who.caller.kind !== "job") return refused("a site is published by its repository's own deploy job, never a person")
    const connections: ReadonlyArray<{ readonly connection: string }> = await ctx.runQuery(component.connection.forOrganization, { organization })
    if (connections.length === 0) return refused("the organization has no GitHub Pages connection")
    if (input.repositoryAccounts === undefined && connections.length > 1) return refused("the organization has several GitHub Pages connections; a site is published through one")
    const { id, owner, name } = who.caller.job.repository
    const connection = input.repositoryAccounts === undefined
      ? (connections.length === 1 ? connections[0]!.connection : null)
      : await input.repositoryAccounts.resolve(ctx, input.mount, { id, name: `${owner}/${name}` })
    if (connection === null) return refused("Choose a GitHub Pages account for this repository.")
    return { status: "allowed", job: who.caller.job, caller: callerArgument(who.caller, organization), connection }
  }
  const siteOf = (job: PipelineJob) => `${job.repository.owner}/${job.repository.name}`

  const archives = pipelineArchives(input.module)
  const publish = async (ctx: GenericActionCtx<GenericDataModel>, args: { archive: GenericId<"_storage">; message: string }): Promise<{ status: "published"; revision: string } | ReturnType<typeof refused>> => {
    const allowed = await gated(ctx)
    if (allowed.status !== "allowed") return allowed
    const ticket = await ctx.runMutation(archives.claim, { storageId: args.archive, repositoryId: allowed.job.repository.id })
    if (ticket === null) return refused("No available Pages archive is bound to this repository.")
    try {
      const size = await ctx.runQuery(archiveSize, { archive: args.archive })
      if (size === null) return refused("no archive of that id is stored")
      if (size > LARGEST_ARCHIVE_BYTES) return refused(`the archive is ${size} bytes; a site is at most ${LARGEST_ARCHIVE_BYTES}`)
      const archiveUrl = await ctx.storage.getUrl(args.archive)
      if (archiveUrl === null) return refused("no archive of that id is stored")
      const site = siteOf(allowed.job)
      const published = await ctx.runAction(component.sites.publish, { connection: allowed.connection, caller: allowed.caller, id: site, archiveUrl, message: args.message }) as
        { status: "published"; revision: string } | { status: "missing" } | { status: "refused"; reason: string }
      if (published.status === "missing") return refused(`the repository ${site} has no GitHub Pages site`)
      return published.status === "published" ? { status: "published", revision: published.revision } : refused(published.reason)
    } finally {
      await ctx.runMutation(archives.dispose, { ticket })
    }
  }

  const publication = async (ctx: GenericActionCtx<GenericDataModel>, args: { revision: string }): Promise<{ status: "building" } | { status: "served" } | { status: "failed"; reason: string } | ReturnType<typeof refused>> => {
    const allowed = await gated(ctx)
    if (allowed.status !== "allowed") return allowed
    const site = siteOf(allowed.job)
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
    upload: archives.upload,
    ci: {
      "/ci/pages/archive-upload-url": async (ctx: Parameters<typeof archives.issue>[0], args: Record<string, unknown>, job: PipelineJob) =>
        ciArguments.empty(args) ? archives.issue(ctx, job.repository.id) : undefined,
      "/ci/pages/publish": ciOperation(publish, { archive: ciArguments.string, message: (value) => typeof value === "string" }),
      "/ci/pages/publication": ciOperation(publication, { revision: ciArguments.string }),
    },
  }
}
