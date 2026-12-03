import { defineTable, httpActionGeneric, internalMutationGeneric, makeFunctionReference, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { v, type GenericId } from "convex/values"
import { ciRefused } from "../ci-gate/http"

export const LARGEST_ARCHIVE_BYTES = 20 * 1024 * 1024
export const PAGES_UPLOAD_PATH = "/ci/pages/upload"
const UPLOAD_AGE_MS = 10 * 60_000
const ARCHIVE_AGE_MS = 60 * 60_000
const PUBLISH_LEASE_MS = 15 * 60_000

export const pipelineArchiveTables = {
  pipelineArchives: defineTable({
    digest: v.string(),
    repositoryId: v.string(),
    expiresAt: v.number(),
    status: v.union(v.literal("pending"), v.literal("uploading"), v.literal("stored"), v.literal("publishing")),
    storageId: v.optional(v.id("_storage")),
  }).index("by_digest", ["digest"]).index("by_storage", ["storageId"]),
}

const digestOf = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), (byte) => byte.toString(16).padStart(2, "0")).join("")

export const pipelineArchives = (module: string) => {
  const reference = <A extends Record<string, any>, R>(name: string) => makeFunctionReference<"mutation", A, R>(module + ":" + name)
  type Ticket = GenericId<"pipelineArchives">
  type Storage = GenericId<"_storage">
  const reserve = reference<{ digest: string; repositoryId: string }, null>("reserveArchive")
  const begin = reference<{ digest: string }, Ticket | null>("beginArchive")
  const complete = reference<{ ticket: Ticket; storageId: Storage }, boolean>("completeArchive")
  const claim = reference<{ storageId: string; repositoryId: string }, Ticket | null>("claimArchive")
  const dispose = reference<{ ticket: Ticket }, null>("disposeArchive")
  const expire = reference<{ ticket: Ticket }, null>("expireArchive")
  const byDigest = (db: any, digest: string) => db.query("pipelineArchives").withIndex("by_digest", (q: any) => q.eq("digest", digest)).unique()

  return {
    issue: async (ctx: GenericActionCtx<GenericDataModel>, repositoryId: string) => {
      const site = process.env.CONVEX_SITE_URL
      if (!site) throw new Error("CONVEX_SITE_URL is required for Pages uploads")
      const url = new URL(PAGES_UPLOAD_PATH, site)
      const secret = crypto.randomUUID() + crypto.randomUUID()
      url.searchParams.set("ticket", secret)
      await ctx.runMutation(reserve, { digest: await digestOf(secret), repositoryId })
      return { status: "ready" as const, uploadUrl: url.href }
    },
    claim,
    dispose,
    mutations: {
      reserveArchive: internalMutationGeneric({
        args: { digest: v.string(), repositoryId: v.string() },
        handler: async (ctx, args) => {
          const ticket = await ctx.db.insert("pipelineArchives", { ...args, status: "pending", expiresAt: Date.now() + UPLOAD_AGE_MS })
          await ctx.scheduler.runAfter(UPLOAD_AGE_MS, expire, { ticket })
        },
      }),
      beginArchive: internalMutationGeneric({
        args: { digest: v.string() },
        handler: async (ctx, { digest }): Promise<Ticket | null> => {
          const row = await byDigest(ctx.db, digest)
          if (row === null || row.status !== "pending" || row.expiresAt <= Date.now()) return null
          await ctx.db.patch(row._id, { status: "uploading" })
          return row._id
        },
      }),
      completeArchive: internalMutationGeneric({
        args: { ticket: v.id("pipelineArchives"), storageId: v.id("_storage") },
        handler: async (ctx, { ticket, storageId }) => {
          const row = await ctx.db.get(ticket)
          if (row?.status !== "uploading" || row.expiresAt <= Date.now()) return false
          await ctx.db.patch(ticket, { status: "stored", storageId, expiresAt: Date.now() + ARCHIVE_AGE_MS })
          return true
        },
      }),
      claimArchive: internalMutationGeneric({
        args: { storageId: v.string(), repositoryId: v.string() },
        handler: async (ctx, { storageId, repositoryId }): Promise<Ticket | null> => {
          const id = ctx.db.system.normalizeId("_storage", storageId)
          if (id === null) return null
          const row = await ctx.db.query("pipelineArchives").withIndex("by_storage", (q) => q.eq("storageId", id)).unique()
          if (row === null || row.repositoryId !== repositoryId || row.status !== "stored" || row.expiresAt <= Date.now()) return null
          await ctx.db.patch(row._id, { status: "publishing", expiresAt: Date.now() + PUBLISH_LEASE_MS })
          return row._id
        },
      }),
      expireArchive: internalMutationGeneric({
        args: { ticket: v.id("pipelineArchives") },
        handler: async (ctx, { ticket }) => {
          const row = await ctx.db.get(ticket)
          if (row === null) return
          if (row.expiresAt > Date.now()) {
            await ctx.scheduler.runAt(row.expiresAt, expire, { ticket })
          } else {
            if (row.storageId !== undefined) await ctx.storage.delete(row.storageId)
            await ctx.db.delete(ticket)
          }
        },
      }),
      disposeArchive: internalMutationGeneric({
        args: { ticket: v.id("pipelineArchives") },
        handler: async (ctx, { ticket }) => {
          const row = await ctx.db.get(ticket)
          if (row === null) return
          if (row.storageId !== undefined) await ctx.storage.delete(row.storageId)
          await ctx.db.delete(ticket)
        },
      }),
    },
    upload: httpActionGeneric(async (ctx, request) => {
      const secret = new URL(request.url).searchParams.get("ticket")
      if (secret === null || !/^[0-9a-f-]{72}$/.test(secret)) return ciRefused(403, "Invalid or spent Pages upload URL.")
      if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/gzip") {
        return ciRefused(415, "Expected application/gzip.")
      }
      if (Number(request.headers.get("content-length")) > LARGEST_ARCHIVE_BYTES) return ciRefused(413, "Pages archives are limited to 20 MiB.")
      const ticket = await ctx.runMutation(begin, { digest: await digestOf(secret) })
      if (ticket === null) return ciRefused(403, "Invalid or spent Pages upload URL.")
      const body = request.body?.getReader()
      if (body === undefined) return ciRefused(400, "Expected a Pages archive.")
      const chunks: BlobPart[] = []
      let size = 0
      try {
        for (;;) {
          const { done, value } = await body.read()
          if (done) break
          size += value.byteLength
          if (size > LARGEST_ARCHIVE_BYTES) {
            await body.cancel().catch(() => undefined)
            return ciRefused(413, "Pages archives are limited to 20 MiB.")
          }
          chunks.push(value as Uint8Array<ArrayBuffer>)
        }
      } finally {
        body.releaseLock()
      }
      const archive = new Blob(chunks, { type: "application/gzip" })
      // TODO: Recover uploads interrupted between storing the blob and recording its ID on the ticket.
      const storageId = await ctx.storage.store(archive)
      let stored = false
      try {
        stored = await ctx.runMutation(complete, { ticket, storageId })
        return stored
          ? Response.json({ storageId }, { headers: { "Cache-Control": "no-store" } })
          : ciRefused(403, "The Pages upload URL expired.")
      } finally {
        if (!stored) await ctx.storage.delete(storageId)
      }
    }),
  }
}
