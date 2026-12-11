import { v } from "convex/values"
import { componentsGeneric, internalActionGeneric, internalMutationGeneric, makeFunctionReference } from "convex/server"
import { pipelineSiteFunctions } from "../../app/index"
import { connectors, organization } from "./installed"

export const { archiveUploadUrl, publish, publication, archiveSize, reserveArchive, beginArchive, completeArchive, claimArchive, expireArchive, disposeArchive } = pipelineSiteFunctions({
  organization, installed: connectors, mount: "github", components: componentsGeneric(), module: "pipelineSites",
})

/** Simulates the action stopping after storage and before binding the returned ID. */
export const interruptedUpload = internalActionGeneric({
  args: { duplicate: v.boolean() },
  handler: async (ctx, { duplicate }) => {
    const digest = crypto.randomUUID()
    const uploadType = "application/gzip; jive-upload=" + crypto.randomUUID() + crypto.randomUUID()
    await ctx.runMutation(makeFunctionReference<"mutation">("pipelineSites:reserveArchive"), { digest, repositoryId: "42" })
    const ticket = await ctx.runMutation(makeFunctionReference<"mutation">("pipelineSites:beginArchive"), { digest, uploadType })
    if (!ticket) throw new Error("Fixture upload did not acquire its ticket")
    const bytes = new Uint8Array([31, 139, 8, 0])
    const storageId = await ctx.storage.store(new Blob([bytes], { type: uploadType }))
    const unrelated = await ctx.storage.store(new Blob([bytes], { type: duplicate ? uploadType : "application/gzip" }))
    return { ticket, storageId, unrelated }
  },
})

export const ageInterruptedUpload = internalMutationGeneric({
  args: { ticket: v.id("pipelineArchives") },
  handler: async (ctx, { ticket }) => {
    // Advance the ticket past the grace window without waiting for the real HTTP action lifetime.
    await ctx.db.patch(ticket, { expiresAt: Date.now() - 45 * 60_000 })
  },
})
