import { convexSiteUrl } from "@jive-sh/server-client"
import { Result } from "effect"
import type { DependencyKind, PublishedPackage } from "./kinds"

/**
 * Where an organization's server learns what it may add: Jive's public package index (`GET /package-index` on Jive's
 * server, public, so this server never needs Jive to know it), and the npm registry for the version it pins. Both are
 * read when an owner adds a package, never stored.
 */
export interface PackageCatalog {
  /** Whether Jive's public index lists `name` under the kind's index kind. */
  listed(input: { readonly name: string; readonly kind: DependencyKind }): Promise<Result.Result<boolean, string>>
  /** The version npm's `latest` tag names now, with that version's dependencies. */
  latest(name: string): Promise<Result.Result<PublishedPackage, string>>
}

/** Jive's public index on Jive's own server. */
export const JIVE_PACKAGE_INDEX_URL = `${convexSiteUrl}/package-index`
export const NPM_REGISTRY_URL = "https://registry.npmjs.org"

const TIMEOUT_MS = 15_000

/** The catalog over HTTP. Tests give it a fake index and registry. */
export class HttpPackageCatalog implements PackageCatalog {
  constructor(private readonly urls: { readonly index: string; readonly registry: string }) {}

  async listed({ name, kind }: { readonly name: string; readonly kind: DependencyKind }): Promise<Result.Result<boolean, string>> {
    const url = new URL(this.urls.index)
    url.searchParams.set("kind", kind.indexKind)
    let response: Response
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" })
    } catch {
      return Result.fail("Jive's package index didn't answer")
    }
    if (!response.ok) return Result.fail(`Jive's package index answered HTTP ${response.status}`)
    const body: unknown = await response.json().catch(() => null)
    if (!Array.isArray(body)) return Result.fail("Jive's package index answered something other than a list")
    return Result.succeed(body.some((entry) => typeof entry === "object" && entry !== null && entry.name === name && entry.kind === kind.indexKind))
  }

  async latest(name: string): Promise<Result.Result<PublishedPackage, string>> {
    let response: Response
    try {
      response = await fetch(`${this.urls.registry}/${encodeURIComponent(name)}`, {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "error",
      })
    } catch {
      return Result.fail("npm didn't answer")
    }
    if (response.status === 404) return Result.fail(`npm has no package ${name}`)
    if (!response.ok) return Result.fail(`npm answered HTTP ${response.status} for ${name}`)
    const body: any = await response.json().catch(() => null)
    const version = body?.["dist-tags"]?.latest
    const published = typeof version === "string" ? body?.versions?.[version] : undefined
    if (typeof version !== "string" || typeof published !== "object" || published === null) return Result.fail(`npm names no latest version of ${name}`)
    const dependencies = published.dependencies ?? {}
    if (typeof dependencies !== "object" || dependencies === null) return Result.fail(`npm's ${name}@${version} has unreadable dependencies`)
    return Result.succeed({ name, version, dependencies })
  }
}
