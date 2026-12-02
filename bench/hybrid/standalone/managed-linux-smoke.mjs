import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { chmod, copyFile, lstat, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

const PACKAGE = "/package"
const HOST = join(PACKAGE, "import-host.js")
const STOW = join(PACKAGE, "stow-s3")
const MANIFEST = join(PACKAGE, "manifest.json")
const PROC = "/proc"
const START_MS = 10_000
const EXIT_MS = 12_000
const POLL_MS = 100
const env = { PATH: "/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", LANG: "C" }
const selection = { repository: "https://github.com/fixture/private", baseBranch: "main", workingBranch: "aboiteau/managed-linux-smoke" }

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

async function readWithin(reader, deadline) {
  let timer
  try {
    return await Promise.race([
      reader.read(),
      new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, deadline - Date.now())) }),
    ])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

async function waitUntil(check, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(POLL_MS)
  }
  throw new Error(message)
}

async function readStartup(stdout, timeoutMs = START_MS) {
  const reader = stdout.getReader()
  const bytes = []
  let length = 0
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      const part = await readWithin(reader, deadline)
      if (part.timedOut) throw new Error("Importer host startup timed out")
      if (part.done) return { record: null, capturedBytes: length, tail: Promise.resolve(0) }
      const chunk = Buffer.from(part.value)
      bytes.push(chunk)
      length += chunk.length
      if (length > 4096) throw new Error("Importer host startup output exceeded its bound")
      const combined = Buffer.concat(bytes)
      const newline = combined.indexOf(0x0a)
      if (newline < 0) continue
      assert.equal(combined.subarray(newline + 1).toString("utf8").trim(), "", "host stdout may contain only one listening record")
      const record = JSON.parse(combined.subarray(0, newline).toString("utf8"))
      const tail = drainReader(reader)
      return { record, capturedBytes: length, tail }
    }
    throw new Error("Importer host startup timed out")
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
}

async function drainReader(reader) {
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return bytes
      bytes += part.value.byteLength
    }
  } finally { reader.releaseLock() }
}

async function drainStderr(stream, privatePeer) {
  const reader = stream.getReader()
  let bytes = 0
  let tail = ""
  let containsPeer = false
  let sample = ""
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) return { bytes, containsPeer, sample: sample.replaceAll(privatePeer, "<redacted>") }
      const chunk = Buffer.from(part.value).toString("utf8")
      containsPeer ||= Boolean(privatePeer) && (tail + chunk).includes(privatePeer)
      tail = (tail + chunk).slice(-privatePeer.length)
      if (sample.length < 2048) sample += chunk.slice(0, 2048 - sample.length)
      bytes = Math.min(64 * 1024, bytes + part.value.byteLength)
    }
  } finally { reader.releaseLock() }
}

function spawnHost(scopeRoot, installation, privatePeer) {
  const child = Bun.spawn([process.execPath, "--no-install", installation.host, scopeRoot, "0"], {
    cwd: installation.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  return { child, stderr: drainStderr(child.stderr, privatePeer) }
}

async function listenHost(scopeRoot, installation, hosts, peer) {
  const host = spawnHost(scopeRoot, installation, peer)
  hosts.push(host)
  const announced = await readStartup(host.child.stdout)
  if (!announced.record || typeof announced.record.listening !== "string") {
    const [exitCode, diagnostics] = await Promise.all([host.child.exited, host.stderr])
    throw new Error(`managed host did not announce its loopback address (exit=${exitCode}, stderr=${diagnostics.sample || "<empty>"})`)
  }
  const origin = new URL(announced.record.listening)
  assert.equal(origin.hostname, "127.0.0.1", "managed host must bind only to loopback")
  return { ...host, origin, stdoutTail: announced.tail }
}

async function request(origin, path, peer, body = {}) {
  return fetch(new URL(path, origin), {
    method: "POST",
    headers: { ...(peer ? { authorization: `Bearer ${peer}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  })
}

async function procState(pid) {
  try {
    const stat = await readFile(join(PROC, String(pid), "stat"), "utf8")
    const close = stat.lastIndexOf(")")
    return stat.slice(close + 2, close + 3)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return undefined
    throw error
  }
}

async function directStowChildren(hostPID, expectedBinary) {
  let children
  try { children = (await readFile(join(PROC, String(hostPID), "task", String(hostPID), "children"), "utf8")).trim().split(/\s+/).filter(Boolean) }
  catch { return [] }
  const matches = []
  for (const child of children) {
    try {
      const executable = await readlink(join(PROC, child, "exe"))
      if (executable === expectedBinary || executable === `${expectedBinary} (deleted)`) matches.push(Number(child))
    } catch { /* A child may exit while the process list is being read. */ }
  }
  return matches
}

async function identifyStow(host, expectedBinary, expectedSHA256) {
  assert.equal(await realpath(expectedBinary), expectedBinary, "cached Stow child path must be canonical")
  assert.equal(createHash("sha256").update(await readFile(expectedBinary)).digest("hex"), expectedSHA256,
    "cached Stow child bytes differ from the packaged pin")
  const stat = await lstat(expectedBinary)
  assert.ok(stat.isFile() && (stat.mode & 0o111) !== 0 && (stat.mode & 0o222) === 0,
    "cached Stow child must be executable and read-only")
  return waitUntil(async () => {
    const children = await directStowChildren(host.child.pid, expectedBinary)
    return children.length === 1 ? children[0] : undefined
  }, 5000, "Could not identify the host's unique Stow child in /proc")
}

async function waitProcessGone(pid, description) {
  await waitUntil(async () => {
    const state = await procState(pid)
    return state === undefined || state === "Z" || state === "X"
  }, EXIT_MS, `${description} did not exit within the bound`)
}

async function waitExit(host, timeoutMs, description) {
  let timer
  try {
    return await Promise.race([
      host.child.exited,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${description} did not exit within the bound`)), timeoutMs) }),
    ])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

async function stopIfRunning(host) {
  if (host.child.exitCode !== null || host.child.signalCode !== null) return
  host.child.kill("SIGTERM")
  await waitExit(host, EXIT_MS, "Importer host shutdown")
}

async function initializeScope(base, installation, stowSHA256) {
  const scopeRoot = join(base, "scope")
  const selectionPath = join(base, "selection.json")
  const binding = { schemaVersion: 1, bindingID: randomUUID(), ...selection, status: "pending", baseCommit: null }
  await writeFile(selectionPath, JSON.stringify({ workspaceRepository: binding }), { mode: 0o600, flag: "wx" })
  const result = Bun.spawnSync([process.execPath, "--no-install", installation.host, "init-managed", scopeRoot,
    "managed-linux-smoke", "managed-linux-smoke-conversation", "managed-linux-smoke-workspace", "managed-linux-smoke",
    selectionPath, installation.stow, stowSHA256], { cwd: installation.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: START_MS })
  assert.equal(result.exitCode, 0, "init-managed rejected the packaged Stow pin")
  assert.deepEqual(JSON.parse(result.stdout.toString()), { status: "installed" })
  return scopeRoot
}

async function packageIdentity() {
  assert.equal(process.platform, "linux", "managed Linux smoke only runs inside Linux")
  assert.notEqual(process.getuid?.(), 0, "managed Linux smoke must run unprivileged")
  await lstat(HOST)
  await lstat(STOW)
  const manifest = JSON.parse(await readFile(MANIFEST, "utf8"))
  const pinned = manifest.files?.["stow-s3"]?.sha256
  assert.match(pinned, /^[a-f0-9]{64}$/, "package manifest must pin stow-s3 by SHA-256")
  assert.equal(createHash("sha256").update(await readFile(STOW)).digest("hex"), pinned, "packaged Stow binary differs from manifest")
  const root = await mkdtemp("/tmp/managed-linux-install-")
  await chmod(root, 0o700)
  const host = join(root, "import-host.js"), stow = join(root, "stow-s3")
  try {
    const hostSource = await readFile(HOST)
    await Promise.all([copyFile(HOST, host), copyFile(STOW, stow)])
    await Promise.all([chmod(host, 0o555), chmod(stow, 0o555)])
    assert.deepEqual(await readFile(host), hostSource, "host copy changed during installation")
    assert.equal(createHash("sha256").update(await readFile(stow)).digest("hex"), pinned, "installed Stow copy differs from its pin")
    const hostStat = await lstat(host), stowStat = await lstat(stow)
    assert.ok((hostStat.mode & 0o555) === 0o555 && (hostStat.mode & 0o222) === 0, "installed host must be executable and read-only")
    assert.ok((stowStat.mode & 0o555) === 0o555 && (stowStat.mode & 0o222) === 0, "installed Stow must be executable and read-only")
    return { stowSHA256: pinned, root, host, stow }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function checkAuthorization(origin, peer) {
  const body = { revisionID: randomUUID(), parentRevision: randomUUID() }
  const noPeer = await request(origin, "/workspace-inspect", undefined, body)
  const foreignPeer = await request(origin, "/workspace-inspect", "foreign-managed-peer-credential", body)
  const accepted = await request(origin, "/workspace-inspect", peer, body)
  assert.equal(noPeer.status, 401, "missing private peer must be rejected")
  assert.equal(foreignPeer.status, 401, "foreign private peer must be rejected")
  assert.equal(accepted.status, 200, "bound private peer must be accepted")
  const inspection = await accepted.json()
  assert.equal(inspection.status, "unknown", "new empty store should report an unknown named revision")
  assert.equal(inspection.writes, 0, "read-only inspection must perform zero writes")
  return { missingPeerStatus: noPeer.status, foreignPeerStatus: foreignPeer.status, validPeerStatus: accepted.status }
}

async function pathExists(path) {
  try { await lstat(path); return true }
  catch (error) { if (error.code === "ENOENT") return false; throw error }
}

async function rejectMissingStow(scopeRoot, installation, hosts, peer) {
  await rm(join(scopeRoot, "stow-data"), { recursive: true, force: true })
  const attempt = spawnHost(scopeRoot, installation, peer)
  hosts.push(attempt)
  const announced = await readStartup(attempt.child.stdout)
  assert.equal(announced.record, null, "missing persisted Stow data must be rejected before listening")
  assert.equal(announced.capturedBytes, 0, "failed startup must not announce a listening record")
  const exitCode = await waitExit(attempt, EXIT_MS, "missing-data host rejection")
  assert.notEqual(exitCode, 0, "missing persisted Stow data must fail closed")
  assert.equal((await attempt.stderr).containsPeer, false, "host startup diagnostics must not print the private peer credential")
  assert.ok((await readFile(join(scopeRoot, "peer-token"), "utf8")).trim() === peer, "scope peer token changed during failed startup")
}

async function runSmoke() {
  const identity = await packageIdentity()
  const hosts = []
  let base
  try {
    assert.ok(await procState(process.pid), "Linux /proc must expose this process")
    base = await mkdtemp("/tmp/managed-linux-smoke-")
    await chmod(base, 0o700)
    const scopeRoot = await initializeScope(base, identity, identity.stowSHA256)
    const cachedBinary = join(scopeRoot, "stow-cache", `stow-${identity.stowSHA256}`)
    const peer = (await readFile(join(scopeRoot, "peer-token"), "utf8")).trim()
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(peer), "managed scope did not provision a private peer token")

    const first = await listenHost(scopeRoot, identity, hosts, peer)
    const firstChildPID = await identifyStow(first, cachedBinary, identity.stowSHA256)
    const authorization = await checkAuthorization(first.origin, peer)

    const competitor = spawnHost(scopeRoot, identity, peer)
    hosts.push(competitor)
    const competitorLine = await readStartup(competitor.child.stdout)
    assert.equal(competitorLine.record, null, "a concurrent host must not announce a listener")
    assert.equal(competitorLine.capturedBytes, 0, "a rejected competitor must not emit a listening record")
    const competitorCode = await waitExit(competitor, EXIT_MS, "competing importer rejection")
    assert.notEqual(competitorCode, 0, "a competing process unexpectedly acquired the importer scope")
    assert.equal((await competitor.stderr).containsPeer, false, "competing startup failure must not print credentials")

    first.child.kill("SIGKILL")
    const firstHostCode = await waitExit(first, EXIT_MS, "SIGKILLed importer host")
    assert.notEqual(firstHostCode, 0, "SIGKILLed importer host unexpectedly succeeded")
    assert.equal(await first.stdoutTail, 0, "host stdout emitted data after its listening record")
    await waitProcessGone(firstChildPID, "Stow child after parent SIGKILL")

    const restarted = await listenHost(scopeRoot, identity, hosts, peer)
    const secondChildPID = await identifyStow(restarted, cachedBinary, identity.stowSHA256)
    assert.notEqual(secondChildPID, firstChildPID, "restart did not create a distinct Stow child")
    const restartAuthorization = await request(restarted.origin, "/workspace-inspect", peer,
      { revisionID: randomUUID(), parentRevision: randomUUID() })
    assert.equal(restartAuthorization.status, 200, "bound scope did not recover after host restart")
    const restartInspection = await restartAuthorization.json()
    assert.equal(restartInspection.status, "unknown")
    assert.equal(restartInspection.writes, 0)

    process.kill(secondChildPID, "SIGKILL")
    await waitProcessGone(secondChildPID, "Stow child after explicit SIGKILL")
    const childFailureCode = await waitExit(restarted, EXIT_MS, "host after Stow child loss")
    assert.notEqual(childFailureCode, 0, "host did not report unexpected managed Stow child loss")
    assert.equal(await restarted.stdoutTail, 0, "host stdout emitted data after its listening record")

    await rejectMissingStow(scopeRoot, identity, hosts, peer)
    assert.equal(await pathExists(join(scopeRoot, "stow-ready.json")), false,
      "managed readiness must remain process-local")

    return {
      schemaVersion: 1,
      result: "passed",
      platform: "linux",
      unprivileged: true,
      externalNetworking: "disabled-by-verifier",
      package: { host: "/package/import-host.js", stowBinary: "/package/stow-s3", stowSHA256: identity.stowSHA256 },
      assertions: {
        initManaged: true,
        managedHostListenedOnLoopback: true,
        authorization,
        concurrentScopeDenied: true,
        hostSIGKILLStoppedItsIdentifiedStowChild: true,
        sameScopeRestartAccepted: true,
        unexpectedStowChildDeathMadeHostFail: true,
        erasedStowDataRejectedBeforeListening: true,
      },
      successfulHostGenerations: 2,
      startupAttempts: 4,
      peerCredentialPrinted: false,
      readinessPersistedToFile: false,
    }
  } finally {
    for (const host of hosts) {
      try { await stopIfRunning(host) } catch { host.child.kill("SIGKILL"); await waitExit(host, EXIT_MS, "smoke cleanup") }
    }
    if (base) await rm(base, { recursive: true, force: true })
    await rm(identity.root, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try { process.stdout.write(JSON.stringify(await runSmoke()) + "\n") }
  catch (error) {
    process.stdout.write(JSON.stringify({ schemaVersion: 1, result: "failed", reason: error instanceof Error ? error.message.slice(0, 240) : "unknown failure" }) + "\n")
    process.exitCode = 1
  }
}
