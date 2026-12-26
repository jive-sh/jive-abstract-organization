import { Option } from "effect"
import { httpActionGeneric, type GenericActionCtx, type GenericDataModel, type HttpRouter, type UserIdentity } from "convex/server"
import { githubOwnerIdOfServer, jobHolder, lockPreparationJobOf, pipelineCiJobOf, pipelineIdentitiesOf, pipelineJobOf, type PipelineCiJob, type PipelineIdentity, type PipelineJob } from "./claims"
import type { InstalledConnector } from "../connectors/inventory"
import { PREPARATION_CALLBACK } from "../dependencies/lock-preparation"
import { organizationAudience } from "../worker-access/claims"

import { CI_CALLER_PATH } from "../../src/shared/organization-ci"
export { CI_CALLER_PATH, namedHttpBase, organizationHttpBase } from "../../src/shared/organization-ci"

const identifier = /^[\w-]+$/
const decode = (part: string) => Uint8Array.from(atob(part.replaceAll("-", "+").replaceAll("_", "/")), (byte) => byte.charCodeAt(0))
export const objectOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
const jsonObject = (part: string) => objectOf(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(part))))

/** Check the original compact JWT. Convex's function identity does not expose its registered iat claim. */
const verify = async (header: string | null, organization: string, identities: ReadonlyArray<PipelineIdentity>, jwksOverride: string | undefined, now: number) => {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(header ?? "")?.[1]
  if (token === undefined || token.length > 16_384) return null
  const [encodedHeader, encodedBody, signature] = token.split(".") as [string, string, string]
  try {
    const protectedHeader = jsonObject(encodedHeader)
    if (protectedHeader === null || protectedHeader["alg"] !== "RS256" || protectedHeader["crit"] !== undefined ||
      typeof protectedHeader["kid"] !== "string" || !identifier.test(protectedHeader["kid"])) return null
    const claims = jsonObject(encodedBody)
    const seconds = now / 1000
    const pipelineIdentity = identities.find(({ issuer }) => issuer === claims?.["iss"])
    if (claims === null || pipelineIdentity === undefined || claims["aud"] !== organizationAudience(organization) ||
      typeof claims["sub"] !== "string" || claims["sub"].length === 0 ||
      typeof claims["exp"] !== "number" || !Number.isFinite(claims["exp"]) || claims["exp"] <= seconds ||
      typeof claims["iat"] !== "number" || !Number.isFinite(claims["iat"]) || claims["iat"] > seconds ||
      (claims["nbf"] !== undefined && (typeof claims["nbf"] !== "number" || !Number.isFinite(claims["nbf"]) || claims["nbf"] > seconds))) return null
    const response = await fetch(jwksOverride ?? pipelineIdentity.jwksUrl, { redirect: "error", signal: AbortSignal.timeout(5_000) })
    if (!response.ok) return null
    const { keys } = await response.json() as { keys?: unknown }
    if (!Array.isArray(keys)) return null
    const matching = keys.filter((key) => key?.kid === protectedHeader["kid"] && key.kty === "RSA" &&
      (key.alg === undefined || key.alg === "RS256") && (key.use === undefined || key.use === "sig"))
    if (matching.length !== 1) return null
    const key = await crypto.subtle.importKey("jwk", matching[0], { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"])
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(signature), new TextEncoder().encode(encodedHeader + "." + encodedBody))
    if (!valid || claims["exp"] <= Date.now() / 1000) return null
    return { ...claims, issuer: pipelineIdentity.issuer, subject: claims["sub"], tokenIdentifier: pipelineIdentity.issuer + "|" + claims["sub"] }
  } catch {
    return null
  }
}

export const ciRefused = (status: number, reason: string) => Response.json({ status: "refused", reason }, { status, headers: { "Cache-Control": "no-store" } })

type CiContext = GenericActionCtx<GenericDataModel>
type Operation = (ctx: CiContext, args: Record<string, unknown>, job: PipelineJob) => Promise<unknown>
type NarrowOperation = (ctx: CiContext, args: Record<string, unknown>, job: PipelineJob | PipelineCiJob) => Promise<unknown>

const narrowCiOperations = new WeakMap<Operation, NarrowOperation>()

const accepts = <T extends Record<string, unknown>>(fields: { readonly [K in keyof T]: (value: unknown) => boolean }) =>
  (args: Record<string, unknown>): args is T =>
    Object.keys(args).every((key) => Object.hasOwn(fields, key)) &&
    Object.entries<(value: unknown) => boolean>(fields).every(([key, check]) => check(args[key]))

const string = (value: unknown) => typeof value === "string" && value.length > 0
const optionalString = (value: unknown) => value === undefined || string(value)
const any = (value: unknown) => value !== undefined

/** Adapt registered Convex action handlers using the verified identity and an explicit argument allowlist. */
export const ciOperation = <T extends Record<string, unknown>>(
  handler: (ctx: CiContext, args: T) => Promise<unknown>,
  fields: { readonly [K in keyof T]: (value: unknown) => boolean },
): Operation => async (ctx, args) => accepts<T>(fields)(args) ? handler(ctx, args) : undefined

/**
 * Adapt a CLI v2 CI route that admits deploy jobs (`pipelineJobOf`, holder `repository:<repoId>`) and narrow
 * shared-pipeline CI jobs (`pipelineCiJobOf`, separate holder `ci-job:<repoId>`). Deploy-only routes continue to use
 * `ciOperation` and never admit non-deploy jobs.
 */
export const ciPipelineOperation = <T extends Record<string, unknown>>(
  handler: (ctx: CiContext, args: T) => Promise<unknown>,
  fields: { readonly [K in keyof T]: (value: unknown) => boolean },
): Operation => {
  const run: NarrowOperation = async (ctx, args) => accepts<T>(fields)(args) ? handler(ctx, args) : undefined
  const op: Operation = (ctx, args, job) => run(ctx, args, job)
  narrowCiOperations.set(op, run)
  return op
}

export const ciArguments = { string, optionalString, any, optional: () => true, empty: accepts({}) }

export const installCiHttp = (http: HttpRouter, input: {
  organization: string
  operations?: Readonly<Record<string, Operation>>
  observeJob?: (ctx: CiContext, job: PipelineJob) => Promise<unknown>
  /** This callback alone admits a signed workflow dispatch without a deploy environment. */
  lockPreparation?: (ctx: CiContext, args: Record<string, unknown>) => Promise<unknown>
  /** The connectors the organization installs: only its git host connectors' pipeline tokens are verified. */
  installed: ReadonlyArray<InstalledConnector>
  /** Test fixture JWKS. The default always loads each connector's published keys. */
  pipelineJwks?: string | undefined
}) => {
  const pipelineIdentities = pipelineIdentitiesOf(input.installed)
  const operations: Readonly<Record<string, Operation>> = {
    ...input.operations,
    [CI_CALLER_PATH]: async (ctx, args, job) => {
      if (!ciArguments.empty(args)) return undefined
      await input.observeJob?.(ctx, job)
      return { status: "allowed", kind: "job", holder: jobHolder(job) }
    },
  }
  const register = (path: string, check: (identity: UserIdentity) => { reason: string } |
    { run: (ctx: CiContext, args: Record<string, unknown>) => Promise<unknown> }) => {
    http.route({ path, method: "POST", handler: httpActionGeneric(async (ctx, request) => {
      const identity = await verify(request.headers.get("Authorization"), input.organization, pipelineIdentities, input.pipelineJwks, Date.now())
      if (identity === null) return ciRefused(401, "A valid pipeline token for this organization is required.")
      const admitted = check(identity)
      if ("reason" in admitted) return ciRefused(403, admitted.reason)
      let args: Record<string, unknown> | null
      try {
        args = objectOf(await request.json())
      } catch {
        args = null
      }
      if (args === null) return ciRefused(400, "Expected a JSON object.")
      const acting = { ...ctx, auth: { getUserIdentity: async (): Promise<UserIdentity> => identity } }
      const result = await admitted.run(acting, args)
      return result === undefined ? ciRefused(400, "Invalid arguments.") : Response.json(result, { headers: { "Cache-Control": "no-store" } })
    }) })
  }
  const expected = () => ({ maybeGithubOwnerId: githubOwnerIdOfServer(), now: Date.now(), pipelineIdentities })
  for (const [path, operation] of Object.entries(operations)) {
    const narrow = narrowCiOperations.get(operation)
    if (narrow !== undefined) {
      register(path, (identity) => {
        const deploy = pipelineJobOf(Option.some(identity), expected())
        if (deploy.status === "allowed") return { run: (ctx, args) => narrow(ctx, args, deploy.job) }
        const ciJob = pipelineCiJobOf(Option.some(identity), expected())
        return ciJob.status === "refused" ? ciJob : { run: (ctx, args) => narrow(ctx, args, ciJob.job) }
      })
    } else {
      register(path, (identity) => {
        const gate = pipelineJobOf(Option.some(identity), expected())
        return gate.status === "refused" ? gate : { run: (ctx, args) => operation(ctx, args, gate.job) }
      })
    }
  }
  const prepare = input.lockPreparation
  if (prepare !== undefined) {
    register(PREPARATION_CALLBACK, (identity) => {
      const gate = lockPreparationJobOf(Option.some(identity), expected())
      return gate.status === "refused" ? gate : { run: prepare }
    })
  }
}
