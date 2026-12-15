import { Bytes } from "effect"
import type { SignRequest } from "./authority"

const algorithm = "ssh-ed25519"
const text = (value: string) => new TextEncoder().encode(value)

function field(value: string | Uint8Array) {
  const bytes = typeof value === "string" ? text(value) : value
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, bytes.length)
  return Bytes.concat([length, bytes])
}

// RFC 8709 encodes both keys and agent signatures as an algorithm string and a binary string.
export const sshBlob = (bytes: Uint8Array) => Bytes.concat([field(algorithm), field(bytes)])
export const publicKeyLine = (raw: Uint8Array) => `${algorithm} ${btoa(String.fromCharCode(...sshBlob(raw)))} jive.sh`

export function validPublicKey(line: string): boolean {
  const encoded = /^ssh-ed25519 ([A-Za-z0-9+/]{68}) jive\.sh$/.exec(line)?.[1]
  if (encoded === undefined) return false
  const blob = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0))
  return publicKeyLine(blob.slice(-32)) === line
}

/**
 * Check the exact bytes an agent receives. Neither a Git SSHSIG digest nor RFC 4252 user authentication
 * identifies a repository. The authority must independently bind these bytes to the requested operation.
 */
export function validSshMessage({ publicKey, data: buffer, use }: SignRequest): boolean {
  if (!validPublicKey(publicKey)) return false
  const data = new Uint8Array(buffer)
  if (use.operation === "sign" || use.operation === "file") {
    const namespace = use.operation === "file" ? use.namespace : "git"
    if (!namespace || /[\0\r\n]/.test(namespace) || (use.operation === "file" && namespace === "git")) return false
    return [{ hash: "sha512", size: 64 }, { hash: "sha256", size: 32 }].some(({ hash, size }) =>
      data.length >= size && Bytes.Equivalence(data, Bytes.concat([
        text("SSHSIG"), field(namespace), field(""), field(hash), field(data.subarray(-size)),
      ])))
  }
  if (use.operation !== "ssh" && use.operation !== "fetch" && use.operation !== "push") return false
  const user = use.operation === "ssh" ? use.user : "git"
  // The Git host uses the same key. An owner must not relabel its userauth packet as direct SSH.
  if (!/^[A-Za-z0-9_.-]+$/.test(user) || (use.operation === "ssh" && user.toLowerCase() === "git") ||
      data.length < 4) return false
  const size = new DataView(buffer).getUint32(0)
  if ((size !== 32 && size !== 48 && size !== 64) || data.length < 4 + size) return false
  const key = Uint8Array.from(atob(publicKey.split(" ")[1]!), (character) => character.charCodeAt(0))
  const session = [field(data.subarray(4, 4 + size)), Uint8Array.of(50), field(user), field("ssh-connection")]
  const identity = [Uint8Array.of(1), field(algorithm), field(key)]
  if (Bytes.Equivalence(data, Bytes.concat([...session, field("publickey"), ...identity]))) return true
  // Only the daemon sees the verified session binding and the destination pin. Here require exactly
  // one canonical Ed25519 host key. Its presence confers no authority over a Git operation.
  return Bytes.Equivalence(data, Bytes.concat([
    ...session, field("publickey-hostbound-v00@openssh.com"), ...identity, field(sshBlob(data.subarray(-32))),
  ]))
}
