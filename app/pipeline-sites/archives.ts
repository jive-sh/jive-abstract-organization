import { defineTable, httpActionGeneric, internalMutationGeneric, makeFunctionReference, type GenericActionCtx, type GenericDataModel } from "convex/server"
import { v, type GenericId, type Infer } from "convex/values"
import { ciRefused } from "../ci-gate/http"

export const LARGEST_ARCHIVE_BYTES = 20 * 1024 * 1024
export const PAGES_UPLOAD_PATH = "/ci/pages/upload"
const UPLOAD_AGE_MS = 10 * 60_000
const ARCHIVE_AGE_MS = 60 * 60_000
const PUBLISH_LEASE_MS = 15 * 60_000
// Leave time for an in-flight HTTP action to finish before scanning for an interrupted upload.
const ORPHAN_GRACE_MS = 45 * 60_000
const RECOVERY_PAGE_SIZE = 64

const repositoryBinding = v.optional(v.object({ ownerId: v.string(), connection: v.string() }))
const archiveOwner = { repositoryId: v.string(), binding: repositoryBinding }
const archiveOwnerValidator = v.object(archiveOwner)
type ArchiveOwner = Infer<typeof archiveOwnerValidator>

export const pipelineArchiveTables = {
  pipelineArchives: defineTable({
    digest: v.string(),
    ...archiveOwner,
    expiresAt: v.number(),
    status: v.union(v.literal("pending"), v.literal("uploading"), v.literal("stored"), v.literal("publishing")),
    storageId: v.optional(v.id("_storage")),
    uploadType: v.optional(v.string()),
  }).index("by_digest", ["digest"]).index("by_storage", ["storageId"]),
}

const digestOf = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), (byte) => byte.toString(16).padStart(2, "0")).join("")

export const pipelineArchives = (module: string) => {
  const reference = <A extends Record<string, any>, R>(name: string) => makeFunctionReference<"mutation", A, R>(module + ":" + name)
  type Ticket = GenericId<"pipelineArchives">
  type Storage = GenericId<"_storage">
  const reserve = reference<{ digest: string } & ArchiveOwner, null>("reserveArchive")
  const begin = reference<{ digest: string; uploadType: string }, Ticket | null>("beginArchive")
  const complete = reference<{ ticket: Ticket; storageId: Storage }, boolean>("completeArchive")
  const claim = reference<{ storageId: string } & ArchiveOwner, Ticket | null>("claimArchive")
  const dispose = reference<{ ticket: Ticket }, null>("disposeArchive")
  const expire = reference<{ ticket: Ticket; cursor?: string; candidate?: Storage }, null>("expireArchive")
  const byDigest = (db: any, digest: string) => db.query("pipelineArchives").withIndex("by_digest", (q: any) => q.eq("digest", digest)).unique()

  return {
    issue: async (ctx: GenericActionCtx<GenericDataModel>, owner: ArchiveOwner) => {
      const site = process.env["CONVEX_SITE_URL"]
      if (!site) throw new Error("CONVEX_SITE_URL is required for Pages uploads")
      const url = new URL(PAGES_UPLOAD_PATH, site)
      const secret = crypto.randomUUID() + crypto.randomUUID()
      url.searchParams.set("ticket", secret)
      await ctx.runMutation(reserve, { digest: await digestOf(secret), ...owner })
      return { status: "ready" as const, uploadUrl: url.href }
    },
    claim,
    dispose,
    mutations: {
      reserveArchive: internalMutationGeneric({
        args: { digest: v.string(), ...archiveOwner },
        handler: async (ctx, args) => {
          const ticket = await ctx.db.insert("pipelineArchives", { ...args, status: "pending", expiresAt: Date.now() + UPLOAD_AGE_MS })
          await ctx.scheduler.runAfter(UPLOAD_AGE_MS, expire, { ticket })
        },
      }),
      beginArchive: internalMutationGeneric({
        args: { digest: v.string(), uploadType: v.string() },
        handler: async (ctx, { digest, uploadType }): Promise<Ticket | null> => {
          const row = await byDigest(ctx.db, digest)
          if (row === null || row.status !== "pending" || row.expiresAt <= Date.now()) return null
          await ctx.db.patch(row._id, { status: "uploading", uploadType })
          return row._id
        },
      }),
      completeArchive: internalMutationGeneric({
        args: { ticket: v.id("pipelineArchives"), storageId: v.id("_storage") },
        handler: async (ctx, { ticket, storageId }) => {
          const row = await ctx.db.get(ticket)
          if (row?.status !== "uploading" || row.expiresAt <= Date.now()) return false
          if (row.uploadType !== undefined && (await ctx.db.system.get(storageId))?.contentType !== row.uploadType) return false
          await ctx.db.patch(ticket, { status: "stored", storageId, expiresAt: Date.now() + ARCHIVE_AGE_MS })
          return true
        },
      }),
      claimArchive: internalMutationGeneric({
        args: { storageId: v.string(), ...archiveOwner },
        handler: async (ctx, { storageId, repositoryId, binding }): Promise<Ticket | null> => {
          const id = ctx.db.system.normalizeId("_storage", storageId)
          if (id === null) return null
          const row = await ctx.db.query("pipelineArchives").withIndex("by_storage", (q) => q.eq("storageId", id)).unique()
          if (row === null || row.repositoryId !== repositoryId || row.status !== "stored" || row.expiresAt <= Date.now()) return null
          if (row.binding?.ownerId !== binding?.ownerId || row.binding?.connection !== binding?.connection) return null
          await ctx.db.patch(row._id, { status: "publishing", expiresAt: Date.now() + PUBLISH_LEASE_MS })
          return row._id
        },
      }),
      expireArchive: internalMutationGeneric({
        args: { ticket: v.id("pipelineArchives"), cursor: v.optional(v.string()), candidate: v.optional(v.id("_storage")) },
        handler: async (ctx, { ticket, cursor, candidate }) => {
          const row = await ctx.db.get(ticket)
          if (row === null) return
          const expiresAt = row.status === "uploading" && row.uploadType !== undefined ? row.expiresAt + ORPHAN_GRACE_MS : row.expiresAt
          if (expiresAt > Date.now()) {
            await ctx.scheduler.runAt(expiresAt, expire, { ticket })
            return
          }
          if (row.storageId !== undefined) {
            await ctx.storage.delete(row.storageId)
          } else if (row.status === "uploading" && row.uploadType !== undefined) {
            const page = await ctx.db.system.query("_storage")
              .withIndex("by_creation_time", (q) => q.gte("_creationTime", row._creationTime).lte("_creationTime", expiresAt))
              .paginate({ cursor: cursor ?? null, numItems: RECOVERY_PAGE_SIZE })
            const matches = page.page.filter((file) => file.contentType === row.uploadType)
            if (matches.length + Number(candidate !== undefined) > 1) {
              // Ambiguous metadata cannot establish which blob this ticket owns.
              await ctx.db.delete(ticket)
              return
            }
            const match = candidate ?? matches[0]?._id
            if (!page.isDone) {
              await ctx.scheduler.runAfter(0, expire, { ticket, cursor: page.continueCursor, ...(match === undefined ? {} : { candidate: match }) })
              return
            }
            if (match !== undefined && (await ctx.db.system.get(match))?.contentType === row.uploadType) await ctx.storage.delete(match)
          }
          await ctx.db.delete(ticket)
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
      // Persist a server-only marker before the nontransactional storage write. The ticket holder never sees it.
      const uploadType = "application/gzip; jive-upload=" + crypto.randomUUID() + crypto.randomUUID()
      const ticket = await ctx.runMutation(begin, { digest: await digestOf(secret), uploadType })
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
      const archive = new Blob(chunks, { type: uploadType })
      const storageId = await ctx.storage.store(archive)
      const stored = await ctx.runMutation(complete, { ticket, storageId })
      // If the action stops before completion, expiry owns cleanup. Avoid deleting a file if completion committed
      // but the action did not receive its result.
      return stored
        ? Response.json({ storageId }, { headers: { "Cache-Control": "no-store" } })
        : ciRefused(403, "The Pages upload URL expired.")
    }),
  }
}
