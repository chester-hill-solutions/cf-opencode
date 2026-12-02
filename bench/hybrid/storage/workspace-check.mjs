import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const gitEnvironment = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/nonexistent",
  LANG: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
}
const baseFiles = [
  { path: "README.md", data: "workspace fixture base\n" },
  { path: "remove.txt", data: "remove only in the committed edit\n" },
  { path: "payload.bin", data: [0, 128, 255, 17] },
]
const editedFiles = [
  { path: "README.md", data: "workspace fixture revised\n" },
  { path: "payload.bin", data: [0, 255, 128, 17, 0] },
  { path: "verify.sh", data: "#!/bin/sh\nprintf '%s\\n' 'fixed local fixture marker'\n", executable: true },
]
const edits = [
  { path: "README.md", data: "workspace fixture revised\n" },
  { path: "remove.txt", delete: true },
  { path: "payload.bin", data: [0, 255, 128, 17, 0] },
  { path: "verify.sh", data: "#!/bin/sh\nprintf '%s\\n' 'fixed local fixture marker'\n", executable: true },
]
const staleFiles = [
  ...baseFiles,
  { path: "stale.txt", data: "retained rejected candidate\n" },
]
const allowedPaths = new Set(["README.md", "remove.txt", "payload.bin", "verify.sh", "stale.txt", "input.txt", "later.txt"])
const MAX_FILE_BYTES = 64 * 1024

function assert(condition, message) {
  if (!condition) throw new Error(`Workspace qualification failed: ${message}`)
}

function bytes(value) {
  if (Array.isArray(value) && value.length <= MAX_FILE_BYTES && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Uint8Array.from(value)
  }
  if (typeof value === "string" && value.length <= MAX_FILE_BYTES) return new TextEncoder().encode(value)
  throw new Error("Workspace qualification failed: file bytes are malformed")
}

function assertID(value, label) {
  assert(typeof value === "string" && value.length > 0 && value.length <= 256, `${label} is invalid`)
  return value
}

function verifyFiles(value, expected, label) {
  assert(Array.isArray(value), `${label} is not a complete file snapshot`)
  assert(value.length === expected.length, `${label} has an unexpected file count`)
  const actual = new Map()
  for (const file of value) {
    assert(file && typeof file === "object" && !Array.isArray(file), `${label} has a malformed file`)
    assert(allowedPaths.has(file.path), `${label} contains an unexpected path`)
    assert(!actual.has(file.path), `${label} contains a duplicate path`)
    assert(file.mode === 0o644 || file.mode === 0o755, `${label} has an unsupported file mode`)
    assert(file.executable === (file.mode === 0o755), `${label} executable flag disagrees with its mode`)
    actual.set(file.path, { data: bytes(file.data), mode: file.mode })
  }
  const verified = []
  for (const file of expected) {
    const seen = actual.get(file.path)
    assert(seen, `${label} is missing ${file.path}`)
    const expectedBytes = bytes(file.data)
    const expectedMode = file.executable ? 0o755 : 0o644
    assert(seen.mode === expectedMode, `${label} mode mismatch for ${file.path}`)
    assert(seen.data.byteLength === expectedBytes.byteLength && expectedBytes.every((byte, index) => seen.data[index] === byte), `${label} bytes mismatch for ${file.path}`)
    verified.push({
      path: file.path,
      mode: seen.mode,
      executable: seen.mode === 0o755,
      bytes: seen.data.byteLength,
      sha256: createHash("sha256").update(seen.data).digest("hex"),
    })
  }
  return verified.sort((left, right) => left.path.localeCompare(right.path))
}

function runGit(root, args) {
  return execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd: root,
    env: gitEnvironment,
    encoding: "buffer",
    timeout: 8_000,
    maxBuffer: 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
}

async function materializeAndCheck(files) {
  const root = await mkdtemp(join(tmpdir(), "aboiteau-workspace-git-check-"))
  try {
    for (const file of files) {
      const path = resolve(root, file.path)
      assert(path.startsWith(`${root}/`), "fixture path escaped checkout")
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes(file.data), { flag: "wx", mode: 0o600 })
      await chmod(path, file.mode)
    }
    runGit(root, ["init", "--quiet", "-b", "main"])
    runGit(root, ["add", "--all"])
    runGit(root, ["diff", "--cached", "--check"])
    const tree = runGit(root, ["write-tree"]).toString("utf8").trim()
    assert(/^[a-f0-9]{40,64}$/.test(tree), "Git returned an invalid tree ID")
    const entries = runGit(root, ["ls-tree", "-r", "-z", tree]).toString("utf8").split("\0").filter(Boolean)
    assert(entries.length === files.length, "Git tree has an unexpected entry count")
    for (const entry of entries) {
      const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(entry)
      assert(match, "Git tree contains an unsupported mode or object")
      const [, mode, oid, path] = match
      const file = files.find((candidate) => candidate.path === path)
      assert(file, `Git tree contains an unexpected path: ${path}`)
      assert(mode === (file.mode === 0o755 ? "100755" : "100644"), `Git tree mode mismatch for ${path}`)
      const stored = runGit(root, ["cat-file", "blob", oid])
      const expected = bytes(file.data)
      assert(stored.byteLength === expected.byteLength && expected.every((byte, index) => stored[index] === byte), `Git blob mismatch for ${path}`)
    }
    return tree
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function recoverEdit(call, parentRevision) {
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-workspace-intent-"))
  const handle = join(scratch, "edit.json")
  try {
    const candidate = randomUUID()
    await writeFile(handle, JSON.stringify({ revisionID: candidate, parentRevision }), { flag: "wx", flush: true })
    // The caller receives no result. Each call recreates the storage host.
    await call("workspace-edit", { expected: parentRevision, candidate, edits: [{ path: "README.md", data: "first edit\n" }] })
    const current = await call("workspace-head", {})
    const later = await call("workspace-edit", { expected: current.revisionID, edits: [{ path: "README.md", data: "later edit\n" }] })
    assert(later.status === "committed" && later.revisionID !== candidate, "later publication did not advance head")
    const intent = JSON.parse(await readFile(handle, "utf8"))
    const recovered = await call("workspace-inspect", intent)
    assert(recovered.status === "committed" && recovered.revisionID === intent.revisionID &&
      recovered.parentRevision === intent.parentRevision && recovered.writes === 0, "original edit did not reconcile read-only")
    const wrongParent = await call("workspace-inspect", { ...intent, parentRevision: randomUUID() })
    assert(wrongParent.status === "unknown" && wrongParent.writes === 0, "unrelated parent was accepted")
    return { recovered, laterRevision: later.revisionID, mismatchedParent: wrongParent.status }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** Qualify an isolated real storage profile's immutable workspace and Git handoff. */
export async function qualifyWorkspace(call) {
  assert(typeof call === "function", "call must be a function")

  const created = await call("workspace-create", { files: baseFiles })
  assert(created?.status === "committed", "base workspace was not committed")
  const baseRevision = assertID(created.revisionID, "base revision")
  assert(created.parentRevision === null, "base revision has an unexpected parent")
  const baseRead = await call("workspace-read", { revisionID: baseRevision })
  assert(baseRead?.revisionID === baseRevision && baseRead.parentRevision === null, "created base identity changed")
  verifyFiles(baseRead.files, baseFiles, "created base")

  const applied = await call("workspace-edit", { expected: baseRevision, edits })
  assert(applied?.status === "committed", "edit was not committed")
  const revisionID = assertID(applied.revisionID, "edited revision")
  assert(revisionID !== baseRevision && applied.parentRevision === baseRevision, "edit revision lineage is invalid")
  const editedFilesRead = await call("workspace-read", { revisionID })
  assert(editedFilesRead?.revisionID === revisionID && editedFilesRead.parentRevision === baseRevision, "edited immutable revision identity changed")
  const verifiedFiles = verifyFiles(editedFilesRead.files, editedFiles, "edited revision")

  const oldRead = await call("workspace-read", { revisionID: baseRevision })
  assert(oldRead?.revisionID === baseRevision && oldRead.parentRevision === null, "old committed snapshot identity changed")
  verifyFiles(oldRead.files, baseFiles, "old committed snapshot")

  const attemptedRevision = randomUUID()
  const conflict = await call("workspace-edit", {
    expected: baseRevision,
    candidate: attemptedRevision,
    edits: [{ path: "stale.txt", data: "retained rejected candidate\n" }],
  })
  assert(conflict?.status === "conflict", "stale edit did not report a conflict")
  const candidateRevision = assertID(conflict.candidateRevision, "conflict candidate revision")
  assert(candidateRevision !== revisionID && conflict.parentRevision === baseRevision, "conflict candidate lineage is invalid")
  assert(conflict.headRevision === revisionID, "conflict response does not name the committed head")
  assert(candidateRevision === attemptedRevision, "storage substituted a different candidate id")
  // Recreate the host. Recovery receives only the original intent.
  const recoveredConflict = await call("workspace-inspect", { revisionID: attemptedRevision, parentRevision: baseRevision })
  assert(recoveredConflict.status === "conflict" && recoveredConflict.headRevision === revisionID &&
    recoveredConflict.candidateRevision === attemptedRevision && recoveredConflict.parentRevision === baseRevision &&
    recoveredConflict.writes === 0, "losing edit could not be reconciled read-only")

  const candidate = await call("workspace-read", { revisionID: candidateRevision })
  assert(candidate?.revisionID === candidateRevision && candidate.parentRevision === baseRevision, "stale candidate was not retained as an immutable revision")
  verifyFiles(candidate.files, staleFiles, "retained stale candidate")

  const head = await call("workspace-head", {})
  assert(head?.revisionID === revisionID, "stale candidate replaced the committed head")
  const headRead = await call("workspace-read", { revisionID: head.revisionID })
  assert(headRead?.revisionID === revisionID && headRead.parentRevision === baseRevision, "verified head revision changed")
  const headFiles = verifyFiles(headRead.files, editedFiles, "current head")
  assert(JSON.stringify(headFiles) === JSON.stringify(verifiedFiles), "head differs from the verified edit")

  const gitTree = await materializeAndCheck(headRead.files)
  return {
    status: "passed",
    localProcessOnly: true,
    baseRevision,
    revisionID,
    parentRevision: baseRevision,
    candidateRevision,
    candidateParentRevision: conflict.parentRevision,
    headRevision: head.revisionID,
    conflict: { status: conflict.status, headUnchanged: true, candidateRetained: true },
    files: headFiles,
    gitTree,
    recoveredConflict,
    editRecovery: await recoverEdit(call, revisionID),
    nativeCheck: "git add --all; git diff --cached --check; git write-tree; verify tree modes and blobs",
  }
}

/** Qualify native check-result publication on a separately initialized Stow profile. */
export async function qualifyWorkspaceCheck(call) {
  assert(typeof call === "function", "call must be a function")
  const baseFiles = [
    { path: "input.txt", data: "immutable check input\n" },
    { path: "payload.bin", data: [0, 128, 255, 23], executable: true },
  ]
  const created = await call("workspace-create", { files: baseFiles })
  const base = created.observed
  assert(base?.status === "committed", "check workspace base was not committed")
  const baseRevision = assertID(base.revisionID, "check base revision")
  const original = await call("workspace-read", { revisionID: baseRevision })
  const originalObserved = original.observed
  verifyFiles(originalObserved.files, baseFiles, "check input")

  const winnerRequest = { requestID: randomUUID(), inputRevision: baseRevision, completionSHA256: "a".repeat(64) }
  const loserRequest = { requestID: randomUUID(), inputRevision: baseRevision, completionSHA256: "b".repeat(64) }
  const winnerRow = await call("workspace-publish-check", winnerRequest)
  const winner = winnerRow.observed
  assert(winner?.status === "committed" && winner.revisionID === winnerRequest.requestID &&
    winner.parentRevision === baseRevision, "check result did not publish as its requested child")
  const winnerRead = await call("workspace-read", { revisionID: winner.revisionID })
  assert(winnerRead.observed.checkSHA256 === winnerRequest.completionSHA256, "published check digest was not retained")
  verifyFiles(winnerRead.observed.files, baseFiles, "same-content check child")

  const loserRow = await call("workspace-publish-check", loserRequest)
  const loser = loserRow.observed
  assert(loser?.status === "conflict" && loser.candidateRevision === loserRequest.requestID &&
    loser.parentRevision === baseRevision && loser.headRevision === winner.revisionID,
  "stale check result did not retain its conflicting candidate")
  const loserRead = await call("workspace-read", { revisionID: loser.candidateRevision })
  assert(loserRead.observed.checkSHA256 === loserRequest.completionSHA256, "losing candidate digest was not retained")
  verifyFiles(loserRead.observed.files, baseFiles, "retained losing check candidate")

  const laterRow = await call("workspace-edit", {
    expected: winner.revisionID,
    edits: [{ path: "later.txt", data: "later head\n" }],
  })
  const later = laterRow.observed
  assert(later?.status === "committed" && later.parentRevision === winner.revisionID,
    "later workspace update did not advance from the check result")

  const winnerReplayRow = await call("workspace-publish-check", winnerRequest)
  const winnerReplay = winnerReplayRow.observed
  assert(winnerReplay.status === "committed" && winnerReplay.revisionID === winner.revisionID &&
    winnerReplay.parentRevision === baseRevision, "later head prevented ancestry-proven check replay")
  const loserReplayRow = await call("workspace-publish-check", loserRequest)
  const loserReplay = loserReplayRow.observed
  assert(loserReplay.status === "conflict" && loserReplay.candidateRevision === loserRequest.requestID &&
    loserReplay.headRevision === later.revisionID, "later head lost the retained losing candidate conflict")
  assertReadOnlyReplay(laterRow, winnerReplayRow, "committed check replay")
  assertReadOnlyReplay(winnerReplayRow, loserReplayRow, "losing check replay")

  await expectRejected(call, "workspace-publish-check", { ...winnerRequest, completionSHA256: "c".repeat(64) },
    "committed candidate accepted a conflicting completion digest")
  await expectRejected(call, "workspace-publish-check", { ...loserRequest, completionSHA256: "d".repeat(64) },
    "losing candidate accepted a conflicting completion digest")
  const head = await call("workspace-head", {})
  assert(head.observed.revisionID === later.revisionID, "check publication changed the later workspace head")

  return {
    status: "passed",
    baseRevision,
    requestID: winnerRequest.requestID,
    revisionID: winner.revisionID,
    parentRevision: baseRevision,
    completionSHA256: winnerRequest.completionSHA256,
    laterRevision: later.revisionID,
    losingCandidate: {
      requestID: loserRequest.requestID,
      completionSHA256: loserRequest.completionSHA256,
      status: loser.status,
      parentRevision: loser.parentRevision,
      retained: true,
    },
    exactReplayAfterLaterHead: winnerReplay.status,
    losingReplayAfterLaterHead: loserReplay.status,
    conflictingDigestsRejected: true,
    replayWrites: replayWrites(winnerReplayRow, loserReplayRow),
  }
}

function assertReadOnlyReplay(beforeRow, replayRow, label) {
  if (Number.isInteger(replayRow.writes)) {
    assert(replayRow.writes === 0, `${label} performed storage writes`)
    return
  }
  assert(beforeRow.usage && replayRow.usage && JSON.stringify(beforeRow.usage) === JSON.stringify(replayRow.usage),
    `${label} changed embedded storage usage`)
}

function replayWrites(...rows) {
  const writes = rows.map(row => row.writes)
  return writes.every(Number.isInteger) ? writes : "verified-by-unchanged-embedded-usage"
}

async function expectRejected(call, name, payload, message) {
  let rejected = false
  let writes
  try {
    const row = await call(name, payload)
    rejected = row.rejected === true || row.status >= 400
    writes = row.writes
  } catch (error) {
    rejected = true
    writes = error.storageWrites
  }
  assert(rejected, message)
  if (Number.isInteger(writes)) assert(writes === 0, `${message}: rejection wrote storage`)
}
