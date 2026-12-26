import {
  actionGeneric,
  type FunctionReference,
  httpActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
} from "convex/server"
import { ConvexError, v } from "convex/values"
import { Option } from "effect"
import { outsideFailureValidator } from "@jive-sh/workflow-platform"
import { refuseWorkflow, workerOf } from "./claims"
import { workerChecks } from "./checks"
import { deviceResources, modelOffer, type ModelReport, type WorkerModelResources } from "../workflows/model-offers"
import { ownIssuerOfServer } from "./organization-tokens"
import {
  MAX_ERROR_BYTES,
  MAX_FEEDBACK_BYTES,
  MAX_FEEDBACK_ID,
  MAX_FEEDBACK_PER_HOUR,
  MAX_FIELDS_BYTES,
  MAX_FILE_BYTES,
  MAX_FILE_NAME,
  MAX_FILES,
  MAX_NOTE_BYTES,
  MAX_OTHERS,
  refuseMoreThan,
  refuseOver,
} from "./limits"

/** The organization's own workflow functions (`workflowFunctions`), as its app's generated `internal` names them. */
export interface WorkflowReferences {
  readonly take: FunctionReference<"mutation", "internal", any, any>
  readonly complete: FunctionReference<"mutation", "internal", any, any>
  readonly fail: FunctionReference<"mutation", "internal", any, any>
  readonly heartbeat: FunctionReference<"mutation", "internal", any, any>
  readonly findTasks: FunctionReference<"query", "internal", any, any>
  readonly budgets: FunctionReference<"query", "internal", any, any>
  readonly createTask: FunctionReference<"mutation", "internal", any, any>
  readonly workflow: FunctionReference<"query", "internal", any, any>
  readonly task: FunctionReference<"query", "internal", any, any>
  /**
   * One resource function of the connector a run's resource is bound to (`workflowFunctions`' `callResource`); absent,
   * `resourceCall` refuses every call, and no step of these workers may use `Resources`.
   */
  readonly callResource?: FunctionReference<"action", "internal", any, any>
}

export interface WorkerAccessInput {
  /** Trusted connector setting, never supplied by the worker. */
  readonly workerScopedPool?: string
  /** The Jive organization whose server this is. */
  readonly organization: string
  /** The app module that exports these functions, so its own references can be made. */
  readonly module: string
  readonly workflows: WorkflowReferences
  /** Workflow names for which a worker must report the exact registered package version on every take. */
  readonly requirePackageVersionFor?: ReadonlyArray<string>
  /** Managed worker resources allowed on each package-version-gated workflow. */
  readonly workerModelResources?: WorkerModelResources
  /** The workflow a feedback item becomes a task of, and the fields and file that task starts with; absent, no item is taken. */
  readonly feedback?: {
    readonly workflow: string
    readonly fieldsOf: (input: { readonly item: string; readonly machine: string; readonly earlierTries: boolean }) => Record<string, unknown>
    /** The name of the file holding the item's text. */
    readonly textFile: string
    readonly earlierTriesFile: string
  }
}

type AnyCtx = { readonly db: any; readonly auth: { getUserIdentity(): Promise<Record<string, unknown> | null> }; readonly runQuery: any; readonly runMutation: any }


const tag = (name: string, message: string) => new ConvexError({ tag: name, message })

const sha256 = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * The functions an organization's workers call, and nothing else it exposes to them: `take`, `complete`, `fail`,
 * `heartbeat`, `findTasks`, `budgets` and `resourceCall` (purpose `work`), and the file and feedback routes (`workerHttp`). Each checks the
 * token's identity, issuer, organization, purpose and workflows before it reads or writes anything, and a run belongs to the
 * device that took it. Exported under their own names by the app module `input.module`; every other workflow function stays
 * internal (`workflowFunctions`).
 */
export const workerFunctions = (input: WorkerAccessInput) => {
  const { organization, workflows } = input
  const requirePackageVersionFor = new Set(input.requirePackageVersionFor)
  const internal = (name: string) => makeFunctionReference<any>(`${input.module}:${name}`) as any
  const { worker, ownRun } = workerChecks({ organization })

  return {
    /** Takes the oldest task this worker may run, under its device's own name: the `worker` argument of the platform's call is not taken. */
    take: mutationGeneric({
      args: {
        worker: v.optional(v.string()),
        modelPriority: v.optional(v.boolean()),
        modelGroups: v.optional(v.boolean()),
        modelOffers: v.optional(v.array(modelOffer)),
        steps: v.array(v.object({ workflow: v.string(), step: v.string() })),
        leaseMs: v.number(),
        packageVersions: v.optional(v.record(v.string(), v.string())),
      },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        refuseMoreThan("the list of steps", args.steps.length, 200)
        for (const step of args.steps) refuseWorkflow(who, step.workflow)
        // Only an organization-signed worker can enter the compute namespace. The internal take
        // checks the launch against the installed workflow and its live bindings in this transaction.
        if (who.device.startsWith("compute:") && (who.issuedBy !== "organization" ||
            (input.workerScopedPool !== undefined && !who.device.startsWith(`compute:${input.workerScopedPool}/`)))) return null
        if (!Number.isFinite(args.leaseMs) || args.leaseMs < 1000 || args.leaseMs > 30 * 60_000) throw tag("WorkerRefused", "a lease is from one second to 30 minutes")
        // Read only authorized offers, once per workflow, in the transaction that claims the task.
        let steps = args.steps
        const reports: ModelReport[] = []
        const managed = who.issuedBy === "organization" && !who.device.startsWith("compute:")
        if (args.modelOffers) refuseMoreThan("the list of model offers", args.modelOffers.length, 200)
        if (requirePackageVersionFor.size > 0 || input.workerModelResources) {
          const eligible = new Set(steps.map(({ workflow }) => workflow))
          for (const workflow of eligible) {
            const grants = deviceResources(input.workerModelResources ?? {}, workflow)
            if (!requirePackageVersionFor.has(workflow) && !grants.length) continue
            const version = args.packageVersions?.[workflow]
            if (typeof version !== "string" || version.length === 0 ||
                (await ctx.runQuery(workflows.workflow, { workflow }))?.package?.version !== version) {
              eligible.delete(workflow)
              continue
            }
            if (grants.length && !who.device.startsWith("compute:")) {
              const account = (await ctx.auth.getUserIdentity())?.subject
              if (typeof account === "string" && account) reports.push({
                workflow, version, account, device: who.device,
                offers: managed && args.modelGroups ? (args.modelOffers ?? []).filter(one => one.workflow === workflow && grants.includes(one.resource)) : [],
              })
            }
          }
          if (eligible.size === 0) return null
          steps = steps.filter(({ workflow }) => eligible.has(workflow))
        }
        const taken = await ctx.runMutation(workflows.take, {
          worker: who.device, steps, leaseMs: args.leaseMs,
          ...(args.modelPriority === true ? { modelPriority: true } : {}),
          ...(args.modelGroups === true ? { modelGroups: true } : {}),
          ...(reports.length ? { modelReports: reports } : {}),
          ...(managed && reports.length ? { managed: true } : {}),
        })
        if (taken === null) return null
        refuseWorkflow(who, taken.workflow)
        // The row is written in this same transaction, so a run is never without the device it belongs to.
        await ctx.db.insert("workerRuns", { run: taken.run, device: who.device, workflow: taken.workflow, step: taken.step, task: taken.task.id, takenAt: Date.now() })
        return taken
      },
    }),
    complete: mutationGeneric({
      args: {
        workflow: v.string(),
        run: v.string(),
        endState: v.string(),
        fields: v.optional(v.any()),
        files: v.optional(v.array(v.object({ name: v.string(), ref: v.string() }))),
        measurements: v.optional(v.any()),
        note: v.optional(v.string()),
        listed: v.optional(v.array(v.any())),
        others: v.optional(v.array(v.any())),
      },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        refuseWorkflow(who, args.workflow)
        if (run.workflow !== args.workflow) throw tag("RunNotYours", "that run isn't of this workflow")
        refuseOver("the task's fields", args.fields ?? null, MAX_FIELDS_BYTES)
        refuseOver("the note", args.note ?? "", MAX_NOTE_BYTES)
        refuseOver("the measurements", args.measurements ?? null, MAX_FIELDS_BYTES)
        refuseMoreThan("the file list", args.files?.length ?? 0, MAX_FILES)
        refuseMoreThan("the other writes", args.others?.length ?? 0, MAX_OTHERS)
        refuseOver("the items listed", args.listed ?? null, MAX_FIELDS_BYTES)
        refuseOver("the other writes", args.others ?? null, MAX_FIELDS_BYTES)
        for (const other of args.others ?? []) {
          if (typeof (other as { workflow?: unknown }).workflow !== "string") throw tag("WorkerRefused", "another task's write names its workflow")
          refuseWorkflow(who, (other as { workflow: string }).workflow)
        }
        // Every file a run reports is one stored for its own task: attaching another's would make it look like this task's.
        for (const file of [...(args.files ?? []), ...(args.others ?? []).flatMap((other) => (other as { files?: ReadonlyArray<{ ref: string }> }).files ?? [])]) {
          const row = await fileOf(ctx, file.ref)
          if (row === null || row.task !== run.task || row.workflow !== run.workflow) throw tag("WorkerRefused", "a file the run reports wasn't stored for its task")
        }
        await ctx.runMutation(workflows.complete, args)
        return null
      },
    }),
    fail: mutationGeneric({
      args: { workflow: v.string(), run: v.string(), error: v.string(), measurements: v.optional(v.any()), outside: v.optional(outsideFailureValidator) },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        if (run.workflow !== args.workflow) throw tag("RunNotYours", "that run isn't of this workflow")
        refuseOver("the error", args.error, MAX_ERROR_BYTES)
        refuseOver("the outside failure", args.outside ?? null, MAX_ERROR_BYTES)
        refuseOver("the measurements", args.measurements ?? null, MAX_FIELDS_BYTES)
        await ctx.runMutation(workflows.fail, args)
        return null
      },
    }),
    heartbeat: mutationGeneric({
      args: { workflow: v.string(), run: v.string(), leaseMs: v.number() },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        if (run.workflow !== args.workflow) throw tag("RunNotYours", "that run isn't of this workflow")
        if (!Number.isFinite(args.leaseMs) || args.leaseMs < 1000 || args.leaseMs > 30 * 60_000) throw tag("WorkerRefused", "a lease is from one second to 30 minutes")
        await ctx.runMutation(workflows.heartbeat, args)
        return null
      },
    }),
    findTasks: queryGeneric({
      args: { workflow: v.string(), run: v.string(), in: v.string(), where: v.optional(v.any()), at: v.optional(v.any()), limit: v.number() },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        if (run.workflow !== args.workflow) throw tag("RunNotYours", "that run isn't of this workflow")
        refuseWorkflow(who, args.in)
        refuseOver("the filter", args.where ?? null, 20_000)
        if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 500) throw tag("WorkerRefused", "a limit is from 1 to 500")
        return ctx.runQuery(workflows.findTasks, args)
      },
    }),
    budgets: queryGeneric({
      args: {},
      handler: async (ctx: any) => {
        const who = await worker(ctx, "work")
        const rows = await ctx.runQuery(workflows.budgets, {})
        return (rows as ReadonlyArray<{ readonly workflow: string }>).filter((row) => who.workflows.includes(row.workflow))
      },
    }),

    /**
     * One resource function of the connector the run's resource is bound to, made as the run's workflow: the run must be
     * this device's, and `callResource` then checks that its step lists the resource and that it is bound. Answers the
     * connector's own answer, or `{ status: "refused", reason }`.
     */
    resourceCall: actionGeneric({
      args: { run: v.string(), resource: v.string(), module: v.string(), function: v.string(), args: v.optional(v.any()) },
      handler: async (ctx: any, args): Promise<unknown> => {
        const run: { readonly workflow: string; readonly step: string } = await ctx.runQuery(internal("runAllowed"), { run: args.run })
        if (workflows.callResource === undefined) return { status: "refused", reason: "this organization gives its workers no resource calls" }
        refuseOver("the call's arguments", args.args ?? null, MAX_FIELDS_BYTES)
        return await ctx.runAction(workflows.callResource, { run: args.run, workflow: run.workflow, step: run.step, resource: args.resource, module: args.module, function: args.function, args: args.args ?? {} })
      },
    }),

    // Internal: the file and feedback routes and `resourceCall` call these, and no client reaches them.

    /** The run's workflow and step, when it is this device's. */
    runAllowed: internalQueryGeneric({
      args: { run: v.string() },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        return { workflow: run.workflow, step: run.step }
      },
    }),

    /** Whether the run is this device's, and whether a stored file may be read by it. */
    fileAllowed: internalQueryGeneric({
      args: { run: v.string(), ref: v.string() },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        const file = await fileOf(ctx, args.ref)
        if (file === null) return null
        if (file.task === run.task && file.workflow === run.workflow) return { contentType: "application/octet-stream" }
        const graph = await ctx.runQuery(workflows.workflow, { workflow: run.workflow })
        const reads: ReadonlyArray<string> = graph?.graph?.steps?.find((s: { id: string }) => s.id === run.step)?.access?.tasks?.read ?? []
        if (!reads.includes(file.workflow)) return null
        refuseWorkflow(who, file.workflow)
        return { contentType: "application/octet-stream" }
      },
    }),
    recordFile: internalMutationGeneric({
      args: { run: v.string(), ref: v.string(), name: v.string(), size: v.number() },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "work")
        const run = await ownRun(ctx, who, args.run)
        if (args.name.length > MAX_FILE_NAME || args.size > MAX_FILE_BYTES) throw tag("WorkerRequestTooLarge", "the file is too large")
        await ctx.db.insert("workerFiles", { ref: args.ref, name: args.name, size: args.size, workflow: run.workflow, task: run.task, device: who.device, writtenAt: Date.now() })
        return null
      },
    }),
    /** Adds one feedback item as a task, once: the same item and text again answers the task it already is, other content is refused. */
    recordFeedback: internalMutationGeneric({
      args: { item: v.string(), contentHash: v.string(), ref: v.string(), size: v.number(), earlierRef: v.optional(v.string()) },
      handler: async (ctx: any, args) => {
        const who = await worker(ctx, "intake")
        const feedback = input.feedback
        if (feedback === undefined) throw tag("WorkerRefused", "this organization takes no feedback items")
        refuseWorkflow(who, feedback.workflow)
        if (args.item.length > MAX_FEEDBACK_ID || !/^[0-9A-Za-z-]{1,160}$/.test(args.item)) throw tag("WorkerRefused", "that item's name isn't one of skill-sync's")
        const before = await ctx.db.query("feedbackItems").withIndex("by_device_item", (q: any) => q.eq("device", who.device).eq("item", args.item)).unique()
        if (before !== null) {
          if (before.contentHash !== args.contentHash) throw tag("FeedbackDiffers", "this device already added that item with other content")
          return { task: before.task, added: false }
        }
        const hour = await ctx.db.query("feedbackItems").withIndex("by_device_added", (q: any) => q.eq("device", who.device).gt("addedAt", Date.now() - 60 * 60_000)).collect()
        refuseMoreThan("this hour's feedback", hour.length + 1, MAX_FEEDBACK_PER_HOUR)
        const files = [{ name: feedback.textFile, ref: args.ref }, ...(args.earlierRef === undefined ? [] : [{ name: feedback.earlierTriesFile, ref: args.earlierRef }])]
        const task: string = await ctx.runMutation(workflows.createTask, {
          workflow: feedback.workflow,
          event: "task",
          fields: feedback.fieldsOf({ item: args.item, machine: who.deviceName, earlierTries: args.earlierRef !== undefined }),
          files,
        })
        await ctx.db.insert("feedbackItems", { device: who.device, item: args.item, contentHash: args.contentHash, task, addedAt: Date.now() })
        for (const file of files) await ctx.db.insert("workerFiles", { ref: file.ref, name: file.name, size: args.size, workflow: feedback.workflow, task, device: who.device, writtenAt: Date.now() })
        return { task, added: true }
      },
    }),
    /** Deletes a stored file that became no task's: the routes call it when a feedback item turned out to be added already. */
    forgetFile: internalMutationGeneric({
      args: { ref: v.string() },
      handler: async (ctx: any, args) => {
        await ctx.storage.delete(args.ref)
        return null
      },
    }),
    /** Where the HTTP routes find the references of the internal functions above. */
    references: { runAllowed: internal("runAllowed"), fileAllowed: internal("fileAllowed"), recordFile: internal("recordFile"), recordFeedback: internal("recordFeedback"), forgetFile: internal("forgetFile") },
  }

  async function fileOf(ctx: AnyCtx, ref: string): Promise<{ workflow: string; task: string } | null> {
    return await ctx.db.query("workerFiles").withIndex("by_ref", (q: any) => q.eq("ref", ref)).first()
  }
}

/** The references the HTTP routes call, as an app's generated API or `workerFunctions(...).references` gives them. */
export interface WorkerHttpReferences {
  readonly runAllowed: any
  readonly fileAllowed: any
  readonly recordFile: any
  readonly recordFeedback: any
  readonly forgetFile: any
}

/** An HTTP answer with nothing cached and nothing readable by another origin. */
const answer = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })

const refusedBody = { refused: true, reason: "This worker's token doesn't allow this." }

/**
 * The HTTP routes a worker uses: `POST /worker/files?run=&name=` keeps a file for the run, `GET /worker/files?run=&ref=`
 * reads one, and `POST /worker/feedback` adds a feedback item. The token is the request's `Authorization: Bearer`, checked
 * by Convex before the action runs and again by `workerOf`. No address anywhere works without it, so no file has a URL.
 */
export const workerHttp = (input: WorkerAccessInput, references: WorkerHttpReferences) => {
  const read = async (request: Request, limit: number): Promise<Uint8Array | null> => {
    const declared = Number(request.headers.get("content-length") ?? "0")
    if (declared > limit) return null
    const buffer = new Uint8Array(await request.arrayBuffer())
    return buffer.byteLength > limit ? null : buffer
  }
  /** The caller's identity, or none: a token Convex refuses outright (a wrong audience, an expired one) makes it throw. */
  const identityOf = async (ctx: any): Promise<Record<string, unknown> | null> => {
    try {
      return await ctx.auth.getUserIdentity()
    } catch {
      return null
    }
  }
  return {
    storeFile: httpActionGeneric(async (ctx: any, request: Request) => {
      const identity = await identityOf(ctx)
      try {
        workerOf(Option.fromNullOr(identity), { organization: input.organization, purpose: "work", maybeOwnIssuer: ownIssuerOfServer() })
      } catch {
        return answer(403, refusedBody)
      }
      const url = new URL(request.url)
      const run = url.searchParams.get("run") ?? ""
      const name = url.searchParams.get("name") ?? ""
      if (run.length === 0 || name.length === 0 || name.length > MAX_FILE_NAME) return answer(400, { refused: true, reason: "a file needs a run and a name" })
      try {
        await ctx.runQuery(references.runAllowed, { run })
      } catch {
        return answer(403, refusedBody)
      }
      const body = await read(request, MAX_FILE_BYTES)
      if (body === null) return answer(413, { refused: true, reason: "the file is too large" })
      const ref: string = await ctx.storage.store(new Blob([body.slice().buffer as ArrayBuffer]))
      try {
        await ctx.runMutation(references.recordFile, { run, ref, name, size: body.byteLength })
      } catch {
        await ctx.runMutation(references.forgetFile, { ref })
        return answer(403, refusedBody)
      }
      return answer(200, { name, ref })
    }),
    readFile: httpActionGeneric(async (ctx: any, request: Request) => {
      const identity = await identityOf(ctx)
      const url = new URL(request.url)
      const run = url.searchParams.get("run") ?? ""
      const ref = url.searchParams.get("ref") ?? ""
      let allowed: unknown = null
      try {
        workerOf(Option.fromNullOr(identity), { organization: input.organization, purpose: "work", maybeOwnIssuer: ownIssuerOfServer() })
        if (run.length === 0 || ref.length === 0) return answer(400, { refused: true, reason: "a file read needs a run and a file" })
        allowed = await ctx.runQuery(references.fileAllowed, { run, ref })
      } catch {
        return answer(403, refusedBody)
      }
      if (allowed === null) return answer(403, refusedBody)
      const blob: Blob | null = await ctx.storage.get(ref)
      if (blob === null) return answer(404, { refused: true, reason: "no such file" })
      return new Response(blob, { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } })
    }),
    addFeedback: httpActionGeneric(async (ctx: any, request: Request) => {
      const identity = await identityOf(ctx)
      try {
        const who = workerOf(Option.fromNullOr(identity), { organization: input.organization, purpose: "intake", maybeOwnIssuer: ownIssuerOfServer() })
        if (input.feedback === undefined) return answer(403, refusedBody)
        refuseWorkflow(who, input.feedback.workflow)
      } catch {
        return answer(403, refusedBody)
      }
      const raw = await read(request, MAX_FEEDBACK_BYTES * 2)
      if (raw === null) return answer(413, { refused: true, reason: "the item is too large" })
      let body: { readonly item?: unknown; readonly text?: unknown; readonly earlierTries?: unknown }
      try {
        body = JSON.parse(new TextDecoder().decode(raw)) as typeof body
      } catch {
        return answer(400, { refused: true, reason: "not a feedback item" })
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) return answer(400, { refused: true, reason: "not a feedback item" })
      const { item, text, earlierTries } = body
      if (typeof item !== "string" || typeof text !== "string" || text.length === 0 || (earlierTries !== undefined && typeof earlierTries !== "string")) return answer(400, { refused: true, reason: "not a feedback item" })
      if (text.length > MAX_FEEDBACK_BYTES || (typeof earlierTries === "string" && earlierTries.length > MAX_FEEDBACK_BYTES)) return answer(413, { refused: true, reason: "the item is too large" })
      const contentHash = await sha256(text)
      const ref: string = await ctx.storage.store(new Blob([text]))
      const earlierRef: string | undefined = typeof earlierTries === "string" && earlierTries.length > 0 ? await ctx.storage.store(new Blob([earlierTries])) : undefined
      const forget = async () => {
        await ctx.runMutation(references.forgetFile, { ref })
        if (earlierRef !== undefined) await ctx.runMutation(references.forgetFile, { ref: earlierRef })
      }
      try {
        const added = (await ctx.runMutation(references.recordFeedback, { item, contentHash, ref, size: text.length, ...(earlierRef === undefined ? {} : { earlierRef }) })) as { readonly task: string; readonly added: boolean }
        if (!added.added) await forget()
        return answer(200, added)
      } catch (e) {
        await forget()
        const data = (e as { readonly data?: unknown }).data as { readonly tag?: string } | undefined
        return answer(data?.tag === "FeedbackDiffers" ? 409 : data?.tag === "WorkerRequestTooLarge" ? 429 : 403, refusedBody)
      }
    }),
  }
}
