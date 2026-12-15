import { Option, Result, Schema } from "effect"
import { Gunzip } from "fflate"
import { parseTar } from "nanotar"
import { connectorResources, packageName } from "./connector-management-contract"
import { connectorKind, type DependencyKind, type PublishedPackage } from "./kinds"
import { isReleaseVersion, sha256 } from "./lock-preparation"
import { JIVE_PACKAGE_INDEX_URL, NPM_REGISTRY_URL, type PackageCatalog } from "./package-catalog"

const indexOf = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({
  name: Schema.String, kind: Schema.Literal("connector"),
})))
const isPackage = Schema.is(packageName)
const declaresOffers = Schema.is(Schema.Struct({
  jive: Schema.Struct({ connector: Schema.Struct({ offers: Schema.Unknown }) }),
}))
const Keys = Schema.Struct({ keys: Schema.Array(Schema.Struct({
  keyid: Schema.NonEmptyString, key: Schema.NonEmptyString, keytype: Schema.String,
  scheme: Schema.String, expires: Schema.NullOr(Schema.String),
})) })
const keysOf = Schema.decodeUnknownOption(Keys)
const Document = Schema.Struct({
  name: packageName, version: Schema.NonEmptyString,
  dist: Schema.Struct({
    integrity: Schema.String.check(Schema.isPattern(/^sha512-[A-Za-z0-9+/]{86}==$/)),
    signatures: Schema.Array(Schema.Struct({ keyid: Schema.NonEmptyString, sig: Schema.NonEmptyString })),
  }),
})
const documentOf = Schema.decodeUnknownOption(Document)
const manifestOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  name: packageName, version: Schema.NonEmptyString,
  dependencies: Schema.Record(Schema.String, Schema.String), jive: Schema.JsonObject,
  exports: Schema.optionalKey(Schema.Json),
})))
const offersOf = Schema.decodeUnknownOption(connectorResources, { onExcessProperty: "error" })
const decode = (text: string) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0))
const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const utf8 = new TextDecoder("utf-8", { fatal: true })

// npm's ECDSA signature is a DER SEQUENCE of two positive integers. Web Crypto takes
// two 32-byte unsigned integers. Reject non-minimal, negative and trailing encodings.
function signatureOf(encoded: string) {
  if (encoded.length > 96) return null
  const der = decode(encoded)
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null
  const signature = new Uint8Array(64)
  let cursor = 2
  for (const end of [32, 64]) {
    if (der[cursor++] !== 2) return null
    const size = der[cursor++]
    if (!size || size > 33 || cursor + size > der.length || der[cursor]! >= 128) return null
    const padding = der[cursor] === 0 ? 1 : 0
    if (size - padding > 32 || (padding && (size === 1 || der[cursor + 1]! < 128))) return null
    signature.set(der.subarray(cursor + padding, cursor + size), end - size + padding)
    cursor += size
  }
  return cursor === der.length ? signature : null
}

async function signed(document: typeof Document.Type, registry: typeof Keys.Type) {
  const { name, version, dist } = document
  const message = new TextEncoder().encode(`${name}@${version}:${dist.integrity}`)
  for (const { keyid, sig } of dist.signatures) {
    const matches = registry.keys.filter((key) => key.keyid === keyid)
    const [key] = matches
    if (matches.length !== 1 || !key || key.keytype !== "ecdsa-sha2-nistp256" || key.scheme !== key.keytype ||
        (key.expires !== null && !(Date.parse(key.expires) > Date.now()))) continue
    const signature = signatureOf(sig)
    if (!signature) continue
    const imported = await crypto.subtle.importKey("spki", decode(key.key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
    if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, imported, signature, message)) return true
  }
  return false
}

/** Never execute an indexed package. Only the manifest in the integrity-checked tarball
 * is signed. In particular npm's top-level version metadata cannot supply resource offers. */
function unpack(archive: Uint8Array) {
  const output = new Uint8Array(8 * 1024 * 1024)
  let size = 0
  const gunzip = new Gunzip((chunk) => {
    output.set(chunk, size)
    size += chunk.length
  })
  for (let start = 0; start < archive.length; start += 4096) {
    gunzip.push(archive.subarray(start, start + 4096), start + 4096 >= archive.length)
  }
  const entries = parseTar(output.subarray(0, size))
  if (entries.some(({ name, type }) => type !== "file" || !name.startsWith("package/") ||
      name.includes("\\") || name.split("/").some((part) => !part || part === "." || part === ".."))) return null
  const matches = entries.filter(({ name }) => name.toLowerCase() === "package/package.json")
  const [manifest] = matches
  if (matches.length !== 1 || manifest?.name !== "package/package.json" || !manifest.data || manifest.data.length > 256_000) return null
  const result = manifestOf(utf8.decode(manifest.data))
  if (Option.isNone(result) || !declaresOffers(result.value)) return null
  const offers = offersOf(result.value.jive.connector.offers)
  if (Option.isNone(offers)) return null
  const { name, version, dependencies, jive, exports } = result.value
  return { published: { name, version, dependencies, jive, exports }, offers: offers.value }
}

const request = (url: string) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) })

/** One action's catalog. Re-read the public index, latest versions and signatures on every
 * authorization. Only the verified bytes of an unchanged digest may be reused within the action. */
export class ConnectorReleases implements PackageCatalog {
  private readonly releases = new Map<string, PublishedPackage>()
  private readonly verified = new Map<string, NonNullable<ReturnType<typeof unpack>>>()

  constructor(private readonly read: (url: string) => Promise<Response> = request) {}

  async offers(installed: Readonly<Record<string, string>>) {
    this.releases.clear()
    const index = await this.read(JIVE_PACKAGE_INDEX_URL + "?kind=connector")
    if (!index.ok) return null
    const listed = indexOf(await index.json())
    if (Option.isNone(listed)) return null
    const names = listed.value.map(({ name }) => name).filter((name) => isPackage(name) && !Object.hasOwn(installed, name))
    if (new Set(names).size !== names.length) return null
    const packages = []
    const integrities = []
    let registry: typeof Keys.Type | undefined
    for (const name of names) {
      const response = await this.read(`${NPM_REGISTRY_URL}/${name}/latest`)
      if (response.status === 404) continue
      if (!response.ok) return null
      const body: unknown = await response.json()
      // Published before the connector build included its ordered offers.
      if (!declaresOffers(body)) continue
      const document = documentOf(body)
      if (Option.isNone(document) || document.value.name !== name) return null
      const { version, dist: { integrity } } = document.value
      if (!isReleaseVersion(version)) return null
      if (!registry) {
        const keys = await this.read(NPM_REGISTRY_URL + "/-/npm/v1/keys")
        if (!keys.ok) return null
        const decoded = keysOf(await keys.json())
        if (Option.isNone(decoded)) return null
        registry = decoded.value
      }
      if (!await signed(document.value, registry)) return null
      let release = this.verified.get(integrity)
      if (!release) {
        // Never follow a URL from a package document.
        const tarball = await this.read(`${NPM_REGISTRY_URL}/${name}/-/${name}-${version}.tgz`)
        if (!tarball.ok || Number(tarball.headers.get("content-length")) > 2_000_000) return null
        const bytes = await tarball.arrayBuffer()
        if (bytes.byteLength > 2_000_000 || "sha512-" + encode(await crypto.subtle.digest("SHA-512", bytes)) !== integrity) return null
        const decoded = unpack(new Uint8Array(bytes))
        if (!decoded) return null
        release = decoded
        this.verified.set(integrity, release)
      }
      const { published, offers } = release
      if (published.name !== name || published.version !== version) return null
      this.releases.set(name, published)
      packages.push({ name, version, offers })
      integrities.push(integrity)
    }
    return { revision: await sha256(JSON.stringify(integrities)), packages }
  }

  async listed({ name, kind }: { name: string; kind: DependencyKind }) {
    return Result.succeed(kind.indexKind === connectorKind.indexKind && this.releases.has(name))
  }

  async latest(name: string) {
    const release = this.releases.get(name)
    return release ? Result.succeed(release) : Result.fail("No verified connector release.")
  }
}
