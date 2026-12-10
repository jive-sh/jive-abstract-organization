import { Result } from "effect"

/**
 * The edits Add connector and Add workflow make to the organization's own source: one dependency in `package.json`, and
 * one entry in each list that installs it. Each edit adds and never rewrites what is there, and refuses a file that
 * isn't in the shape the organization template writes, rather than guessing where the entry goes.
 */

/** `package.json` with `name` pinned at `version` in `dependencies`, kept in name order, or why it can't be. */
export const withDependency = (input: { readonly manifest: string; readonly name: string; readonly version: string }): Result.Result<string, string> => {
  let parsed: unknown
  try {
    parsed = JSON.parse(input.manifest)
  } catch {
    return Result.fail("package.json isn't JSON")
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return Result.fail("package.json isn't a JSON object")
  const manifest = parsed as Record<string, unknown>
  const dependencies = manifest["dependencies"] ?? {}
  if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) return Result.fail("package.json's dependencies aren't an object")
  const current = dependencies as Record<string, unknown>
  if (input.name in current) return Result.fail(`${input.name} is already a dependency, at ${String(current[input.name])}`)
  const sorted = Object.fromEntries(Object.entries({ ...current, [input.name]: input.version }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  const indent = /^\{\r?\n([ \t]+)"/.exec(input.manifest)?.[1] ?? "  "
  return Result.succeed(JSON.stringify({ ...manifest, dependencies: sorted }, null, indent) + "\n")
}

/**
 * The index of the bracket that closes the one at `open`, skipping strings, template literals and comments, or -1.
 * Enough of TypeScript's lexing for the template's lists; a file it can't read is refused by the callers.
 */
const closingOf = (source: string, open: number): number => {
  const pairs: Record<string, string> = { "[": "]", "{": "}", "(": ")" }
  const stack: Array<string> = []
  for (let index = open; index < source.length; index++) {
    const char = source[index]!
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index)
      if (end === -1) return -1
      index = end
      continue
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      if (end === -1) return -1
      index = end + 1
      continue
    }
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1
      while (end < source.length && source[end] !== char) end += source[end] === "\\" ? 2 : 1
      if (end >= source.length) return -1
      index = end
      continue
    }
    if (char in pairs) stack.push(pairs[char]!)
    else if (char === "]" || char === "}" || char === ")") {
      if (stack.pop() !== char) return -1
      if (stack.length === 0) return index
    }
  }
  return -1
}

/**
 * `source` with `entry` added last to the bracketed literal (`[` or `{`) that follows `anchor`, in the literal's own layout:
 * on its line when the literal is on one line, on a line of its own, indented like its siblings, when it spans several.
 */
const appendToLiteral = (input: { readonly source: string; readonly file: string; readonly anchor: string; readonly opener: "[" | "{"; readonly entry: string }): Result.Result<string, string> => {
  const { source, anchor, opener, entry, file } = input
  const at = source.indexOf(anchor)
  if (at === -1 || source.indexOf(anchor, at + anchor.length) !== -1) return Result.fail(`${file} doesn't have exactly one ${anchor.trim()}`)
  const open = source.indexOf(opener, at + anchor.length)
  if (open === -1) return Result.fail(`${file} has no ${opener} after ${anchor.trim()}`)
  const close = closingOf(source, open)
  if (close === -1) return Result.fail(`${file}'s ${anchor.trim()} doesn't close where this can read it`)
  const inside = source.slice(open + 1, close)
  const before = source.slice(0, open + 1)
  const after = source.slice(close)
  if (inside.trim() === "") return Result.succeed(opener === "{" ? `${before} ${entry} ${after}` : `${before}${entry}${after}`)
  if (!inside.includes("\n")) {
    const trimmed = inside.replace(/,?\s*$/, "")
    const tail = /\s*$/.exec(inside)?.[0] ?? ""
    return Result.succeed(`${before}${trimmed}, ${entry}${tail}${after}`)
  }
  const lines = inside.split("\n")
  const sibling = lines.find((line) => line.trim() !== "")!
  const indent = /^\s*/.exec(sibling)![0]
  const last = inside.replace(/\s*$/, "")
  const separator = last.endsWith(",") ? "" : ","
  const closingIndent = inside.slice(last.length)
  return Result.succeed(`${before}${last}${separator}\n${indent}${entry},${closingIndent}${after}`)
}

/** `source` with `entry` added last to the array the declaration `anchor` (`export const connectors`) is assigned. */
export const appendToArray = (input: { readonly source: string; readonly file: string; readonly anchor: string; readonly entry: string }): Result.Result<string, string> =>
  appendToLiteral({ ...input, opener: "[" })

/** `source` with `entry` added last to the object literal that follows `anchor` (`components:`). */
export const appendToObject = (input: { readonly source: string; readonly file: string; readonly anchor: string; readonly entry: string }): Result.Result<string, string> =>
  appendToLiteral({ ...input, opener: "{" })

/** `source` with `line` after its last `import` line; refused if the same line is already there. */
export const withImport = (input: { readonly source: string; readonly file: string; readonly line: string }): Result.Result<string, string> => {
  const lines = input.source.split("\n")
  if (lines.some((line) => line.trim() === input.line)) return Result.fail(`${input.file} already has ${input.line}`)
  let last = -1
  lines.forEach((line, index) => { if (/^import\s.*["'];?\s*$/.test(line)) last = index })
  if (last === -1) return Result.fail(`${input.file} has no import line to add after`)
  return Result.succeed([...lines.slice(0, last + 1), input.line, ...lines.slice(last + 1)].join("\n"))
}

const NAME = /^[A-Za-z_$][\w$]*$/
const IMPORT_FROM = /^import\s+(?:type\s+)?(.+?)\s+from\s+(["'])[^"']*\2;?\s*$/
const IMPORT_ONLY = /^import\s+(["'])[^"']*\1;?\s*$/
const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/

/** The names an import's clause binds (`a`, `{ b as c, type d }`, `* as e`, or a default beside one of the others), or null. */
const importedNamesOf = (clause: string): ReadonlyArray<string> | null => {
  const braced = /\{([^{}]*)\}/.exec(clause)
  const named = braced === null ? [] : braced[1]!.split(",").map((specifier) => specifier.trim()).filter((specifier) => specifier !== "")
  const rest = (braced === null ? clause : clause.replace(braced[0], "")).split(",").map((part) => part.trim()).filter((part) => part !== "")
  const names: Array<string> = []
  for (const part of rest) {
    const namespace = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part)
    if (namespace !== null) names.push(namespace[1]!)
    else if (NAME.test(part)) names.push(part)
    else return null
  }
  for (const specifier of named) {
    const bound = /^(?:type\s+)?([A-Za-z_$][\w$]*|"[^"]*")(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(specifier)
    if (bound === null || (bound[2] === undefined && bound[1]!.startsWith("\""))) return null
    names.push(bound[2] !== undefined ? bound[2] : bound[1]!)
  }
  return names
}

/**
 * The names `source` binds at its top level, read line by line in the shape the organization template writes: each
 * import on one line (`import a from`, `import { b as c }`, `import * as d`, `import type`) and each `const`, `let`,
 * `var`, `function` or `class` declared at the start of a line. A line `export { … } from` binds nothing. An import over
 * several lines is refused rather than guessed.
 */
export const boundNamesOf = (input: { readonly source: string; readonly file: string }): Result.Result<ReadonlyArray<string>, string> => {
  const names: Array<string> = []
  for (const line of input.source.split("\n")) {
    if (/^import\b/.test(line)) {
      if (IMPORT_ONLY.test(line)) continue
      const clause = IMPORT_FROM.exec(line)
      const imported = clause === null ? null : importedNamesOf(clause[1]!)
      if (imported === null) return Result.fail(`${input.file} has an import this can't read, one per line as the template writes them: ${line.trim()}`)
      names.push(...imported)
      continue
    }
    const declared = DECLARATION.exec(line)
    if (declared !== null) names.push(declared[1]!)
  }
  return Result.succeed(names)
}

/** A package's name as an identifier: what follows `prefix`, in camel case (`skill-refinement` is `skillRefinement`). */
export const identifierOf = (input: { readonly name: string; readonly prefix: string }): string =>
  input.name.slice(input.prefix.length).split(/[-.]/).filter((part) => part !== "").map((part, index) => index === 0 ? part : part[0]!.toUpperCase() + part.slice(1)).join("")
