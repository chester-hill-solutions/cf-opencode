import { controllerPaths } from "./controller-paths.ts"
import assert from "node:assert/strict"
import { createServer } from "node:net"
import { createHash, randomUUID, randomBytes } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { OpenCode } from "../../../runtime/opencode/node_modules/@opencode/client/dist/promise/index.js"
import { resolve as resolvePluginHost } from "../../../runtime/opencode/node_modules/@opencode/plugin/dist/host.js"
import { startManagedStow } from "../../../scripts/managed-stow.ts"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../../../scripts/standalone-workspace-ledger.ts"
import { parseImportScope, verifyManagedStowBinary } from "../../../scripts/importer-scope.ts"
import { stowWorkspaceObjectAPI } from "../../../workspace-repository-import-stow.ts"
import { createWorkspace, readWorkspaceFile } from "../../../runtime/stow/workspace.mjs"
import { managedWorkspaceRoute } from "../../../scripts/managed-workspace-routes.ts"
import { readWorkspaceHead, readWorkspaceRevision, tryReserveNativeWorkspaceWriter,
  cancelUnissuedNativeWorkspaceWriter, inspectNativeWorkspaceWriter, abortNativeWorkspaceWriter,
  publishWorkspaceEditsWithWriter } from "../../../runtime/stow/workspace.mjs"
import { createJoinedHooks, lockedProductReceipt } from "./portable-joined-hooks.mjs"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const [binaryPath, expectedBinarySHA256, mode] = process.argv.slice(2)
const lockedMode = mode === "--locked-turn"
const lockedProductMode = mode === "--locked-turn-product"
const sqliteCut = mode === "--sqlite-stage" ? "stage" : mode === "--sqlite-publish" ? "publish" : undefined
const lockedSource = lockedMode || lockedProductMode || !!sqliteCut
const ownerMode = mode === "--owner-interruption" || lockedSource
if ((lockedMode || lockedProductMode) && process.platform !== "linux") throw new Error(`${mode} requires Linux flock`)
if (mode !== undefined && !ownerMode && mode !== "--product" && mode !== "--native-writer" && mode !== "--native-interruption") throw new Error("unknown standalone verifier mode")
const nativeInterruptionMode = mode === "--native-interruption"
const nativeWriterMode = mode === "--native-writer" || nativeInterruptionMode
const productMode = mode === "--product" || nativeWriterMode || lockedProductMode
const eventMode = binaryPath === "--event-contract"
const questionFormGapMode = eventMode && expectedBinarySHA256 === "--question-form-gap"
if (productMode || eventMode) console.log = (...args) => console.error(...args)
const contract = eventMode ? await import("./event-contract.mjs") : undefined
if (eventMode && process.argv.length !== (questionFormGapMode ? 4 : 3)) {
  throw new Error("Usage: portable-opencode-verify.mjs --event-contract [--question-form-gap]")
}
const versions = contract?.preflight()
const binarySHA256 = eventMode ? undefined : await verifyBinary()

async function verifyBinary() {
  if (!binaryPath || !isAbsolute(binaryPath) || !expectedBinarySHA256 || !/^[a-f0-9]{64}$/.test(expectedBinarySHA256)) {
    throw new Error("Usage: bun portable-opencode-verify.mjs STOW_BINARY ABSOLUTE_BINARY_SHA256")
  }
  const binarySHA256 = createHash("sha256").update(await readFile(binaryPath)).digest("hex")
  assert.equal(binarySHA256, expectedBinarySHA256, "supplied Stow digest does not match the binary")
  verifyManagedStowBinary({ binaryPath, binarySHA256 })
  return binarySHA256
}

const temporaryRoot = await mkdtemp(join(tmpdir(), "portable-opencode-"))
await chmod(temporaryRoot, 0o700)
const home = join(temporaryRoot, "home")
const stowRoot = join(temporaryRoot, "stow")
const paths = controllerPaths(temporaryRoot)
const { workspaceRoot, providerState, ledgerStateDirectory } = paths
const admissionPath = join(providerState, "admission.json")
const environmentReportPath = join(providerState, "environment.json")
const pluginSourcePath = fileURLToPath(new URL("./portable-opencode-plugin.ts", import.meta.url))
const pluginDirectory = join(temporaryRoot, "portable-opencode-plugin")
const port = await allocatePort()
const password = "portable-opencode-local-fixture-password"
const peerToken = randomBytes(32).toString("base64url")
const config = JSON.stringify({ model: "portable-opencode-fixture/bounded-workspace", plugins: [pluginDirectory],
  ...(eventMode ? { permissions: [{ action: "fixture.approve", resource: "*", effect: "ask" }] } : {}),
  ...(productMode ? (await import("../../../src/accounting-policy.ts")).ACCOUNTING_POLICY_CONFIG : {}) })
const baseEnvironment = {
  PATH: "/usr/bin:/bin",
  HOME: home,
  XDG_DATA_HOME: join(home, "data"),
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"),
  TMPDIR: join(temporaryRoot, "tmp"),
  LANG: "C",
  OPENCODE_PASSWORD: password,
  OPENCODE_PORT: String(port),
  OPENCODE_CHANNEL: "latest",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_CONFIG_CONTENT: config,
  PORTABLE_WORKSPACE_ORIGIN: "",
  PORTABLE_WORKSPACE_PEER: peerToken,
  PORTABLE_LEDGER_STATE: ledgerStateDirectory,
  PORTABLE_ADMISSION: admissionPath,
  PORTABLE_NATIVE_WRITER: nativeWriterMode ? "1" : "",
  ...(eventMode ? { PORTABLE_EVENT_STATE: providerState } : {}),
  ...(questionFormGapMode ? { PORTABLE_EVENT_QUESTION: "1" } : {}),
  PORTABLE_ENV_REPORT: environmentReportPath,
  PORTABLE_ALLOWED_ENV_KEYS: "[]",
}
baseEnvironment.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(baseEnvironment).sort())
const startedServices = []
let server
let workspaceRoute
let product
let client
let interruptedProcessCleanup
let primaryFailure
let cleanupFailure
const initialManifest = productMode || eventMode || ownerMode ? await sourceManifest() : undefined

async function makeNativeBaseSnapshot(writer = true) {
  const { workspaceCheckObjectOID, verifyWorkspaceCheckSnapshot } = await import("../../../src/workspace-check-snapshot.ts")
  const interruptionDelay = nativeInterruptionMode ? "  await Bun.sleep(45_000)\n" : ""
  const testSource = `import { test, expect } from "bun:test"\nimport { readFileSync, writeFileSync } from "node:fs"\ntest("authorized native result", async () => {\n${interruptionDelay}  writeFileSync("native-result.txt", "native collector proof\\n")\n  expect(readFileSync("native-result.txt", "utf8")).toBe("native collector proof\\n")\n})\n`
  const files = [{ path: "README.md", data: "standalone seeded base\n" }]
  if (writer) files.push({ path: "native-writer.test.ts", data: testSource })
  else files.push((await import("./selected-check.mjs")).executable)
  const binding = { schemaVersion: 1, bindingID: randomUUID(), status: "bound", repository: "https://github.com/example/portable-native-fixture",
    baseBranch: "main", workingBranch: "agent/portable-native-fixture", baseCommit: "0".repeat(40) }
  const objects = []
  const entries = []
  for (const file of files) {
    const bytes = Buffer.from(file.data)
    const blob = await workspaceCheckObjectOID("blob", bytes, "SHA-1")
    objects.push({ oid: blob, type: "blob", contentBase64: bytes.toString("base64") })
    entries.push({ path: file.path, blob, executable: file.executable })
  }
  const treeBytes = Buffer.concat(entries.map(({ path, blob, executable }) => Buffer.concat([
    Buffer.from(`${executable ? "100755" : "100644"} ${path}\0`), Buffer.from(blob, "hex"),
  ])))
  const tree = await workspaceCheckObjectOID("tree", treeBytes, "SHA-1")
  objects.push({ oid: tree, type: "tree", contentBase64: treeBytes.toString("base64") })
  const commitBytes = Buffer.from(`tree ${tree}\nauthor Fixture <fixture@example.invalid> 1 +0000\ncommitter Fixture <fixture@example.invalid> 1 +0000\n\nportable native base\n`)
  const commit = await workspaceCheckObjectOID("commit", commitBytes, "SHA-1")
  objects.push({ oid: commit, type: "commit", contentBase64: commitBytes.toString("base64") })
  binding.baseCommit = commit
  const snapshot = await verifyWorkspaceCheckSnapshot({ schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified",
    workspaceRepository: binding, commit, tree, objects })
  return { binding, snapshot, files }
}

try {
  await prepareDirectories()
  if (!eventMode && (!lockedSource || lockedProductMode)) await provisionStandaloneWorkspaceLedger(ledgerStateDirectory)
  await mkdir(pluginDirectory, { recursive: true, mode: 0o700 })
  await writeFile(join(pluginDirectory, "server.ts"), `export { default } from ${JSON.stringify(pathToFileURL(pluginSourcePath).href)}\n`, { mode: 0o600 })
  const pluginEntrypoints = resolvePluginHost({ directory: pluginDirectory })
  assert.ok(pluginEntrypoints.server, "pinned OpenCode plugin host resolved the fixture entrypoint")
  if (eventMode) {
    const evidence = await contract.episode({
      startServer, stopServer, waitForFixtureModel, workspaceRoot, providerState, questionFormGapMode,
    })
    assert.equal(JSON.parse(await readFile(environmentReportPath, "utf8")).clean, true)
    assert.deepEqual(await sourceManifest(), initialManifest, "event contract sources changed during run")
    process.stdout.write(JSON.stringify({ versions, sourceManifest: initialManifest, ...evidence }, null, 2) + "\n")
  } else await verifyWorkspace()
} catch (error) {
  primaryFailure = error
} finally {
  try { await interruptedProcessCleanup?.() }
  catch (error) { cleanupFailure = error }
  product?.releaseWaitRoute?.()
  await stopServer()
  await product?.close()
  await workspaceRoute?.stop(true)
  await Promise.all(startedServices.reverse().map(service => service.stop().catch(() => {})))
  await rm(temporaryRoot, { recursive: true, force: true })
}
if (cleanupFailure && primaryFailure) throw new AggregateError([primaryFailure, cleanupFailure], "Native interruption failed and owned-process cleanup was incomplete")
if (primaryFailure) throw primaryFailure
if (cleanupFailure) throw cleanupFailure

async function verifyWorkspace() {
  const nativeBase = nativeWriterMode || mode === "--product" ? await makeNativeBaseSnapshot(nativeWriterMode) : undefined
  const scope = parseImportScope({
    schemaVersion: 1,
    tenantID: "portable-opencode-tenant",
    conversationID: "portable-opencode-conversation",
    workspaceID: mode === "--product" ? randomUUID() : "portable-opencode",
    bucket: "portable-opencode",
    binding: nativeBase?.binding ?? {
      schemaVersion: 1,
      bindingID: "11111111-1111-4111-8111-111111111111",
      repository: "https://github.com/example/portable-fixture",
      baseBranch: "main",
      workingBranch: "agent/portable-fixture",
      status: "pending",
      baseCommit: null,
    },
  })
  const managedStow = await startManagedStow(stowRoot, { binaryPath, binarySHA256 }, scope)
  startedServices.push(managedStow)
  const api = stowWorkspaceObjectAPI(managedStow.readiness)
  const baseFiles = nativeBase?.files ?? [{ path: "README.md", data: "standalone seeded base\n" }]
  const base = await createWorkspace(api, baseFiles, randomUUID())
  assert.equal(base.status, "committed")
  const baseRevision = base.revisionID
  let interruption
  let journalDirectory
  if (lockedSource) {
    delete baseEnvironment.PORTABLE_LEDGER_STATE
    delete baseEnvironment.PORTABLE_ADMISSION
    delete baseEnvironment.PORTABLE_WORKSPACE_ORIGIN
    delete baseEnvironment.PORTABLE_WORKSPACE_PEER
    const { lockedTurn } = await import("./portable-locked-turn.mjs")
    interruption = await lockedTurn(api, managedStow.readiness, admissionPath, baseEnvironment,
      { onRoot(root) { journalDirectory = root }, sqliteCut, async restart() {
        await managedStow.stop()
        const next = await startManagedStow(stowRoot, { binaryPath, binarySHA256 }, scope)
        startedServices.push(next)
        return next.readiness
      } })
  } else if (ownerMode) {
    interruption = await (await import("./portable-owner-interruption.mjs")).pausePublication(api, ledgerStateDirectory)
  }
  if (interruption) interruptedProcessCleanup = interruption.close
  if (!lockedSource) {
    workspaceRoute = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      return managedWorkspaceRoute(request, new URL(request.url).pathname, peerToken, () => interruption?.route ?? api)
    } })
    baseEnvironment.PORTABLE_WORKSPACE_ORIGIN = workspaceRoute.url.origin
  }
  const joined = lockedProductMode ? createJoinedHooks(admission => privateWrite(admissionPath, JSON.stringify(admission))) : undefined
  if (productMode) {
    const { productSessionEpisode } = await import("./product-session-episode.mjs")
    if (lockedProductMode) {
      baseEnvironment.PORTABLE_LOCKED_OPERATION = admissionPath
      product = await productSessionEpisode(paths, () => client, undefined, joined)
    } else if (nativeWriterMode && nativeBase) {
      const { getOfflineQemuIdentity, PINNED_CHECKER_IMAGE } = await import("../vm/run.ts")
      const { StowNativeWriterHost } = await import("../../../src/conversation/stow-native-writer.ts")
      const { checkSource } = await import("./selected-check.mjs")
      const identity = await getOfflineQemuIdentity("hvf")
      const binding = nativeBase.snapshot.workspaceRepository
      const source = checkSource(api, nativeBase, baseRevision)
      const collectorID = randomUUID(), collectorRoot = join(providerState, "native-collector")
      const runningCollectors = new Map()
      let proofAckDropped = false
      let releaseWaitRoute
      const waitRouteReleased = new Promise(resolve => { releaseWaitRoute = resolve })
      let resolveProofReady
      const proofReady = new Promise(resolve => { resolveProofReady = resolve })
      let resolveRecoveredProof, rejectRecoveredProof
      const recoveredProof = new Promise((resolve, reject) => { resolveRecoveredProof = resolve; rejectRecoveredProof = reject })
      let resolveWaitReturned
      const waitReturned = new Promise(resolve => { resolveWaitReturned = resolve })
      let resolveRunnerStarted, resolveRecoveryRunnerStarted, resolveExecuteCollectorFinished, resolveRecoveryCollectorFinished
      const runnerStarted = new Promise(resolve => { resolveRunnerStarted = resolve })
      const recoveryRunnerStarted = new Promise(resolve => { resolveRecoveryRunnerStarted = resolve })
      const executeCollectorFinished = new Promise(resolve => { resolveExecuteCollectorFinished = resolve })
      const recoveryCollectorFinished = new Promise(resolve => { resolveRecoveryCollectorFinished = resolve })
      const runnerStarts = []
      let executeStarted = false, recoveryStarted = false, executeFinished = false, recoveryFinished = false
      const onRunnerStarted = (id, runnerMode, pid) => {
        runnerStarts.push({ requestID: id, mode: runnerMode, pid })
        if (runnerMode === "execute" && !executeStarted) { executeStarted = true; resolveRunnerStarted({ requestID: id, mode: runnerMode, pid }) }
        if (runnerMode === "recover" && !recoveryStarted) { recoveryStarted = true; resolveRecoveryRunnerStarted({ requestID: id, mode: runnerMode, pid }) }
      }
      const onCollectorFinished = (id, runnerMode) => {
        if (runnerMode === "execute" && !executeFinished) { executeFinished = true; resolveExecuteCollectorFinished({ requestID: id, mode: runnerMode }) }
        if (runnerMode === "recover" && !recoveryFinished) { recoveryFinished = true; resolveRecoveryCollectorFinished({ requestID: id, mode: runnerMode }) }
      }
      product = await productSessionEpisode(paths, () => client, {
        binding,
        grant: { scope: "workspace-write-v1", paths: ["native-result.txt"] },
        admission: {
          source,
          config: () => ({ imageID: PINNED_CHECKER_IMAGE, timeoutMs: 120_000 }),
          createHost(storage) {
            return new StowNativeWriterHost({ storage, collectorID, machineIdentityHash: identity.identityHash,
              snapshot: (revisionID, jobBinding) => source.snapshot(revisionID, jobBinding),
              async post(operation, input) {
                const ports = {
                  "workspace-try-native-writer": tryReserveNativeWorkspaceWriter,
                  "workspace-cancel-unissued-native-writer": cancelUnissuedNativeWorkspaceWriter,
                  "workspace-inspect-native-writer": inspectNativeWorkspaceWriter,
                  "workspace-abort-native-writer": abortNativeWorkspaceWriter,
                  "workspace-publish-native-edits": publishWorkspaceEditsWithWriter,
                }
                const apply = ports[operation]
                if (!apply) throw new Error("Unsupported local Stow native operation")
                return apply(api, input)
              },
            })
          },
          collect(host, requestID) {
            if (runningCollectors.has(requestID)) return
            let runnerMode
            const task = (async () => {
              const { createStandaloneNativeCollector } = await import("../../../scripts/standalone-native-collector.ts")
              const collector = createStandaloneNativeCollector({ host, repositoryRoot: repo, privateRoot: collectorRoot, collectorID,
                onRunnerStarted(id, mode, pid) {
                  if (id === requestID) { runnerMode = mode; onRunnerStarted(id, mode, pid) }
                },
                async afterProofReady(id) {
                  if (id === requestID && !proofAckDropped) {
                    proofAckDropped = true
                    resolveProofReady()
                    throw new Error("simulated collector acknowledgement loss")
                  }
                },
                afterProofSubmitted(id) { if (id === requestID) resolveRecoveredProof(id) },
              })
              await collector.collect(requestID)
            })().catch(error => {
              const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
              if (proofAckDropped && detail !== "Error: simulated collector acknowledgement loss") rejectRecoveredProof(new Error(detail))
            }).finally(() => {
              runningCollectors.delete(requestID)
              onCollectorFinished(requestID, runnerMode)
            })
            runningCollectors.set(requestID, task)
          },
          async afterWait(requestID, result) {
            if (nativeInterruptionMode && result?.status === "unknown") resolveWaitReturned(result)
            if (proofAckDropped && ["queued", "running", "unknown"].includes(result?.status)) {
              resolveWaitReturned(result)
              await waitRouteReleased
            }
          },
        },
        runnerStarted, recoveryRunnerStarted, executeCollectorFinished, recoveryCollectorFinished, runnerStarts,
        onRunnerStarted, onCollectorFinished,
        releaseWaitRoute() { releaseWaitRoute() },
        proofReady,
        recoveredProof,
        waitReturned,
        collectorRoot,
        onWait(interrupted) { product.interrupted = interrupted },
      })
    } else {
      product = await productSessionEpisode(paths, () => client, undefined, undefined, nativeBase.binding)
    }
    delete baseEnvironment.PORTABLE_ADMISSION
    if (!lockedProductMode) {
      baseEnvironment.PORTABLE_OWNER_ORIGIN = product.ownerOrigin
      baseEnvironment.PORTABLE_OWNER_PEER = product.toolPeer
    }
  }
  baseEnvironment.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(baseEnvironment).sort())

  client = await startServer()
  const location = { directory: workspaceRoot }
  await waitForFixtureModel(client, location)
  let submitted
  try { submitted = product ? await product.submit() : await submitFixture(client, interruption?.beforePrompt) }
  catch (error) { if (joined?.state.failure) throw joined.state.failure; throw error }
  if (joined) {
    assert.ifError(joined.state.failure)
    assert.equal(joined.state.admission.operationID, submitted.operationID,
      "the locked controller admission carries the dispatched Settings reservation")
    assert.equal(joined.state.holdBefore.reservationID, submitted.operationID)
  }
  const operationID = submitted.operationID
  const session = { id: submitted.sessionID }
  if (interruption) {
    const lookupAccounting = []
    const evidence = await interruption.recover(server, submitted, baseRevision, fixtureTicket, async candidate => {
      if (joined) lookupAccounting.push(await product.accounting())
      await stopServer()
      baseEnvironment.PORTABLE_RECEIPT = candidate
      baseEnvironment.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(baseEnvironment).sort())
      client = await startServer()
      await waitForFixtureModel(client, location)
      assert.equal((await client.session.get({ sessionID: session.id })).id, session.id)
      await client.session.prompt({ sessionID: session.id, text: "Use CodeMode to inspect the interrupted edit receipt." })
      await client.experimental.session.wait({ sessionID: session.id })
      const messages = await client.session.context({ sessionID: session.id })
      const answer = messages.findLast(message => message.type === "assistant")
      await stopServer()
      return JSON.parse(answer.content.filter(part => part.type === "text").map(part => part.text).join(""))
    })
    assert.deepEqual(await sourceManifest(), initialManifest)
    if (joined) {
      assert.equal(lookupAccounting.length, 1, "the verifier snapshotted Settings before the conflict lookup")
      const environmentReport = JSON.parse(await readFile(environmentReportPath, "utf8"))
      assert.equal(environmentReport.clean, true)
      const receipt = await lockedProductReceipt({ binaryPath, binarySHA256, submitted, joined, evidence,
        lookupBefore: lookupAccounting[0], lookupAfter: await product.accounting(), state: await product.state(),
        head: await readWorkspaceHead(api), baseRevision, journalDirectory, settingsDirectory: paths.settingsDirectory,
        manifest: initialManifest, childEnvironment: environmentReport.actualEnvKeys })
      process.stdout.write(JSON.stringify(receipt, null, 2) + "\n")
      return
    }
    process.stdout.write(JSON.stringify({ binarySHA256, sourceManifest: initialManifest, ...evidence }, null, 2) + "\n")
    return
  }
  if (nativeInterruptionMode) {
    const { runNativeInterruptionEpisode } = await import("./portable-native-interruption.mjs")
    const interruption = await runNativeInterruptionEpisode({ product, api, repositoryRoot: repo,
      readWorkspaceHead, readWorkspaceRevision, registerCleanup: task => { interruptedProcessCleanup = task } })
    const environmentReport = JSON.parse(await readFile(environmentReportPath, "utf8"))
    assert.equal(environmentReport.clean, true)
    const manifest = await sourceManifest()
    if (initialManifest) assert.deepEqual(manifest, initialManifest, "product sources changed during qualification")
    const receipt = {
      schemaVersion: 1,
      status: "passed",
      verifier: "standalone native collector interruption with unresolved QEMU ownership",
      command: `bun bench/hybrid/standalone/portable-opencode-verify.mjs ${binaryPath} ${binarySHA256} --native-interruption`,
      platform: { os: process.platform, arch: process.arch, bun: Bun.version },
      stowBinarySHA256: binarySHA256,
      isolated: { home: "temporary private HOME/XDG root", provider: "fixture-only deterministic LanguageModelV3",
        providerFetchDisabled: true, taskVMStarts: 1, machineResultPersisted: false,
        explicitFixtureCredentials: ["OPENCODE_PASSWORD", "PORTABLE_WORKSPACE_PEER", "PORTABLE_OWNER_PEER"],
        storageCredentialsPassedToProvider: false, inheritedSecretsOrTaskHandles: false },
      conversation: { sessionID: session.id, turnID: (await product.state()).turnID,
        phaseAfterInterruption: (await product.state()).phase, nativeInterruption: interruption },
      sourceManifest: manifest,
    }
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n")
  } else {
    if (nativeWriterMode) {
      let watchCompletion = true
      const unexpectedCompletion = (async () => {
        while (watchCompletion) {
          if ((await sessionLog(client, session.id)).some(event => event.type === "session.execution.succeeded")) {
            const context = await client.session.context({ sessionID: session.id })
            const calls = context.flatMap(message => message.type === "assistant" ? message.content : [])
              .filter(part => part.type === "tool" && part.name === "execute")
              .flatMap(part => part.state?.metadata?.toolCalls ?? [])
            if (calls.some(call => call.tool === "native_writer_start" && call.status === "error") ||
              !calls.some(call => call.tool === "native_writer_start")) return true
          }
          await Bun.sleep(500)
        }
        return false
      })()
      const bounded = (promise, message) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(message)), 300_000)
        Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
      })
      await Promise.race([bounded(product.proofReady, "native collector did not persist a proof before deadline"),
        unexpectedCompletion.then(done => { if (done) throw new Error("native start did not issue a collector job") })])
      const firstWait = await Promise.race([bounded(product.waitReturned, "native result route did not return its unresolved state before deadline"),
        unexpectedCompletion.then(done => { if (done) throw new Error("native session completed before the unresolved result was observed") })])
      assert.ok(["queued", "running", "unknown"].includes(firstWait.status), "lost proof acknowledgement remains unresolved")
      assert.equal(product.interrupted?.requestID, await product.nativeRequestID())
      assert.equal(product.interrupted?.state?.phase, "running")
      assert.equal(product.interrupted?.state?.budgetReservation?.dispatched, true, "unresolved native job retains the turn hold")
      const requestID = await product.nativeRequestID()
      const markerPath = join(product.collectorRoot, requestID, requestID, "machine-started.json")
      const resultPath = join(product.collectorRoot, requestID, requestID, "machine-result.json")
      const before = await Promise.all([readFile(markerPath), readFile(resultPath)])
      const marker = JSON.parse(before[0].toString("utf8"))
      const machineResult = JSON.parse(before[1].toString("utf8"))
      assert.equal(marker.requestID, requestID)
      assert.equal(machineResult.requestID, requestID)
      assert.equal(machineResult.vmStarted, true)
      assert.equal(machineResult.qemuStopped, true)
      assert.equal(machineResult.cleanupConfirmed, true)
      await product.reopenNativeCollector()
      await bounded(product.recoveredProof, "reopened collector did not submit the persisted proof")
      product.releaseWaitRoute()
      watchCompletion = false
      await unexpectedCompletion
      const sessionWait = client.experimental.session.wait({ sessionID: session.id })
      await bounded(sessionWait, "native session did not settle after collector recovery")
      const after = await Promise.all([readFile(markerPath), readFile(resultPath)])
      assert.deepEqual(after, before, "recovery reused the single immutable machine result")
      product.nativeRecovery = { requestID, launchCount: 1, recoveredAfterReopen: true,
        vmStarted: machineResult.vmStarted, qemuStopped: machineResult.qemuStopped,
        cleanupConfirmed: machineResult.cleanupConfirmed, resultStatus: machineResult.status,
        markerSHA256: createHash("sha256").update(after[0]).digest("hex"), resultSHA256: createHash("sha256").update(after[1]).digest("hex") }
    } else await client.experimental.session.wait({ sessionID: session.id })

    const firstContext = await client.session.context({ sessionID: session.id })
    const finalAssistant = [...firstContext].reverse().find(message => message.type === "assistant")
    assert.ok(finalAssistant, "assistant result was persisted")
    const finalText = finalAssistant.content.filter(part => part.type === "text").map(part => part.text).join("")
    const firstLogs = await sessionLog(client, session.id)
    assert.ok(firstLogs.some(event => event.type === "session.execution.succeeded"), "turn completion event was persisted")
    assert.ok(firstLogs.some(event => event.type === "session.tool.called"), "CodeMode tool execution was persisted")
    const codeModeParts = firstContext.flatMap(message => message.type === "assistant" ? message.content : [])
      .filter(part => part.type === "tool" && part.name === "execute")
    assert.equal(codeModeParts.length, 1, "exactly one CodeMode execution")
    const toolCalls = codeModeParts[0].state?.metadata?.toolCalls?.map(call => call.tool)
    const workspaceCalls = ["workspace_head", "workspace_read_file", "workspace_edit_files", "workspace_edit_result", "workspace_read_file"]
    if (nativeWriterMode) {
      assert.deepEqual(toolCalls.slice(0, workspaceCalls.length), workspaceCalls)
      assert.equal(toolCalls.filter(name => name === "native_writer_start").length, 1)
      assert.ok(toolCalls.filter(name => name === "native_writer_result").length >= 1)
    } else assert.deepEqual(toolCalls, workspaceCalls, "CodeMode used the expected bounded workspace tools")
    const observedCalls = product ? product.toolCalls : (await fixtureTicket(session.id, operationID)).toolCalls
    assert.equal(observedCalls?.length, workspaceCalls.length + (nativeWriterMode ? 1 : 0))
    if (nativeWriterMode) assert.equal(toolCalls.at(-1), "workspace_read_file", "native result file was read after publication")
    const editOwner = observedCalls[2]
    for (const call of observedCalls) assert.equal(call.sessionID, session.id)
    let finalPayload
    try { finalPayload = JSON.parse(finalText) }
    catch { throw new Error(`standalone final response was not JSON: ${finalText}`) }
    assert.equal(finalPayload.base, baseRevision)
    assert.equal(finalPayload.receipt?.status, "committed")
    assert.equal(finalPayload.receipt?.parentRevision, baseRevision)
    assert.equal(finalPayload.receipt?.revisionID, finalPayload.revisionID)
    if (nativeWriterMode) {
      assert.equal(finalPayload.native?.status, "published")
      assert.equal(finalPayload.resultFile?.path, "native-result.txt")
    }

    const editedHead = await readWorkspaceHead(api)
    assert.notEqual(editedHead.revisionID, baseRevision)
    const baseRead = await readWorkspaceFile(api, baseRevision, "README.md")
    const editedRead = await readWorkspaceFile(api, editedHead.revisionID, "README.md")
    assert.equal(new TextDecoder().decode(baseRead.data), "standalone seeded base\n")
    assert.equal(new TextDecoder().decode(editedRead.data), "standalone seeded base\nedited by standalone OpenCode\n")
    assert.ok(finalText.includes(finalPayload.revisionID))
    assert.ok(finalText.includes("edited by standalone OpenCode"))
    if (nativeWriterMode) {
      assert.equal(finalPayload.native.inputRevision, finalPayload.revisionID)
      assert.equal(finalPayload.native.publishedRevision, editedHead.revisionID)
      const nativeRead = await readWorkspaceFile(api, editedHead.revisionID, "native-result.txt")
      assert.equal(new TextDecoder().decode(nativeRead.data), "native collector proof\n")
    }
    const recoverCheck = mode === "--product" ? await (await import("./selected-check.mjs")).selectedCheck({
      api, base: { ...nativeBase, workspaceID: scope.workspaceID }, baseRevision, selected: finalPayload.revisionID,
      directory: join(temporaryRoot, "selected-check"), imageID: process.argv[5],
    }) : undefined
    const completedMessageID = finalAssistant.id
    await stopServer()
    const firstReceiptCheck = await assertCommittedEdit({ operationID, sessionID: session.id, expectedRevision: baseRevision,
      candidateRevision: finalPayload.revisionID, owner: editOwner })

    client = await startServer()
    const recoveredSession = await client.session.get({ sessionID: session.id })
    assert.equal(recoveredSession.id, session.id)
    await waitForFixtureModel(client, location)
    const recoveredContext = await client.session.context({ sessionID: session.id })
    const persistedAssistant = recoveredContext.find(message => message.id === completedMessageID)
    assert.ok(persistedAssistant, "completed assistant message survived server restart")
    const restartLogs = await sessionLog(client, session.id)
    assert.ok(restartLogs.some(event => event.type === "session.execution.succeeded"), "completion event survived server restart")
    const restartedHead = await readWorkspaceHead(api)
    assert.equal(restartedHead.revisionID, editedHead.revisionID)
    const restartedBase = await readWorkspaceFile(api, baseRevision, "README.md")
    const restartedEdit = await readWorkspaceFile(api, restartedHead.revisionID, "README.md")
    assert.equal(new TextDecoder().decode(restartedBase.data), "standalone seeded base\n")
    assert.equal(new TextDecoder().decode(restartedEdit.data), "standalone seeded base\nedited by standalone OpenCode\n")
    const admissionReplay = await product?.reopenAndReplay()
    const settlement = await product?.settle(async state => {
      assert.equal(state.budgetReservation.reservationID, operationID)
      assert.equal(state.sessionID, session.id)
      const head = await readWorkspaceHead(api)
      assert.equal(head.revisionID, editedHead.revisionID)
      const verified = await assertCommittedEdit({ operationID, sessionID: session.id, expectedRevision: baseRevision,
        candidateRevision: finalPayload.revisionID, owner: editOwner })
      return verified.status === "committed" && verified.handleMatches === true
    })
    await stopServer()
    const restartedReceiptCheck = await assertCommittedEdit({ operationID, sessionID: session.id, expectedRevision: baseRevision,
      candidateRevision: finalPayload.revisionID, owner: editOwner })
    assert.deepEqual(restartedReceiptCheck, firstReceiptCheck)

    const environmentReport = JSON.parse(await readFile(environmentReportPath, "utf8"))
    assert.equal(environmentReport.clean, true)
    assert.ok(environmentReport.actualEnvKeys.every(key => Object.hasOwn(baseEnvironment, key)), "server did not inherit undeclared environment keys")
    assert.ok(!environmentReport.actualEnvKeys.some(key => /^(?:CF_|CLOUDFLARE_|WRANGLER_|AWS_|GITHUB_|SLACK_|TASK_VM|DURABLE_OBJECT)/i.test(key)),
      "server had no Cloudflare, machine or external credential environment keys")

    const manifest = await sourceManifest()
    if (initialManifest) assert.deepEqual(manifest, initialManifest, "product sources changed during qualification")
    const receipt = {
      schemaVersion: 1,
      status: "passed",
        command: `bun bench/hybrid/standalone/portable-opencode-verify.mjs ${binaryPath} ${binarySHA256}${nativeWriterMode ? " --native-writer" : productMode ? " --product" : ""}`,
      platform: { os: process.platform, arch: process.arch, bun: Bun.version },
      packages: {
        server: JSON.parse(await readFile(join(repo, "runtime/opencode/node_modules/@opencode/server/package.json"), "utf8")).version,
        client: JSON.parse(await readFile(join(repo, "runtime/opencode/node_modules/@opencode/client/package.json"), "utf8")).version,
        plugin: JSON.parse(await readFile(join(repo, "runtime/opencode/node_modules/@opencode/plugin/package.json"), "utf8")).version,
        stow: "0.4.4",
      },
      stowBinarySHA256: binarySHA256,
      isolated: {
        home: "temporary private HOME/XDG root",
        provider: "fixture-only deterministic LanguageModelV3",
        providerFetchDisabled: true,
        childEnvironment: environmentReport.actualEnvKeys,
        explicitFixtureCredentials: ["OPENCODE_PASSWORD", "PORTABLE_WORKSPACE_PEER", ...(productMode ? ["PORTABLE_OWNER_PEER"] : [])],
        storageCredentialsPassedToProvider: false,
        inheritedSecretsOrTaskHandles: false,
        taskVMStarts: nativeWriterMode ? (product.nativeRecovery?.vmStarted ? 1 : 0) : 0,
        admissionOwner: productMode ? "standalone product message pipeline and durable SQLite reservation" : "local one-turn JSON ticket file written by verifier; not production Conversation admission",
        receiptLedger: "scripts/standalone-workspace-ledger.ts SQLite store",
        editReceiptAndHandleRecoveredAfterBothServerStops: true,
      },
      conversation: {
        sessionID: session.id,
        completedAssistantMessageID: completedMessageID,
        completionEventPersisted: true,
        completionMessageSurvivedRestart: true,
        codeModeCalls: toolCalls,
        ...(productMode ? { admissionReplay, settlement } : {}),
        ...(nativeWriterMode ? { nativeCollectorRecovery: product.nativeRecovery } : {}),
      },
      workspace: {
        baseRevision: baseRevision,
        editedRevision: editedHead.revisionID,
        revisionAfterRestart: restartedHead.revisionID,
        baseReadAfterRestartSHA256: createHash("sha256").update(baseRead.data).digest("hex"),
        editedReadAfterRestartSHA256: createHash("sha256").update(restartedEdit.data).digest("hex"),
        editReceipt: restartedReceiptCheck,
        selectedCheck: await recoverCheck?.(),
      },
      sourceManifest: manifest,
    }
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n")
  }
}

async function submitFixture(client, beforePrompt) {
  const session = await client.session.create({
    location: { directory: workspaceRoot }, title: "Portable bounded CodeMode workspace fixture",
    model: { providerID: "portable-opencode-fixture", id: "bounded-workspace" },
  })
  const operationID = `portable-operation-${session.id}`
  await privateWrite(admissionPath, JSON.stringify({ owner: "local-fixture-only", sessionID: session.id, operationID }))
  await beforePrompt?.({ sessionID: session.id, operationID })
  await client.session.prompt({ sessionID: session.id,
    text: "Use CodeMode to read README.md at the current revision, append the verification line, then read it back." })
  return { sessionID: session.id, operationID }
}

async function fixtureTicket(sessionID, operationID) {
  const ticket = JSON.parse(await readFile(admissionPath, "utf8"))
  assert.equal(ticket.sessionID, sessionID)
  assert.equal(ticket.operationID, operationID)
  return ticket
}

async function prepareDirectories() {
  for (const path of [home, join(home, "data"), join(home, "config"), join(home, "cache"), join(home, "state"),
    join(temporaryRoot, "tmp"), stowRoot, workspaceRoot, providerState, ledgerStateDirectory]) {
    await mkdir(path, { recursive: true, mode: 0o700 })
    await chmod(path, 0o700)
  }
}

async function assertCommittedEdit({ operationID, sessionID, expectedRevision, candidateRevision, owner }) {
  const store = await openStandaloneWorkspaceLedger(ledgerStateDirectory)
  try {
    const material = JSON.stringify([operationID, sessionID, owner.messageID, owner.callID])
    const intentKey = `workspace-tool:v1:${createHash("sha256").update(material).digest("hex")}`
    const handleKey = `workspace-edit-handle:v1:${JSON.stringify([operationID, sessionID, candidateRevision])}`
    const persisted = await store.ledger.transaction(async transaction => ({
      handle: await transaction.get(handleKey),
      intent: await transaction.get(intentKey),
    }))
    assert.equal(persisted.handle, intentKey, "candidate handle points to the owning edit intent")
    assert.ok(persisted.intent && typeof persisted.intent === "object", "committed edit intent survived restart")
    assert.equal(persisted.intent.schemaVersion, 1)
    assert.equal(persisted.intent.operationID, operationID)
    assert.equal(persisted.intent.sessionID, sessionID)
    assert.equal(persisted.intent.messageID, owner.messageID)
    assert.equal(persisted.intent.callID, owner.callID)
    assert.equal(persisted.intent.candidateID, candidateRevision)
    assert.equal(persisted.intent.expectedRevision, expectedRevision)
    assert.match(persisted.intent.inputDigest, /^[a-f0-9]{64}$/)
    assert.deepEqual(persisted.intent.result, { status: "committed", revisionID: candidateRevision, parentRevision: expectedRevision })
    return { operationID, sessionID, messageID: owner.messageID, callID: owner.callID, candidateRevision,
      expectedRevision, status: persisted.intent.result.status, handleMatches: persisted.handle === intentKey }
  } finally {
    await store.close()
  }
}

async function privateWrite(path, contents) {
  await writeFile(path, contents + "\n", { flag: "w", mode: 0o600 })
  await chmod(path, 0o600)
}

async function allocatePort() {
  return await new Promise((resolvePort, reject) => {
    const listener = createServer()
    listener.once("error", reject)
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address()
      if (!address || typeof address === "string") return reject(new Error("Could not allocate loopback port"))
      listener.close(error => error ? reject(error) : resolvePort(address.port))
    })
  })
}

function childEnvironment() {
  return { ...baseEnvironment }
}

async function startServer() {
  const env = childEnvironment()
  server = Bun.spawn([process.execPath, join(repo, "runtime/opencode/server.ts")], {
    cwd: join(repo, "runtime/opencode"), env, stdout: "pipe", stderr: "pipe",
  })
  const readLogs = async stream => {
    const reader = stream.getReader()
    let total = 0
    const decoder = new TextDecoder()
    for (;;) {
      const part = await reader.read()
      if (part.done) return
      total += part.value.byteLength
      assert.ok(total <= 64 * 1024, "OpenCode startup log exceeded its limit")
      decoder.decode(part.value, { stream: true })
    }
  }
  const stdoutTask = readLogs(server.stdout)
  const stderrTask = readLogs(server.stderr)
  const deadline = Date.now() + 60_000
  const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } })
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      await Promise.allSettled([stdoutTask, stderrTask])
      throw new Error(`OpenCode exited with status ${server.exitCode}`)
    }
    if (await client.session.list({ location: { directory: workspaceRoot } }).then(() => true, () => false)) return client
    await Bun.sleep(100)
  }
  throw new Error("OpenCode startup timed out")
}

async function waitForFixtureModel(client, location) {
  const deadline = Date.now() + 15_000
  let modelList
  while (Date.now() < deadline) {
    modelList = await client.model.list({ location })
    if (modelList.data?.some(model => model.providerID === "portable-opencode-fixture" && model.id === "bounded-workspace")) return modelList
    await Bun.sleep(100)
  }
  throw new Error("fixture model was not registered before the startup deadline")
}

async function stopServer() {
  if (!server) return
  const child = server
  server = undefined
  if (child.exitCode === null) child.kill("SIGTERM")
  const result = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "timeout")])
  if (result === "timeout") { child.kill("SIGKILL"); await child.exited }
}

async function sessionLog(client, sessionID) {
  const log = []
  for await (const event of client.experimental.session.log({ sessionID, after: 0, follow: false })) {
    if (event.type === "log.synced") break
    log.push(event)
    assert.ok(log.length <= 256, "event log exceeded its bound")
  }
  return log
}

async function sourceManifest() {
  const launch = [
    "bench/hybrid/standalone/portable-opencode-plugin.ts",
    "bench/hybrid/standalone/portable-opencode-verify.mjs",
    "bench/hybrid/standalone/portable-joined-accounting.ts",
    "bench/hybrid/standalone/portable-joined-hooks.mjs",
    "runtime/opencode/server.ts",
    "runtime/opencode/options.ts",
    "runtime/opencode/package.json",
    "runtime/opencode/bun.lock",
    "scripts/portability/packages.ts",
    "scripts/portability/matrix.json",
    "scripts/portability/runtime-guard.ts",
  ]
  const base = [
    ...launch,
    ...(nativeWriterMode || mode === "--product" ? ["bench/hybrid/standalone/selected-check.mjs", "scripts/workspace-check-docker.ts", "src/stow-workspace-check-source.ts"] : []),
    ...(nativeWriterMode || mode === "--product" ? ["backup.mjs", "native-service.mjs", "workspace-api.mjs",
      "workspace-check.mjs", "workspace.mjs", "package.json", "bun.lock"].map(name => "bench/hybrid/storage/" + name) : []),
    ...(ownerMode ? ["bench/hybrid/standalone/portable-owner-interruption.mjs", "bench/hybrid/storage/workspace-lifetime.ts"] : []),
    ...(lockedSource ? ["bench/hybrid/standalone/portable-locked-turn.mjs", "bench/hybrid/standalone/portable-turn-controller.mjs",
      "bench/hybrid/storage/locked-owner.mjs", "bench/hybrid/standalone/pglite/owner.ts", "bench/hybrid/standalone/pglite/postgres-kv.ts",
      "bench/hybrid/standalone/pglite/bun.lock", "bench/hybrid/standalone/pglite/journal/controller.ts",
      "bench/hybrid/standalone/pglite/pair-store.ts", "bench/hybrid/harness/scoped-tool-fixture.ts", "src/control-auth.ts"] : []),
    "src/conversation/workspace-file-tools.ts",
    "src/conversation/native-check-tools.ts",
    "src/workspace-file-limits.ts",
    "src/workspace-revision-snapshot.ts",
    "src/native-writer-edits.ts",
    "src/http-json.ts",
    "src/workspace-peer.ts",
    "scripts/managed-workspace-routes.ts",
    "scripts/managed-stow.ts",
    "scripts/standalone-ledger-migration.ts",
    "scripts/standalone-ledger-owner.ts",
    "scripts/standalone-ledger-schema.ts",
    "scripts/standalone-state-lock.ts",
    "scripts/standalone-workspace-ledger.ts",
    "scripts/standalone-workspace-lifecycle.ts",
    "scripts/standalone-workspace-ownership.ts",
    "scripts/importer-scope.ts",
    "stow-workspace.ts",
    "workspace-repository-import-stow.ts",
    "runtime/stow/s3-signing.ts",
    "runtime/stow/workspace.mjs",
    "runtime/stow/workspace-core.mjs",
    "runtime/stow/workspace-format.mjs",
    "runtime/stow/workspace-writers.mjs",
  ]
  const paths = eventMode ? [
    ...launch, "src/conversation/control-plane.ts", "src/conversation/delivery-controls.ts", "src/conversation/permission-dispatch.ts",
    "bench/hybrid/standalone/event-contract.mjs", "bench/hybrid/standalone/event-transcript.ts", "scripts/portability/packages.ts",
    "scripts/portability/matrix.json", "scripts/portability/runtime-guard.ts",
    "src/durable-event-contract.ts", "src/usage.ts", "bun.lock", "bench/hybrid/harness/bun.lock",
  ] : productMode ? await (await import("./product-source.mjs")).productManifestPaths(repo, base) : base
  return Object.fromEntries(await Promise.all(paths.map(async path => [
    path, createHash("sha256").update(await readFile(join(repo, path))).digest("hex"),
  ])))
}
