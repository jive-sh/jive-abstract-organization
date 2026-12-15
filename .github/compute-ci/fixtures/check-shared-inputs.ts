import assert from "node:assert/strict"
import fixture from "./shared-inputs.json"

const input = process.argv[2]
if (!input) throw new Error("Usage: bun ci/fixtures/check-shared-inputs.ts <candidate trace.json>")

const { launches, objectReads, published, consumers, unboundLaunches } = await Bun.file(input).json()
const mountPath = "/mnt/open-empires-inputs"
const fill = "installInputs.fillInputs"
const digest = fixture.object.sha256

const bindings: Readonly<Record<string, string>> = fixture.bindings
assert.deepEqual(launches, fixture.steps.map(({ id, worker, mounts }) => ({
  step: id,
  worker: bindings[worker],
  mounts: mounts.map(({ filesystem, path, readOnly }) => ({ filesystem: bindings[filesystem], path, readOnly })),
})))
assert.deepEqual(objectReads, [{ step: fill, bucket: fixture.bindings.inputsArchive, key: fixture.object.key }])
assert.deepEqual(published, [{ step: fill, filesystem: fixture.bindings.inputs, path: mountPath, sha256: digest }])
assert.deepEqual(consumers, fixture.steps.slice(1).map(({ id }) => ({
  step: id, filesystem: fixture.bindings.inputs, path: mountPath, sha256: digest, write: "denied",
})))
assert.deepEqual(unboundLaunches, [])
console.log("Open Empires fixture verified writable fill, read-only consumers, and refused unbound launch.")
