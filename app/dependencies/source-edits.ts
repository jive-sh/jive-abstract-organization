import { Array, Option, Predicate, Record, Result, Schema } from "effect";

/**
 * The edits Add connector and Add workflow make to the organization's own source: one dependency in `package.json`, and
 * one entry in each list that installs it. Each edit adds and never rewrites what is there, and refuses a file that
 * isn't in the shape the organization template writes, rather than guessing where the entry goes.
 *
 * What is added is laid out as the file is. The organization's audit checks its formatting (jive-abstract-library's
 * settings), so in a file whose imports end with a semicolon, as `bun fmt` writes them, an addition is as `bun fmt` would
 * lay it out. Any other file gets the line as it comes.
 */

const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** `package.json` with `name` pinned at `version` in `dependencies`, kept in name order, or why it can't be. */
export const withDependency = (input: { readonly manifest: string; readonly name: string; readonly version: string }): Result.Result<string, string> => {
  const maybeParsed = readJson(input.manifest);
  if (Option.isNone(maybeParsed)) return Result.fail("package.json isn't JSON");
  const manifest = maybeParsed.value;
  if (!Predicate.isObject(manifest)) return Result.fail("package.json isn't a JSON object");
  const dependencies: unknown = Option.getOrElse(Option.fromNullishOr(Object.hasOwn(manifest, "dependencies") ? manifest["dependencies"] : {}), () => ({}));
  if (!Predicate.isObject(dependencies)) return Result.fail("package.json's dependencies aren't an object");
  const current: Readonly<Record<string, unknown>> = { ...dependencies };
  if (input.name in current) return Result.fail(`${input.name} is already a dependency, at ${String(current[input.name])}`);
  const sorted = Object.fromEntries(Object.entries({ ...current, [input.name]: input.version }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const indent = Option.getOrElse(Option.flatMap(Option.fromNullOr(/^\{\r?\n([ \t]+)"/.exec(input.manifest)), Array.get(1)), () => "  ");
  return Result.succeed(`${JSON.stringify({ ...manifest, dependencies: sorted }, (_name, value: unknown) => value, indent)}\n`);
};

const CLOSING: Readonly<Record<string, string>> = { "[": "]", "{": "}", "(": ")" };
/**
 * What matters to where a bracket closes: a comment, a string or a template literal, each skipped whole, then a bracket
 * or a comma, and last the start of a text that doesn't end. Enough of TypeScript's lexing for the template's lists.
 */
const TOKENS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[[\]{}(),]|\/\*|["'`]/g;
const UNENDED: ReadonlyArray<string> = ["/*", '"', "'", "`"];

/** A bracket, the one that closes it, and the commas between what it holds. */
interface Bracket {
  readonly open: number;
  readonly close: number;
  readonly commas: ReadonlyArray<number>;
}
const findBracket = (source: string, open: number): Option.Option<Bracket> => {
  const closing: Array<string> = [];
  const commas: Array<number> = [];
  for (const match of source.slice(open).matchAll(TOKENS)) {
    const [token] = match;
    const at = open + match.index;
    if (UNENDED.includes(token)) return Option.none();
    const maybeClosing = Record.get(CLOSING, token);
    if (Option.isSome(maybeClosing)) closing.push(maybeClosing.value);
    else if (token === "," && closing.length === 1) commas.push(at);
    else if ("]})".includes(token)) {
      if (!Option.contains(Option.fromUndefinedOr(closing.pop()), token)) return Option.none();
      if (closing.length === 0) return Option.some({ open, close: at, commas });
    }
  }
  return Option.none();
};

/** An import on one line, which every addition follows, and what it ends with. */
const IMPORT_LINE = /^import\s.*["'](;?)\s*$/;
/** Whether a file's statements end with semicolons, as the last of its imports on one line shows. */
const endsWithSemicolons = (source: string): boolean =>
  Option.exists(
    Array.findLast(source.split("\n"), (line) => IMPORT_LINE.test(line)),
    (line) => line.trimEnd().endsWith(";"),
  );

/** The longest line of jive-abstract-library's format settings. */
const WIDTH = 160;

/** What a bracket holds, each entry without the space around it. */
const entriesOf = (line: string, { open, close, commas }: Bracket): ReadonlyArray<string> => {
  const starts = [open, ...commas];
  return Array.zipWith(starts, [...commas, close], (from, to) => line.slice(from + 1, to).trim()).filter((entry) => entry !== "");
};
const isObjectOfSeveral = (entry: string): boolean => entry.startsWith("{") && Option.exists(findBracket(entry, 0), ({ commas }) => commas.length > 0);

/**
 * A line of code as `bun fmt` breaks it: its outermost list or object, one entry a line, when it is too long, and then
 * each of those lines the same way. A list of several objects is broken however short it is.
 */
const breakLine = (line: string): ReadonlyArray<string> => {
  const opening = [...line.matchAll(TOKENS)].filter(([token]) => token === "[" || token === "{");
  const maybeBracket = Array.findFirst(opening, ({ index }) => Option.filter(findBracket(line, index), (one) => entriesOf(line, one).length > 0));
  if (Option.isNone(maybeBracket)) return [line];
  const { open, close } = maybeBracket.value;
  const entries = entriesOf(line, maybeBracket.value);
  const isTable = line.charAt(open) === "[" && entries.length > 1 && entries.every(isObjectOfSeveral);
  if (line.length <= WIDTH && !isTable) return [line];
  const indent = line.slice(0, line.length - line.trimStart().length);
  return [line.slice(0, open + 1), ...entries.flatMap((entry) => breakLine(`${indent}  ${entry},`)), `${indent}${line.slice(close)}`];
};
/** A file with the line that holds the character `at` broken where `bun fmt` breaks it. */
const breakLineAt = (source: string, at: number): string => {
  const start = source.lastIndexOf("\n", at - 1) + 1;
  const maybeEnd = Option.filter(Option.some(source.indexOf("\n", at)), (end) => end !== -1);
  const end = Option.getOrElse(maybeEnd, () => source.length);
  return `${source.slice(0, start)}${breakLine(source.slice(start, end)).join("\n")}${source.slice(end)}`;
};

/**
 * `source` with `entry` added last to the bracketed literal (`[` or `{`) that follows `anchor`, in the literal's own layout:
 * on its line when the literal is on one line, on a line of its own, indented like its siblings, when it spans several.
 */
const appendToLiteral = (input: {
  readonly source: string;
  readonly file: string;
  readonly anchor: string;
  readonly opener: "[" | "{";
  readonly entry: string;
}): Result.Result<string, string> => {
  const { source, anchor, opener, entry, file } = input;
  const at = source.indexOf(anchor);
  if (at === -1 || source.includes(anchor, at + anchor.length)) return Result.fail(`${file} doesn't have exactly one ${anchor.trim()}`);
  const open = source.indexOf(opener, at + anchor.length);
  if (open === -1) return Result.fail(`${file} has no ${opener} after ${anchor.trim()}`);
  const maybeBracket = findBracket(source, open);
  if (Option.isNone(maybeBracket)) return Result.fail(`${file}'s ${anchor.trim()} doesn't close where this can read it`);
  const { close } = maybeBracket.value;
  const inside = source.slice(open + 1, close);
  const before = source.slice(0, open + 1);
  const after = source.slice(close);
  /** The file with the entry added, laid out from the line that holds the character `line`. */
  const added = (text: string, line: number) => Result.succeed(endsWithSemicolons(source) ? breakLineAt(text, line) : text);
  if (inside.trim() === "") return added(opener === "{" ? `${before} ${entry} ${after}` : `${before}${entry}${after}`, open);
  const last = inside.trimEnd();
  const space = inside.slice(last.length);
  if (!inside.includes("\n")) return added(`${before}${last.replace(/,$/, "")}, ${entry}${space}${after}`, open);
  const sibling = Option.getOrElse(
    Array.findFirst(inside.split("\n"), (line) => line.trim() !== ""),
    () => "",
  );
  const indent = sibling.slice(0, sibling.length - sibling.trimStart().length);
  const above = `${before}${last}${last.endsWith(",") ? "" : ","}\n${indent}`;
  return added(`${above}${entry},${space}${after}`, above.length);
};

/** `source` with `entry` added last to the array the declaration `anchor` (`export const connectors`) is assigned. */
export const appendToArray = (input: {
  readonly source: string;
  readonly file: string;
  readonly anchor: string;
  readonly entry: string;
}): Result.Result<string, string> => appendToLiteral({ ...input, opener: "[" });

/** `source` with `entry` added last to the object literal that follows `anchor` (`components:`). */
export const appendToObject = (input: {
  readonly source: string;
  readonly file: string;
  readonly anchor: string;
  readonly entry: string;
}): Result.Result<string, string> => appendToLiteral({ ...input, opener: "{" });

/** `source` with `line` after its last import on one line, ending as that one does; refused if the same line is already there. */
export const withImport = (input: { readonly source: string; readonly file: string; readonly line: string }): Result.Result<string, string> => {
  const lines = input.source.split("\n");
  const end = endsWithSemicolons(input.source) ? ";" : "";
  if (lines.some((line) => line.trim().replace(/;$/, "") === input.line)) return Result.fail(`${input.file} already has ${input.line}`);
  const last = lines.findLastIndex((line) => IMPORT_LINE.test(line));
  if (last === -1) return Result.fail(`${input.file} has no import line to add after`);
  return Result.succeed([...lines.slice(0, last + 1), `${input.line}${end}`, ...lines.slice(last + 1)].join("\n"));
};

const NAME = /^[A-Za-z_$][\w$]*$/;
const IMPORT_FROM = /^import\s+(?:type\s+)?(?<clause>[^;]+?)\s+from\s+(["'])[^"']*\2;?\s*$/;
const IMPORT_ONLY = /^import\s+(["'])[^"']*\1;?\s*$/;
const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+(?<name>[A-Za-z_$][\w$]*)/;
const NAMESPACE = /^\*\s+as\s+(?<name>[A-Za-z_$][\w$]*)$/;
/** One name in an import's braces. A name in quotes binds only what follows its `as`. */
const SPECIFIER = /^(?:type\s+)?(?:(?:[A-Za-z_$][\w$]*|"[^"]*")\s+as\s+(?<renamed>[A-Za-z_$][\w$]*)|(?<own>[A-Za-z_$][\w$]*))$/;

/** What a pattern's named group matched in `text`, or none where the pattern or the group didn't. */
const findGroup = (pattern: RegExp, text: string, group: string): Option.Option<string> =>
  Option.flatMap(
    Option.flatMap(Option.fromNullOr(pattern.exec(text)), (matched) => Option.fromUndefinedOr(matched.groups)),
    (groups) => Option.fromUndefinedOr(groups[group]),
  );

const partsOf = (list: string): ReadonlyArray<string> =>
  list
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");

/** The names an import's clause binds (`a`, `{ b as c, type d }`, `* as e`, or a default beside one of the others), or none for one this can't read. */
const findImportedNames = (clause: string): Option.Option<ReadonlyArray<string>> => {
  const named = Option.getOrElse(findGroup(/\{(?<named>[^{}]*)\}/, clause, "named"), () => "");
  const rest = clause.replace(/\{[^{}]*\}/, "");
  return Option.all([
    ...partsOf(rest).map((part) => Option.orElse(findGroup(NAMESPACE, part, "name"), () => Option.filter(Option.some(part), (name) => NAME.test(name)))),
    ...partsOf(named).map((specifier) => Option.orElse(findGroup(SPECIFIER, specifier, "renamed"), () => findGroup(SPECIFIER, specifier, "own"))),
  ]);
};

/** The import that starts a file's lines at `start`, with the lines after it that it goes on over: `bun fmt` breaks a long one. */
const importAt = (lines: ReadonlyArray<string>, start: number): string => {
  const rest = lines.slice(start);
  const end = rest.findIndex((line) => /["'];?\s*$/.test(line));
  return rest.slice(0, end + 1).join("\n");
};

/**
 * The names `source` binds at its top level, read in the shape the organization template writes: each import (`import a
 * from`, `import { b as c }`, `import * as d`, `import type`), on one line or over several, and each `const`, `let`,
 * `var`, `function` or `class` declared at the start of a line. A line `export { … } from` binds nothing. An import of
 * another shape is refused rather than guessed.
 */
export const boundNamesOf = (input: { readonly source: string; readonly file: string }): Result.Result<ReadonlyArray<string>, string> => {
  const lines = input.source.split("\n");
  const names: Array<string> = [];
  for (const [index, line] of lines.entries()) {
    if (/^import\b/.test(line)) {
      if (IMPORT_ONLY.test(line)) continue;
      const maybeImported = Option.flatMap(findGroup(IMPORT_FROM, importAt(lines, index), "clause"), findImportedNames);
      if (Option.isNone(maybeImported)) return Result.fail(`${input.file} has an import this can't read, in the form the template writes them: ${line.trim()}`);
      names.push(...maybeImported.value);
      continue;
    }
    names.push(...Option.toArray(findGroup(DECLARATION, line, "name")));
  }
  return Result.succeed(names);
};

/** A package's name as an identifier: what follows `prefix`, in camel case (`skill-refinement` is `skillRefinement`). */
export const identifierOf = (input: { readonly name: string; readonly prefix: string }): string =>
  input.name
    .slice(input.prefix.length)
    .split(/[-.]/)
    .filter((part) => part !== "")
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");
