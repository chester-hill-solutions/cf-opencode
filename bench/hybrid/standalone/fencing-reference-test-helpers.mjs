// Shared test helpers for the synthetic PORT-3-FENCING-REFERENCE fixture.
import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorkspace } from "../../../runtime/stow/workspace.mjs"
import { createFileWorkspaceApi } from "./fencing-reference-adapters.mjs"

const roots = []
export const childScript = join(import.meta.dir, "fencing-reference-child.mjs")

export async function newRoot(prefix = "fencing-ref-") {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

export async function cleanupRoots() {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
}

export async function privateDir(root, name) {
  const directory = join(root, name)
  await mkdir(directory, { mode: 0o700 })
  return directory
}

export function fenceOf(owner) {
  return { scope: owner.scope, generation: owner.generation, ownerNonce: owner.ownerNonce }
}

export async function hashLedger(directory) {
  const bytes = await readFile(join(directory, "workspace-tools.sqlite"))
  return createHash("sha256").update(bytes).digest("hex")
}

export function entries(rows) {
  return [...rows.entries()].sort(([left], [right]) => left.localeCompare(right))
}

export function clone(value) {
  return structuredClone(value)
}

export async function seedWorkspace(directory, files = [{ path: "README.md", data: "base\n" }]) {
  const api = createFileWorkspaceApi(directory)
  const created = await createWorkspace(api, files)
  return { api, created, writes: api.state().writes }
}

export async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value) + "\n", { mode: 0o600 })
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"))
}

export function spawnFixtureChild(requestPath) {
  return Bun.spawn([
    process.execPath, "--no-env-file", "--no-install", childScript, requestPath,
  ], {
    stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 30000, killSignal: "SIGKILL",
  })
}

export async function childStderr(child) {
  try { return await new Response(child.stderr).text() } catch { return "" }
}

export async function waitForJson(path, child, timeoutMs = 15000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (existsSync(path)) return readJson(path)
    if (child.exitCode !== null) {
      const stderr = await childStderr(child)
      throw new Error("child exited before fixture marker: " + stderr.slice(0, 1000))
    }
    await Bun.sleep(20)
  }
  throw new Error("fixture child did not reach " + path)
}

export async function runContendingClaim(root, directory, scope, expectedGeneration, nonces, now) {
  const startPath = join(root, "claim-start-" + randomUUID())
  const launches = nonces.map(async (nonce, index) => {
    const requestPath = join(root, "claim-request-" + index + ".json")
    const resultPath = join(root, "claim-result-" + index + ".json")
    const openedPath = join(root, "claim-opened-" + index + ".json")
    await writeJson(requestPath, {
      mode: "claim-contend", directory, scope, expectedGeneration,
      ownerNonce: nonce, now, resultPath, openedPath, startPath,
    })
    const child = spawnFixtureChild(requestPath)
    return { child, resultPath, openedPath }
  })
  const running = await Promise.all(launches)
  for (const entry of running) await waitForJson(entry.openedPath, entry.child)
  await writeFile(startPath, "go\\n", { mode: 0o600 })
  const results = []
  for (const entry of running) {
    const code = await entry.child.exited
    if (code !== 0) throw new Error("claim child failed: " + (await childStderr(entry.child)))
    results.push(await readJson(entry.resultPath))
  }
  return results
}

export function requestJson(path, body) {
  return new Request("https://settings" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })
}
