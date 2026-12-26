import { convexSiteUrl } from "@jive-sh/server-client";
import { Option, Result, Schema } from "effect";
import type { DependencyKind, PublishedPackage } from "./kinds";

/**
 * Where an organization's server learns what it may add: Jive's public package index (`GET /package-index` on Jive's
 * server, public, so this server never needs Jive to know it), and the npm registry for the version it pins. Both are
 * read when an owner adds a package, never stored.
 */
export interface PackageCatalog {
  /** Whether Jive's public index lists `name` under the kind's index kind. */
  listed(input: { readonly name: string; readonly kind: DependencyKind }): Promise<Result.Result<boolean, string>>;
  /** The version npm's `latest` tag names now, with that version's dependencies and its manifest's `jive` block and `exports`. */
  latest(name: string): Promise<Result.Result<PublishedPackage, string>>;
}

/**
 * npm's document of one version: every field its published manifest has, unlike the abbreviated metadata of every
 * version, which leaves out `jive`.
 */
const VersionDocument = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  dependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
  jive: Schema.OptionFromOptionalKey(Schema.Unknown),
  exports: Schema.OptionFromOptionalKey(Schema.Unknown),
});
const decodeVersionDocument = Schema.decodeUnknownOption(VersionDocument);
const isEntry = Schema.is(Schema.Struct({ name: Schema.String, kind: Schema.String }));
const decodeIndex = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));

/** Jive's public index on Jive's own server. */
export const JIVE_PACKAGE_INDEX_URL = `${convexSiteUrl}/package-index`;
export const NPM_REGISTRY_URL = "https://registry.npmjs.org";

const TIMEOUT_MS = 15_000;
/** The response to a request, or none where nothing answered in time. */
const findResponse = async (url: URL | string): Promise<Option.Option<Response>> => {
  try {
    return Option.some(await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" }));
  } catch {
    return Option.none();
  }
};
const findJson = async (response: Response): Promise<Option.Option<unknown>> => {
  try {
    return Option.some(await response.json());
  } catch {
    return Option.none();
  }
};

/** The catalog over HTTP. Tests give it a fake index and registry. */
export class HttpPackageCatalog implements PackageCatalog {
  constructor(private readonly urls: { readonly index: string; readonly registry: string }) {}

  async listed({ name, kind }: { readonly name: string; readonly kind: DependencyKind }): Promise<Result.Result<boolean, string>> {
    const url = new URL(this.urls.index);
    url.searchParams.set("kind", kind.indexKind);
    const maybeResponse = await findResponse(url);
    if (Option.isNone(maybeResponse)) return Result.fail("Jive's package index didn't answer");
    const { ok, status } = maybeResponse.value;
    if (!ok) return Result.fail(`Jive's package index answered HTTP ${status}`);
    const maybeEntries = Option.flatMap(await findJson(maybeResponse.value), decodeIndex);
    if (Option.isNone(maybeEntries)) return Result.fail("Jive's package index answered something other than a list");
    return Result.succeed(maybeEntries.value.some((entry) => isEntry(entry) && entry.name === name && entry.kind === kind.indexKind));
  }

  async latest(name: string): Promise<Result.Result<PublishedPackage, string>> {
    // The document of the version the `latest` tag names, in one request, so the tag can't move between two.
    const maybeResponse = await findResponse(`${this.urls.registry}/${encodeURIComponent(name)}/latest`);
    if (Option.isNone(maybeResponse)) return Result.fail("npm didn't answer");
    const { ok, status } = maybeResponse.value;
    if (status === 404) return Result.fail(`npm has no package ${name}, or no latest version of it`);
    if (!ok) return Result.fail(`npm answered HTTP ${status} for ${name}`);
    const maybeDocument = Option.filter(Option.flatMap(await findJson(maybeResponse.value), decodeVersionDocument), (document) => document.name === name);
    if (Option.isNone(maybeDocument)) return Result.fail(`npm's latest version of ${name} isn't a version document this server can read`);
    const { version, dependencies, jive, exports } = maybeDocument.value;
    return Result.succeed({ name, version, dependencies: Option.getOrElse(dependencies, () => ({})), maybeJive: jive, maybeExports: exports });
  }
}
