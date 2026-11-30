import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { ConvexHttpClient } from "convex/browser"
import { makeFunctionReference } from "convex/server"

/**
 * The expose functions on a real Convex backend, local and anonymous, on ports of its own. Run by hand with
 * `bun run test:integration`: this package's pipeline only publishes it, and runs no backend.
 */
setDefaultTimeout(180_000)
const directory = import.meta.dir
const home = resolve(directory, "../.home")
const url = "http://127.0.0.1:3260"
const environment = {
  PATH: process.env.PATH ?? "", HOME: home, TMPDIR: resolve(home, "tmp"), CONVEX_TMPDIR: resolve(home, "tmp"), CONVEX_AGENT_MODE: "anonymous",
}
const convex = resolve(directory, "../node_modules/.bin/convex")
let backend: ReturnType<typeof Bun.spawn> | undefined
let adminKey = ""

beforeAll(async () => {
  mkdirSync(resolve(home, "tmp"), { recursive: true })
  // A log of this run's own: an earlier one's "ready" would start the tests before the backend.
  const logPath = resolve(home, `integration-${Date.now()}.log`)
  writeFileSync(logPath, "")
  const log = Bun.file(logPath)
  backend = Bun.spawn([convex, "dev", "--local-cloud-port", "3260", "--local-site-port", "3261", "--typecheck", "disable", "--tail-logs", "disable"], {
    cwd: directory, env: environment, stdout: log, stderr: log,
  })
  const config = resolve(directory, ".convex/local/default/config.json")
  for (let tries = 0; tries < 80; tries += 1) {
    if ((await Bun.file(logPath).text().catch(() => "")).includes("Convex functions ready")) break
    await Bun.sleep(2_000)
  }
  expect(await Bun.file(logPath).text()).toContain("Convex functions ready")
  expect(existsSync(config)).toBe(true)
  expect((await fetch(`${url}/version`)).status).toBe(200)
  adminKey = (JSON.parse(await Bun.file(config).text()) as { adminKey: string }).adminKey
})

afterAll(async () => {
  backend?.kill("SIGINT")
  await backend?.exited
})

const ask = makeFunctionReference<"query", { said: string }, string>("workforce:ask")
const tell = makeFunctionReference<"mutation", { said: string }, string>("workforce:tell")
const register = makeFunctionReference<"action", Record<string, never>, string>("workforce:register")
const hidden = makeFunctionReference<"query", { said: string }, string>("workforce:hidden")
const withKey = () => {
  const client = new ConvexHttpClient(url)
  // Not in the client's public types; convex 1.51's browser/http_client.ts has it.
  ;(client as unknown as { setAdminAuth(key: string): void }).setAdminAuth(adminKey)
  return client
}

test("an exposed function can't be called through the public URL, with no key or with a wrong one", async () => {
  for (const call of [
    () => new ConvexHttpClient(url).query(ask, { said: "x" }),
    () => new ConvexHttpClient(url).mutation(tell, { said: "x" }),
    () => new ConvexHttpClient(url).action(register, {}),
  ]) await expect(call()).rejects.toThrow("Could not find public function")
  const wrong = new ConvexHttpClient(url)
  ;(wrong as unknown as { setAdminAuth(key: string): void }).setAdminAuth(`${adminKey.slice(0, -4)}0000`)
  await expect(wrong.query(ask, { said: "x" })).rejects.toThrow("BadAdminKey")
})

test("the app runs its component's public functions, reached with setAdminAuth and the deployment's key", async () => {
  expect(await withKey().query(ask, { said: "q" })).toBe("asked q")
  expect(await withKey().mutation(tell, { said: "m" })).toBe("told m")
  expect(await withKey().action(register, {})).toBe("registered")
})

test("the app can't run a component's internal function, so a workforce's own functions stay public inside it", async () => {
  await expect(withKey().query(hidden, { said: "x" })).rejects.toThrow("does not export 'workforce.hidden'")
})

test("convex run workforce:register, what each deploy runs, works with the deployment's key and not without it", async () => {
  const run = async (key: string) => {
    const child = Bun.spawn([convex, "run", "workforce:register", "{}"], {
      cwd: directory, stdout: "pipe", stderr: "pipe",
      env: { PATH: environment.PATH, HOME: home, TMPDIR: environment.TMPDIR, CONVEX_DEPLOYMENT: "", CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key },
    })
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { stdout: stdout.trim(), stderr, exitCode: await child.exited }
  }
  expect(await run(adminKey)).toMatchObject({ stdout: '"registered"', exitCode: 0 })
  const refused = await run(`${adminKey.slice(0, -4)}0000`)
  expect(refused.exitCode).not.toBe(0)
  expect(refused.stderr).toContain("BadAdminKey")
})
