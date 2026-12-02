import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm } from "node:fs/promises"
import { join, relative } from "node:path"

const repo = "/workspace/repo"
const runtime = join(repo, "runtime/opencode")
const input = JSON.parse(await readFile("/package/portable-input.json", "utf8"))
const hash = value => createHash("sha256").update(value).digest("hex")

function fail(code) { throw Object.assign(new Error(code), { code }) }

async function digestTree(root) {
  const records = []
  async function visit(directory) {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name), info = await lstat(path), relativePath = relative(root, path)
      if (relativePath === "runtime/opencode/node_modules") continue
      if (info.isDirectory()) await visit(path)
      else if (info.isFile()) {
        const bytes = await readFile(path)
        records.push({ path: relativePath, kind: "file", mode: info.mode & 0o7777, size: bytes.length, digest: hash(bytes) })
      } else if (info.isSymbolicLink()) {
        const target = await readlink(path), bytes = Buffer.from(target)
        records.push({ path: relativePath, kind: "symlink", mode: info.mode & 0o7777, size: bytes.length, digest: hash(bytes) })
      } else fail("unsupported-staged-entry")
    }
  }
  await visit(root)
  records.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  const tree = createHash("sha256")
  for (const row of records) tree.update(`${row.path}\0${row.kind}\0${row.mode.toString(8)}\0${row.size}\0${row.digest}\n`)
  return { sha256: tree.digest("hex"), files: records.filter(row => row.kind === "file").length,
    symlinks: records.filter(row => row.kind === "symlink").length,
    bytes: records.filter(row => row.kind === "file").reduce((sum, row) => sum + row.size, 0) }
}

async function verifyInputs() {
  if (process.platform !== "linux" || process.arch !== "arm64" || process.getuid() !== 65532) fail("guest-identity-mismatch")
  const packageHash = hash(await readFile(join(runtime, "package.json")))
  const lockHash = hash(await readFile(join(runtime, "bun.lock")))
  if (packageHash !== input.packageJSONSHA256 || lockHash !== input.bunLockSHA256) fail("frozen-runtime-lock-mismatch")
  const source = await digestTree(repo), dependencies = await digestTree(join(runtime, "node_modules"))
  if (JSON.stringify(source) !== JSON.stringify(input.sourceTree)) fail("staged-source-tree-mismatch")
  if (JSON.stringify(dependencies) !== JSON.stringify(input.dependencies)) fail("linux-dependency-tree-mismatch")
  return { source, dependencies, packageHash, lockHash }
}

function runVerifier(binarySHA256) {
  return Bun.spawnSync([process.execPath, join(repo, "bench/hybrid/standalone/portable-opencode-verify.mjs"),
    "/package/stow-s3", binarySHA256, ...(input.productMode ? ["--product"] : [])], {
    cwd: runtime,
    env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", LANG: "C",
      BUN_INSTALL_AUTO: "disable", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 600_000, maxBuffer: 128 * 1024,
  })
}

function canonicalMapping(value) {
  return Object.entries(value ?? {}).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
}

async function verifyPrivateStowExecution() {
  const mountLine = (await readFile("/proc/self/mountinfo", "utf8")).split("\n")
    .find(line => line.split(" ")[4] === "/tmp")
  const mountFields = mountLine?.split(" - ")[1]?.split(" ")
  const mountOptions = mountFields?.[2]?.split(",") ?? []
  if (mountFields?.[0] !== "tmpfs" || mountOptions.includes("noexec")) fail("private-tmp-exec-unavailable")

  const probeRoot = await mkdtemp("/tmp/portable-opencode-exec-probe-")
  const stowCache = join(probeRoot, "stow/stow-cache")
  const executable = join(stowCache, `stow-${input.stowBinarySHA256}`)
  try {
    await mkdir(stowCache, { recursive: true, mode: 0o700 })
    await copyFile("/package/stow-s3", executable)
    await chmod(executable, 0o500)
    if (hash(await readFile(executable)) !== input.stowBinarySHA256) fail("private-stow-copy-digest-mismatch")
    const result = Bun.spawnSync([executable, "--version"], {
      cwd: stowCache, env: { HOME: probeRoot, TMPDIR: probeRoot, LANG: "C" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
    })
    if (result.error || result.exitCode !== 0) fail("private-stow-exec-probe-failed")
    return { mount: "tmpfs", noexec: false, privateCopyMode: "0500",
      executableSHA256: input.stowBinarySHA256, probeExitCode: result.exitCode }
  } finally {
    await rm(probeRoot, { recursive: true, force: true })
  }
}

let output, phase = "guest-input-validation"
try {
  const verifiedInputs = await verifyInputs()
  phase = "private-stow-execution-probe"
  const privateStowExecution = await verifyPrivateStowExecution()
  phase = "portable-opencode-execution"
  const executed = runVerifier(input.stowBinarySHA256)
  if (executed.exitCode !== 0) {
    const stderrText = executed.stderr.toString("utf8")
    const errorClass = stderrText.match(/\b(AssertionError|TypeError|SyntaxError|RangeError|Error)\b/)?.[1] ?? "UnknownError"
    const errorSummary = stderrText.match(/(?:^|\n)(?:error|Error|TypeError|SyntaxError|RangeError|AssertionError):?\s+([^\r\n]+)/)?.[1]
      ?.replace(/(?:\/Users\/)[^/\s]+/g, "/Users/[user]")
      ?.replace(/(?:\/private\/tmp\/)[^\s:]+/g, "/private/tmp/[private-path]")
      ?.slice(0, 160)
    output = { result: "failed", diagnostic: { code: "PORTABLE_VERIFIER_EXIT", exitCode: executed.exitCode,
      errorClass, ...(errorSummary ? { errorSummary } : {}),
      stderrBytes: executed.stderr.byteLength, stderrSHA256: hash(executed.stderr) } }
  } else {
    const receipt = JSON.parse(executed.stdout.toString("utf8"))
    phase = "portable-receipt-validation"
    assert.deepEqual(canonicalMapping(receipt.sourceManifest), canonicalMapping(input.sourceManifest))
    assert.equal(receipt.status, "passed")
    assert.equal(receipt.platform.os, "linux")
    assert.equal(receipt.platform.arch, "arm64")
    assert.equal(receipt.isolated.taskVMStarts, 0)
    assert.deepEqual(receipt.conversation.codeModeCalls,
      ["workspace_head", "workspace_read_file", "workspace_edit_files", "workspace_edit_result", "workspace_read_file"])
    assert.ok(receipt.conversation.sessionID && receipt.conversation.completedAssistantMessageID)
    assert.ok(receipt.workspace.baseRevision && receipt.workspace.editedRevision)
    assert.equal(receipt.workspace.editedRevision, receipt.workspace.revisionAfterRestart)
    assert.equal(receipt.isolated.editReceiptAndHandleRecoveredAfterBothServerStops, true)
    assert.equal(receipt.workspace.editReceipt.handleMatches, true)
    assert.equal(receipt.workspace.editReceipt.status, "committed")
    assert.equal(receipt.workspace.editReceipt.candidateRevision, receipt.workspace.editedRevision)
    assert.equal(receipt.workspace.editReceipt.expectedRevision, receipt.workspace.baseRevision)
    if (input.productMode) {
      const replay = receipt.conversation.admissionReplay
      const settlement = receipt.conversation.settlement
      assert.ok(replay?.turnID && replay.sessionID, "product admission replay retained turn and session IDs")
      assert.equal(replay.sessionID, receipt.conversation.sessionID)
      assert.equal(replay.turnID, settlement?.turnID, "settlement refers to the admitted turn")
      assert.equal(replay.replayed, true)
      assert.equal(replay.durableTurns, 1)
      assert.equal(replay.promptIDs?.length, 1, "one stable OpenCode prompt was dispatched")
      assert.equal(replay.promptIDs[0], `msg_${replay.operationID}`)
      assert.ok(replay.operationID)
      assert.equal(settlement.lostUsageAcknowledgement, true)
      assert.equal(settlement.sourceRows, 2, "both model-step usage sources were settled")
      assert.equal(settlement.retirements, 1, "reservation retired exactly once after lost acknowledgement")
      assert.equal(settlement.phase, "idle")
      assert.equal(settlement.replayState, "completed")
      assert.equal(receipt.isolated.taskVMStarts, 0)
    } else {
      assert.equal(input.productMode, false)
    }
    output = { result: "passed", receipt, qualification: { verifiedInputs,
      runtimeServerVersion: receipt.packages.server, nodeModulesTreeSHA256: verifiedInputs.dependencies.sha256,
      privateStowExecution } }
  }
} catch (error) {
  const detail = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code : error instanceof Error && error.name === "AssertionError" ? "assertion-failed" : "unclassified-error"
  output = { result: "failed", diagnostic: { code: `PORTABLE_${phase.toUpperCase().replaceAll("-", "_")}`, detail } }
}

process.stdout.write(JSON.stringify(output) + "\n")
if (output.result !== "passed") process.exitCode = 1
