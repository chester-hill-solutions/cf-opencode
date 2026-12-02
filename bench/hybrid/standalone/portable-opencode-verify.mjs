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
import { createWorkspace, readWorkspaceFile, readWorkspaceHead } from "../../../runtime/stow/workspace.mjs"
import { managedWorkspaceRoute } from "../../../scripts/managed-workspace-routes.ts"

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const [binaryPath, expectedBinarySHA256, mode] = process.argv.slice(2)
if (mode !== undefined && mode !== "--product") throw new Error("unknown standalone verifier mode")
const productMode = mode === "--product"
if (productMode) console.log = (...args) => console.error(...args)
if (!binaryPath || !isAbsolute(binaryPath) || !expectedBinarySHA256 || !/^[a-f0-9]{64}$/.test(expectedBinarySHA256)) {
  throw new Error("Usage: bun portable-opencode-verify.mjs STOW_BINARY ABSOLUTE_BINARY_SHA256")
}
const binarySHA256 = createHash("sha256").update(await readFile(binaryPath)).digest("hex")
assert.equal(binarySHA256, expectedBinarySHA256, "supplied Stow digest does not match the binary")
verifyManagedStowBinary({ binaryPath, binarySHA256 })

const temporaryRoot = await mkdtemp(join(tmpdir(), "portable-opencode-"))
await chmod(temporaryRoot, 0o700)
const home = join(temporaryRoot, "home")
const stowRoot = join(temporaryRoot, "stow")
const workspaceRoot = join(temporaryRoot, "checkout")
const providerState = join(temporaryRoot, "provider-state")
const ledgerStateDirectory = join(providerState, "workspace-ledger")
const admissionPath = join(providerState, "admission.json")
const environmentReportPath = join(providerState, "environment.json")
const pluginSourcePath = fileURLToPath(new URL("./portable-opencode-plugin.ts", import.meta.url))
const pluginDirectory = join(temporaryRoot, "portable-opencode-plugin")
const port = await allocatePort()
const password = "portable-opencode-local-fixture-password"
const peerToken = randomBytes(32).toString("base64url")
const config = JSON.stringify({ model: "portable-opencode-fixture/bounded-workspace", plugins: [pluginDirectory],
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
  PORTABLE_ENV_REPORT: environmentReportPath,
  PORTABLE_ALLOWED_ENV_KEYS: "[]",
}
baseEnvironment.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(baseEnvironment).sort())
const startedServices = []
let server
let workspaceRoute
let product
let client
const initialManifest = productMode ? await sourceManifest() : undefined

try {
  await prepareDirectories()
  await provisionStandaloneWorkspaceLedger(ledgerStateDirectory)
  await mkdir(pluginDirectory, { recursive: true, mode: 0o700 })
  await writeFile(join(pluginDirectory, "server.ts"), `export { default } from ${JSON.stringify(pathToFileURL(pluginSourcePath).href)}\n`, { mode: 0o600 })
  const pluginEntrypoints = resolvePluginHost({ directory: pluginDirectory })
  assert.ok(pluginEntrypoints.server, "pinned OpenCode plugin host resolved the fixture entrypoint")
  const scope = parseImportScope({
    schemaVersion: 1,
    tenantID: "portable-opencode-tenant",
    conversationID: "portable-opencode-conversation",
    workspaceID: "portable-opencode",
    bucket: "portable-opencode",
    binding: {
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
  const base = await createWorkspace(api, [{ path: "README.md", data: "standalone seeded base\n" }], randomUUID())
  assert.equal(base.status, "committed")
  const baseRevision = base.revisionID
  workspaceRoute = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    return managedWorkspaceRoute(request, new URL(request.url).pathname, peerToken, () => api)
  } })
  baseEnvironment.PORTABLE_WORKSPACE_ORIGIN = workspaceRoute.url.origin
  if (productMode) {
    const { productSessionEpisode } = await import("./product-session-episode.mjs")
    product = await productSessionEpisode(providerState, workspaceRoot, () => client)
    delete baseEnvironment.PORTABLE_ADMISSION
    baseEnvironment.PORTABLE_OWNER_ORIGIN = product.ownerOrigin
    baseEnvironment.PORTABLE_OWNER_PEER = product.toolPeer
  }
  baseEnvironment.PORTABLE_ALLOWED_ENV_KEYS = JSON.stringify(Object.keys(baseEnvironment).sort())

  client = await startServer()
  const location = { directory: workspaceRoot }
  await waitForFixtureModel(client, location)
  const submitted = product ? await product.submit() : await submitFixture(client)
  const operationID = submitted.operationID
  const session = { id: submitted.sessionID }
  await client.experimental.session.wait({ sessionID: session.id })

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
  assert.deepEqual(toolCalls, ["workspace_head", "workspace_read_file", "workspace_edit_files", "workspace_edit_result", "workspace_read_file"],
    "CodeMode used the expected bounded workspace tools")
  const observedCalls = product ? product.toolCalls : (await fixtureTicket(session.id, operationID)).toolCalls
  assert.equal(observedCalls?.length, toolCalls.length)
  const editOwner = observedCalls[2]
  for (const call of observedCalls) assert.equal(call.sessionID, session.id)
  const finalPayload = JSON.parse(finalText)
  assert.equal(finalPayload.base, baseRevision)
  assert.equal(finalPayload.receipt?.status, "committed")
  assert.equal(finalPayload.receipt?.parentRevision, baseRevision)
  assert.equal(finalPayload.receipt?.revisionID, finalPayload.revisionID)

  const editedHead = await readWorkspaceHead(api)
  assert.notEqual(editedHead.revisionID, baseRevision)
  const baseRead = await readWorkspaceFile(api, baseRevision, "README.md")
  const editedRead = await readWorkspaceFile(api, editedHead.revisionID, "README.md")
  assert.equal(new TextDecoder().decode(baseRead.data), "standalone seeded base\n")
  assert.equal(new TextDecoder().decode(editedRead.data), "standalone seeded base\nedited by standalone OpenCode\n")
  assert.ok(finalText.includes(editedHead.revisionID))
  assert.ok(finalText.includes("edited by standalone OpenCode"))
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
      candidateRevision: head.revisionID, owner: editOwner })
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
    command: `bun bench/hybrid/standalone/portable-opencode-verify.mjs ${binaryPath} ${binarySHA256}${productMode ? " --product" : ""}`,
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
      taskVMStarts: 0,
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
    },
    workspace: {
      baseRevision: baseRevision,
      editedRevision: editedHead.revisionID,
      revisionAfterRestart: restartedHead.revisionID,
      baseReadAfterRestartSHA256: createHash("sha256").update(baseRead.data).digest("hex"),
      editedReadAfterRestartSHA256: createHash("sha256").update(restartedEdit.data).digest("hex"),
      editReceipt: restartedReceiptCheck,
    },
    sourceManifest: manifest,
  }
  process.stdout.write(JSON.stringify(receipt, null, 2) + "\n")
} finally {
  await stopServer()
  await product?.close()
  await workspaceRoute?.stop(true)
  await Promise.all(startedServices.reverse().map(service => service.stop().catch(() => {})))
  await rm(temporaryRoot, { recursive: true, force: true })
}

async function submitFixture(client) {
  const session = await client.session.create({
    location: { directory: workspaceRoot }, title: "Portable bounded CodeMode workspace fixture",
    model: { providerID: "portable-opencode-fixture", id: "bounded-workspace" },
  })
  const operationID = `portable-operation-${session.id}`
  await privateWrite(admissionPath, JSON.stringify({ owner: "local-fixture-only", sessionID: session.id, operationID }))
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
    if (await client.session.list().then(() => true, () => false)) return client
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
  const base = [
    "bench/hybrid/standalone/portable-opencode-plugin.ts",
    "bench/hybrid/standalone/portable-opencode-verify.mjs",
    "runtime/opencode/server.ts",
    "runtime/opencode/options.ts",
    "runtime/opencode/package.json",
    "runtime/opencode/bun.lock",
    "src/conversation/workspace-file-tools.ts",
    "src/conversation/native-check-tools.ts",
    "src/workspace-file-limits.ts",
    "src/workspace-revision-snapshot.ts",
    "src/http-json.ts",
    "src/workspace-peer.ts",
    "scripts/managed-workspace-routes.ts",
    "scripts/managed-stow.ts",
    "scripts/standalone-workspace-ledger.ts",
    "scripts/importer-scope.ts",
    "stow-workspace.ts",
    "workspace-repository-import-stow.ts",
    "runtime/stow/s3-signing.ts",
    "runtime/stow/workspace.mjs",
    "runtime/stow/workspace-core.mjs",
    "runtime/stow/workspace-format.mjs",
    "runtime/stow/workspace-writers.mjs",
  ]
  const paths = productMode ? await (await import("./product-source.mjs")).productManifestPaths(repo, base) : base
  return Object.fromEntries(await Promise.all(paths.map(async path => [
    path, createHash("sha256").update(await readFile(join(repo, path))).digest("hex"),
  ])))
}
