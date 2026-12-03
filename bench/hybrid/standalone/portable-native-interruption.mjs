import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { lstat, readFile, realpath, rm } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"

const QEMU_EXECUTABLE = "/Applications/Docker.app/Contents/MacOS/qemu-system-aarch64"
function phase(name) { process.stderr.write(`native-interruption.${name}\n`) }
function safeError(error) {
  const name = error instanceof Error ? error.name : "Error"
  const code = error && typeof error === "object" && "code" in error ? ` code=${String(error.code).slice(0, 48)}` : ""
  const message = error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)
  return `${name}${code}: ${message}`
}

function processSnapshot() {
  const result = Bun.spawnSync(["/bin/ps", "-ww", "-axo", "pid=,ppid=,stat=,command="], {
    env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", LANG: "C" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  if (result.exitCode !== 0) throw new Error("Could not inspect local fixture process table")
  return result.stdout.toString().split("\n").flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), state: match[3], command: match[4] }] : []
  })
}

function processForPID(pid) { return processSnapshot().find(item => item.pid === pid) }

function qemuJobDirectory(command) {
  const input = command.match(/file=([^,\s]+\/job\.raw),format=raw,readonly=on/)
  const serial = command.match(/-serial file:([^,\s]+\/serial\.log)/)
  if (!input || !serial) throw new Error("Live QEMU command does not match the fixture job layout")
  const jobDirectory = dirname(input[1])
  if (dirname(serial[1]) !== jobDirectory || !basename(jobDirectory).startsWith("aboiteau-qemu-job-")) {
    throw new Error("Live QEMU does not own a private fixture job directory")
  }
  return jobDirectory
}

async function waitForQemuChild(runner, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const processes = processSnapshot()
    const runnerProcess = processes.find(item => item.pid === runner.pid)
    if (!runnerProcess || runnerProcess.command !== runner.command) throw new Error("Native runner identity changed before QEMU launch")
    const children = processes.filter(item => item.ppid === runner.pid && item.command.startsWith(QEMU_EXECUTABLE + " "))
    if (children.length === 1) {
      const qemu = children[0]
      const jobDirectory = qemuJobDirectory(qemu.command)
      const [jobInfo, resultInfo] = await Promise.all([lstat(join(jobDirectory, "job.raw")), lstat(join(jobDirectory, "result.raw"))])
      if (!jobInfo.isFile() || !resultInfo.isFile() || qemu.state.startsWith("Z")) throw new Error("QEMU is not actively running its fixture job")
      return { pid: qemu.pid, command: qemu.command, runnerPID: runner.pid, jobDirectory }
    }
    if (children.length > 1) throw new Error("More than one QEMU child was launched for the fixture runner")
    await Bun.sleep(100)
  }
  throw new Error("The exact native QEMU child did not become observable")
}

function assertProcessIdentity(identity) {
  const current = processForPID(identity.pid)
  if (!current || current.command !== identity.command || current.state.startsWith("Z")) {
    throw new Error("Fixture process identity is no longer live")
  }
  return current
}

function signalOwnedProcess(identity, signal) {
  assertProcessIdentity(identity)
  try { process.kill(identity.pid, signal); return "signaled" }
  catch (error) {
    if (error?.code !== "ESRCH") throw error
    const current = processForPID(identity.pid)
    if (!current || current.state.startsWith("Z") || current.command !== identity.command) return "already-stopped"
    throw error
  }
}

async function waitForProcessGone(identity, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const current = processForPID(identity.pid)
    if (!current) return "absent"
    // macOS may keep a killed child visible as a zombie until its parent reaps
    // it, with the command shortened to `(bun)` or `(qemu-system-aarch64)`.
    // The PID was authenticated before signaling; a zombie cannot execute.
    if (current.state.startsWith("Z")) return "zombie"
    // This wait is only called after signaling the previously authenticated
    // exact process. A changed identity means that process no longer owns PID;
    // never signal the new occupant.
    if (current.command !== identity.command) return "identity-changed"
    await Bun.sleep(50)
  }
  throw new Error("Fixture process did not stop")
}

async function stopFixtureRunner(runner, qemu, runnerFinished) {
  assertProcessIdentity(runner)
  assertProcessIdentity(qemu)
  phase("before-runner-signal")
  signalOwnedProcess(runner, "SIGKILL")
  await boundedWait(runnerFinished, "interrupted collector did not observe runner exit")
  await waitForProcessGone(runner)
  phase("runner-stopped")
  assertProcessIdentity(qemu)
}

async function removeFixtureQemuJobDirectory(directory) {
  let info
  try { info = await lstat(directory) }
  catch (error) { if (error?.code === "ENOENT") return; throw error }
  const jobDirectory = await realpath(directory)
  const tempRoot = await realpath("/private/tmp")
  const rel = relative(tempRoot, jobDirectory)
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || !basename(jobDirectory).startsWith("aboiteau-qemu-job-")) {
    throw new Error("Refusing to clean a QEMU directory outside the private temp root")
  }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new Error("Refusing to clean an unexpected QEMU job directory")
  }
  await rm(directory, { recursive: true, force: false })
  await assert.rejects(lstat(directory))
}

async function stopFixtureQemu(qemu) {
  assertProcessIdentity(qemu)
  phase("before-qemu-signal")
  signalOwnedProcess(qemu, "SIGKILL")
  await waitForProcessGone(qemu)
  phase("qemu-stopped-unverified")
  await removeFixtureQemuJobDirectory(qemu.jobDirectory)
}

export async function runOwnedProcessStopDryCheck() {
  const child = Bun.spawn({ cmd: [process.execPath, "--no-env-file", "-e", "await Bun.sleep(30000)", "--native-owned-stop-dry-check"],
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: "/nonexistent", LANG: "C" },
    stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  let identity
  try {
    const current = await boundedWait((async () => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const row = processForPID(child.pid)
        if (row?.command.includes("native-owned-stop-dry-check")) return row
        await Bun.sleep(20)
      }
      throw new Error("owned subprocess was not visible")
    })(), "owned subprocess visibility timed out", 6000)
    identity = { pid: child.pid, command: current.command }
    signalOwnedProcess(identity, "SIGKILL")
    const exitCode = await boundedWait(child.exited, "owned subprocess did not exit", 5000)
    const reapObservation = await waitForProcessGone(identity, 5000)
    return { exitCode, stopped: true, reapObservation }
  } finally {
    const current = identity && processForPID(identity.pid)
    if (!identity) child.kill("SIGKILL")
    else if (current && !current.state.startsWith("Z") && current.command === identity.command) {
      signalOwnedProcess(identity, "SIGKILL")
      await boundedWait(child.exited, "owned subprocess cleanup timed out", 5000)
    }
  }
}

function boundedWait(promise, message, timeoutMs = 90_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(message)), timeoutMs)
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolvePromise(value) }, error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
  })
}

export async function runNativeInterruptionEpisode({ product, api, repositoryRoot, registerCleanup,
  readWorkspaceHead, readWorkspaceRevision }) {
  phase("waiting-for-execute-runner")
  const started = await boundedWait(product.runnerStarted, "native execute runner did not start")
  const requestID = await boundedWait(product.nativeRequestID(), "native request ID was not pinned")
  assert.equal(started.requestID, requestID)
  assert.equal(started.mode, "execute")
  const runnerRow = processForPID(started.pid)
  assert.ok(runnerRow?.command.includes(join(repositoryRoot, "bench/hybrid/harness/native-writer-runner.ts")))
  assert.ok(runnerRow?.command.includes(requestID))
  const runner = { pid: started.pid, command: runnerRow.command }
  let qemu
  registerCleanup(async () => {
    const cleanupProblems = []
    let children
    try { children = processSnapshot().filter(item => item.ppid === runner.pid && item.command.startsWith(QEMU_EXECUTABLE + " ")) }
    catch { children = []; cleanupProblems.push("process table unavailable") }
    const qemus = qemu ? [qemu] : []
    for (const child of children) {
      if (qemus.some(item => item.pid === child.pid)) continue
      let jobDirectory
      try { jobDirectory = qemuJobDirectory(child.command) }
      catch { jobDirectory = undefined }
      qemus.push({ pid: child.pid, command: child.command, runnerPID: runner.pid, jobDirectory })
    }
    const currentRunner = processForPID(runner.pid)
    if (currentRunner) {
      if (currentRunner.state.startsWith("Z")) { /* authenticated runner is stopped and awaiting reap */ }
      else if (currentRunner.command !== runner.command) cleanupProblems.push("runner PID identity changed")
      else {
        try {
          signalOwnedProcess(runner, "SIGKILL")
          await waitForProcessGone(runner)
        } catch (error) { cleanupProblems.push(`exact runner stop failed: ${safeError(error)}`) }
      }
    }
    for (const child of qemus) {
      const currentQemu = processForPID(child.pid)
      if (currentQemu) {
        if (currentQemu.state.startsWith("Z")) { /* authenticated QEMU is stopped and awaiting reap */ }
        else if (currentQemu.command !== child.command) cleanupProblems.push("QEMU PID identity changed")
        else {
          try {
            signalOwnedProcess(child, "SIGKILL")
            await waitForProcessGone(child)
          } catch (error) { cleanupProblems.push(`exact QEMU stop failed: ${safeError(error)}`) }
        }
      }
      if (child.jobDirectory) {
        try { await removeFixtureQemuJobDirectory(child.jobDirectory) }
        catch { cleanupProblems.push("validated QEMU job directory cleanup failed") }
      } else cleanupProblems.push("stopped exact QEMU but left its unvalidated job directory untouched")
    }
    if (cleanupProblems.length) throw new Error(`Interrupted native fixture cleanup incomplete: ${cleanupProblems.join(", ")}`)
  })
  qemu = await waitForQemuChild(runner)
  const markerPath = join(product.collectorRoot, requestID, requestID, "machine-started.json")
  const resultPath = join(product.collectorRoot, requestID, requestID, "machine-result.json")
  const markerBefore = await readFile(markerPath)
  await assert.rejects(lstat(resultPath), error => error?.code === "ENOENT")
  const headBefore = (await readWorkspaceHead(api)).revisionID
  assertProcessIdentity(qemu)

  await stopFixtureRunner(runner, qemu, product.executeCollectorFinished)
  await boundedWait(product.executeCollectorFinished, "interrupted execute collector did not return")
  assertProcessIdentity(qemu)
  phase("waiting-for-unknown-observation")
  const firstObservation = await boundedWait(product.waitReturned, "standalone result did not expose the unverified outcome", 45_000)
  assert.equal(firstObservation.status, "unknown")
  assert.equal(product.interrupted?.requestID, requestID)
  assert.equal(product.interrupted?.state?.phase, "running")
  assert.equal(product.interrupted?.state?.budgetReservation?.dispatched, true)
  const reservationID = product.interrupted.state.budgetReservation.reservationID

  await product.reopenNativeCollector()
  phase("host-reopened")
  const recoveredRunner = await boundedWait(product.recoveryRunnerStarted, "reopened host did not try bounded result recovery")
  assert.equal(recoveredRunner.requestID, requestID)
  assert.equal(recoveredRunner.mode, "recover")
  assert.notEqual(recoveredRunner.pid, runner.pid)
  assertProcessIdentity(qemu)
  await boundedWait(product.recoveryCollectorFinished, "reopened collector did not preserve the unknown outcome")
  phase("recovery-refused-relaunch")
  assertProcessIdentity(qemu)
  const executeStarts = product.runnerStarts.filter(item => item.requestID === requestID && item.mode === "execute")
  const recoveryStarts = product.runnerStarts.filter(item => item.requestID === requestID && item.mode === "recover")
  assert.equal(executeStarts.length, 1, "the exact request was dispatched to one execute runner")
  assert.equal(recoveryStarts.length, 1, "reopen used one recovery runner without re-execution")

  const processesForJob = () => processSnapshot().filter(item => item.command.startsWith(QEMU_EXECUTABLE + " ") &&
    item.command.includes(join(qemu.jobDirectory, "job.raw")))
  const sameJobVMs = processesForJob()
  assert.equal(sameJobVMs.length, 1, "recovery did not launch a second VM for the same job")
  assert.equal(sameJobVMs[0].pid, qemu.pid)
  const state = await product.state()
  assert.equal(state.phase, "running")
  assert.equal(state.turnID, product.interrupted.state.turnID)
  assert.equal(state.budgetReservation?.reservationID, reservationID)
  assert.equal(state.budgetReservation?.dispatched, true)
  const turn = state.turns.find(item => item.id === state.turnID)
  assert.equal(turn?.state, "running")
  const output = await product.turnOutput(state.turnID)
  assert.equal(output?.reply, undefined, "terminal reply remains unretained while native proof is unknown")
  const rows = await product.nativeJobRows(requestID)
  assert.equal(rows.host?.outcomeUnknown, true)
  assert.equal(rows.host?.proof, undefined)
  assert.equal(rows.host?.result, undefined)
  assert.equal(rows.coordinator?.job?.requestID, requestID)
  assert.equal(rows.coordinator?.result, undefined)
  assert.equal(rows.coordinator?.handoff?.phase, "ready")
  const headAfterRecovery = (await readWorkspaceHead(api)).revisionID
  assert.equal(headAfterRecovery, headBefore, "unverified native edits were not published to Stow")
  const headRevision = await readWorkspaceRevision(api, headAfterRecovery)
  assert.ok(!headRevision.files.some(file => file.path === "native-result.txt"))
  const budget = await product.budgetLedger()
  assert.equal(budget.holds.size, 1)
  assert.equal([...budget.holds.values()][0]?.reservationID, reservationID)
  assert.equal(budget.retirements.size, 0)
  assert.deepEqual(await readFile(markerPath), markerBefore, "the one durable launch marker remains immutable")
  await assert.rejects(lstat(resultPath), error => error?.code === "ENOENT")

  await stopFixtureQemu(qemu)
  registerCleanup(undefined)
  const stoppedState = await product.state()
  const stoppedRows = await product.nativeJobRows(requestID)
  assert.equal(stoppedState.phase, "running", "PID disappearance alone did not release the turn")
  assert.equal(stoppedState.budgetReservation?.reservationID, reservationID)
  assert.equal(stoppedState.budgetReservation?.dispatched, true)
  assert.equal(stoppedRows.host?.outcomeUnknown, true, "collector stop without a trusted proof remains unknown")
  assert.equal(stoppedRows.host?.proof, undefined)
  assert.equal(stoppedRows.coordinator?.result, undefined)
  const stoppedBudget = await product.budgetLedger()
  assert.equal(stoppedBudget.holds.size, 1)
  assert.equal([...stoppedBudget.holds.values()][0]?.reservationID, reservationID)
  assert.equal(stoppedBudget.retirements.size, 0)
  assert.equal((await readWorkspaceHead(api)).revisionID, headBefore)
  await assert.rejects(lstat(resultPath), error => error?.code === "ENOENT")
  return { requestID, mode: "recover-refused", executeRunnerPID: runner.pid, recoveryRunnerPID: recoveredRunner.pid,
    qemuPID: qemu.pid, qemuCommandSHA256: createHash("sha256").update(qemu.command).digest("hex"),
    qemuWasLiveAcrossRunnerStopAndHostReopen: true, fixtureKilledRunner: true, fixtureStoppedExactQemuPID: true,
    privateQemuJobDirectoryRemoved: true, launchMarkerSHA256: createHash("sha256").update(markerBefore).digest("hex"),
    resultFileAbsent: true, authenticatedMachineStopProof: false, hostOutcome: "unknown", stowHeadAdvanced: false,
    finalReplyRetained: false, reservationHeld: true, originalReservationID: reservationID,
    executeRunnerStarts: executeStarts.length, recoveryRunnerStarts: recoveryStarts.length,
    duplicateQemuLaunches: 0, nativeInputRevision: headBefore }
}
