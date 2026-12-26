import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"

/**
 * This server's code never decides by a provider's name. What is particular to one provider is declared by its connector
 * (`ConnectorIdentity`), or done inside it, so a new connector needs no change here:
 * https://github.com/jive-sh/docs/blob/1dfe5cb753beb44ceb49978bc05a8001080033ee/src/content/docs/resources/providers.md#L77-L115
 *
 * To fix a failure, let the connector declare what differs. Don't add an exception.
 */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  // https://github.com/jive-sh/jive-abstract-organization/issues/15
  "app/compute/prepare.ts": "compute on DigitalOcean",
  "app/workflows/organization-resources.ts": "compute on DigitalOcean",
  // https://github.com/jive-sh/jive-abstract-organization/issues/16
  "app/connectors/npm-provision.ts": "creating npm packages",
  "app/connectors/resource-function.ts": "creating npm packages",
  // https://github.com/jive-sh/jive-abstract-organization/issues/17
  "app/connectors/install.ts": "connectors' own settings",
}

/** The systems Jive has connectors for. A comparison with any other name is caught by what it is compared with. */
const PROVIDERS = ["github", "npm", "cloudflare", "digitalocean", "convex", "jira", "maple", "typesafe", "skill-sync"]
const isProvider = (text: string) => PROVIDERS.includes(text.toLowerCase())
/** `jira` for `JIRA_OAUTH_CLIENT_ID`: a setting only one connector reads. */
const isProviderSetting = (name: string) => PROVIDERS.some((provider) => name.startsWith(`${provider.replace("-", "_").toUpperCase()}_`))
/** An expression that says which connector something is: `identity.system`, `connector.mount`, `system`. */
const namesConnector = (node: ts.Node) => /(^|\.)(system|mount)$/.test(node.getText())

/** Each place `text` decides something by a provider's name, as `line: code`. */
const decisionsByName = (text: string): ReadonlyArray<string> => {
  const source = ts.createSourceFile("code.ts", text, ts.ScriptTarget.Latest, true)
  const found = new Set<string>()
  const report = (node: ts.Node) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line
    found.add(`${line + 1}: ${text.split("\n")[line]!.trim()}`)
  }
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && isProvider(node.text) && !ts.isImportDeclaration(node.parent)) report(node)
    if (ts.isBinaryExpression(node) && /^[!=]==?$/.test(node.operatorToken.getText())
      && [node.left, node.right].some(namesConnector) && [node.left, node.right].some(ts.isStringLiteralLike)) report(node)
    if (ts.isSwitchStatement(node) && namesConnector(node.expression)) {
      for (const clause of node.caseBlock.clauses) if (ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression)) report(clause)
    }
    if (ts.isPropertyAssignment(node) && (isProvider(node.name.getText()) || isProviderSetting(node.name.getText()))) report(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...found]
}

const root = resolve(import.meta.dir, "..")
const files = (readdirSync(resolve(root, "app"), { recursive: true }) as Array<string>)
  .map((file) => `app/${file.replaceAll("\\", "/")}`)
  .filter((file) => file.endsWith(".ts"))
const deciding = new Map(files.map((file) => [file, decisionsByName(readFileSync(resolve(root, file), "utf8"))] as const).filter(([, found]) => found.length > 0))

test("no code decides anything by a provider's name", () => {
  expect(Object.fromEntries([...deciding].filter(([file]) => !Object.hasOwn(EXCEPTIONS, file)))).toEqual({})
})

test("every exception is still needed: the ticket that removes the code removes its line here", () => {
  expect(Object.keys(EXCEPTIONS).filter((file) => !deciding.has(file))).toEqual([])
})

describe("the check", () => {
  test.each([
    "if (connector.identity.system === \"npm\") sign()",
    "const reach = identity.system !== \"github\" ? [\"*\"] : [login]",
    "if (system == \"a-provider-added-later\") sign()",
    "if (connector.mount === \"packageRegistryNpm\") sign()",
    "switch (identity.system) { case \"a-provider-added-later\": sign() }",
    "if ([\"npm\", \"other\"].includes(identity.system)) sign()",
    "const sites = { npm: \"www.npmjs.com\" }[identity.system]",
    "const env = { JIRA_OAUTH_CLIENT_ID: setting }",
  ])("finds %s", (code) => { expect(decisionsByName(code)).toHaveLength(1) })

  test.each([
    "if (one.identity.system === connector.identity.system) join()",
    "if (identity.reach === \"repositoryOwner\") limit()",
    "// npm asks for a security key\nsign()",
    "throw new Error(\"A repository is named by its GitHub repository id.\")",
    "import { githubIdentity } from \"jive-connector-github\"",
  ])("leaves %s alone", (code) => { expect(decisionsByName(code)).toEqual([]) })
})
