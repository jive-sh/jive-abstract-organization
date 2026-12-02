import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

/** The real CLI's audit hook, with a stand-in `tsc` that fails the way tsc does: its diagnostics on stdout. */
test("a failing audit shows tsc's diagnostics, which it prints to stdout", async () => {
  const directory = resolve(import.meta.dir, "../.home/audit-test")
  rmSync(directory, { recursive: true, force: true })
  mkdirSync(resolve(directory, "node_modules/.bin"), { recursive: true })
  const tsc = resolve(directory, "node_modules/.bin/tsc")
  writeFileSync(tsc, "#!/bin/sh\necho 'src/convex/workflows.ts(1,1): error TS2322: the diagnostic'\nexit 2\n")
  chmodSync(tsc, 0o755)
  writeFileSync(resolve(directory, "package.json"), JSON.stringify({ jive: { organization: { name: "acme" } } }))
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/entrypoints/jive-organization.ts"), "cicd", "audit"], { cwd: directory, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const exitCode = await child.exited
  rmSync(directory, { recursive: true, force: true })
  expect(exitCode).not.toBe(0)
  expect(stdout + stderr).toContain("error TS2322: the diagnostic")
})
