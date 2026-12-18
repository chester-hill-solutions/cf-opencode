import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../src/conversation/workspace-file-tools"
import { openStandaloneWorkspaceLedger, provisionStandaloneWorkspaceLedger } from "../scripts/standalone-workspace-ledger"

const base = "11111111-1111-4111-8111-111111111111"
type DirtyWriterProcess = Bun.Subprocess<"ignore", "ignore", "pipe">

async function privateDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "standalone-workspace-ledger-"))
}

async function provisionAndOpen(directory: string) {
  await provisionStandaloneWorkspaceLedger(directory)
  return openStandaloneWorkspaceLedger(directory)
}

function makePlugin(ledger: Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>>, workspace: { fetch(request: Request): Promise<Response> }) {
  const tools = new Map<string, { execute(input: unknown, context: unknown): Promise<{ content: string }> }>()
  const plugin = createWorkspaceToolsPlugin({
    workspace,
    ledger: ledger.ledger,
    readPaths: ["README.md"],
    writePaths: ["README.md"],
    operationID: async call => call.sessionID === "session-a" ? "operation-a" : "operation-b",
  })
  return plugin.setup({ tool: { transform: async register => register({ add: tool => { tools.set(tool.name, tool) } }) } })
    .then(() => tools)
}

function crashReceiptWorkspace(onEdit: () => void) {
  return {
    async fetch(request: Request) {
      const path = new URL(request.url).pathname.slice(1)
      const input = await request.json() as Record<string, unknown>
      if (path === "workspace-edit") {
        onEdit()
        return Response.json({ observed: { status: "committed", revisionID: input.candidate, parentRevision: input.expected } })
      }
      if (path === "workspace-inspect") {
        return Response.json({ observed: { status: "committed", revisionID: input.revisionID, parentRevision: base, writes: 0 } })
      }
      throw new Error(`unexpected workspace route: ${path}`)
    },
  }
}

function dirtyWriterSource(): string {
  return `
    import { Database } from "bun:sqlite";
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    const directory = process.argv[1];
    const db = new Database(join(directory, "workspace-tools.sqlite"), { create: false, readwrite: true });
    db.exec("PRAGMA cache_size = 16; PRAGMA cache_spill = 1; BEGIN IMMEDIATE;");
    const put = db.query("INSERT INTO kv(key,value) VALUES(?,?)");
    const value = JSON.stringify("x".repeat(8192));
    for (let index = 0; index < 64; index++) put.run("uncommitted:" + index, value);
    await writeFile(join(directory, "dirty-transaction-ready"), "ready", { mode: 0o600 });
    await new Promise(() => { setInterval(() => {}, 60000); });
  `
}

async function waitForDirtyWriter(child: DirtyWriterProcess, readyPath: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (await Bun.file(readyPath).exists()) return
    if (child.exitCode !== null) {
      const stderr = await new Response(child.stderr).text()
      throw new Error(`transaction child exited before dirty-write barrier: ${stderr.slice(0, 1000)}`)
    }
    await Bun.sleep(20)
  }
  throw new Error("transaction child did not reach the dirty-write barrier")
}

function editExecutor(tools: Awaited<ReturnType<typeof makePlugin>>) {
  const execute = tools.get(workspaceToolNames.edit)?.execute
  if (!execute) throw new Error("workspace edit tool was not registered")
  return execute
}

test("ledger commits atomically, rolls back, and survives close/reopen", async () => {
  const directory = await privateDirectory()
  try {
    const first = await provisionAndOpen(directory)
    await first.ledger.transaction(async transaction => {
      await transaction.put("receipt", { status: "pending", attempt: 1 })
    })
    await expect(first.ledger.transaction(async transaction => {
      await transaction.put("rolled-back", { status: "partial" })
      throw new Error("injected transaction failure")
    })).rejects.toThrow("injected transaction failure")
    await first.close()

    const reopened = await openStandaloneWorkspaceLedger(directory)
    const state = await reopened.ledger.transaction(async transaction => ({
      receipt: await transaction.get("receipt"),
      rolledBack: await transaction.get("rolled-back"),
    }))
    expect(state).toEqual({ receipt: { status: "pending", attempt: 1 }, rolledBack: undefined })
    const database = await lstat(join(directory, "workspace-tools.sqlite"))
    expect(database.mode & 0o777).toBe(0o600)
    await reopened.close()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("a SQLite automatic rollback preserves the original error and permits a fresh transaction", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    try {
      // Install the fault only after normal schema validation on the ledger connection.
      const fault = new Database(join(directory, "workspace-tools.sqlite"), { create: false, readwrite: true })
      try {
        fault.exec(`CREATE TRIGGER abort_wake BEFORE INSERT ON kv WHEN NEW.key = 'wake'
          BEGIN SELECT RAISE(ROLLBACK, 'injected wake failure'); END`)
      } finally {
        fault.close()
      }
      await expect(opened.transaction(async tx => {
        await tx.put("receipt", "held")
        await tx.put("wake", "pending")
      })).rejects.toThrow("injected wake failure")
      expect(await opened.transaction(tx => tx.list())).toEqual(new Map())
      await opened.transaction(tx => tx.put("next", "committed"))
      expect(await opened.transaction(tx => tx.get("next"))).toBe("committed")
    } finally {
      await opened.close()
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("concurrent identical plugin calls claim one durable edit and preserve its terminal receipt", async () => {
  const directory = await privateDirectory()
  let releaseEdit: (() => void) | undefined
  let editStarted: (() => void) | undefined
  let inspectStarted: (() => void) | undefined
  const editGate = new Promise<void>(resolve => { releaseEdit = resolve })
  const started = new Promise<void>(resolve => { editStarted = resolve })
  const inspecting = new Promise<void>(resolve => { inspectStarted = resolve })
  let head = base
  let committedID = ""
  let editCalls = 0
  let inspectCalls = 0
  const workspace = {
    async fetch(request: Request) {
      const path = new URL(request.url).pathname.slice(1)
      const input = await request.json() as Record<string, unknown>
      if (path === "workspace-edit") {
        editCalls++
        editStarted?.()
        await editGate
        committedID = String(input.candidate)
        head = committedID
        return Response.json({ observed: { status: "committed", revisionID: head, parentRevision: input.expected } })
      }
      if (path === "workspace-inspect") {
        inspectCalls++
        inspectStarted?.()
        return Response.json({ observed: head === input.revisionID
          ? { status: "committed", revisionID: head, parentRevision: input.parentRevision, writes: 0 }
          : { status: "unknown", headRevision: head, writes: 0 } })
      }
      throw new Error(`unexpected workspace route: ${path}`)
    },
  }
  try {
    const opened = await provisionAndOpen(directory)
    let tools = await makePlugin(opened, workspace)
    const execute = tools.get(workspaceToolNames.edit)?.execute
    if (!execute) throw new Error("workspace edit tool was not registered")
    const context = { sessionID: "session-a", messageID: "message-a", id: "call-a" }
    const input = { expectedRevision: base, edits: [{ path: "README.md", text: "committed\n" }] }
    const first = execute(input, context)
    await started
    const concurrent = execute(input, context)
    await Promise.race([inspecting, new Promise((_, reject) => setTimeout(() => reject(new Error("concurrent replay did not inspect the pending candidate")), 1000))])
    releaseEdit?.()
    const values = await Promise.all([first, concurrent])
    expect(editCalls).toBe(1)
    const settled = await execute(input, context)
    expect(JSON.parse(settled.content)).toEqual({ status: "committed", revisionID: committedID, parentRevision: base })
    const firstValue = values.at(0)
    if (!firstValue) throw new Error("first edit result is missing")
    expect(JSON.parse(firstValue.content).status).toBe("committed")
    expect(inspectCalls).toBeGreaterThanOrEqual(1)
    await opened.close()

    const reopened = await openStandaloneWorkspaceLedger(directory)
    tools = await makePlugin(reopened, workspace)
    const replay = await tools.get(workspaceToolNames.edit)?.execute(input, context)
    expect(replay && JSON.parse(replay.content)).toEqual({ status: "committed", revisionID: committedID, parentRevision: base })
    expect(editCalls).toBe(1)
    const changedInput = { expectedRevision: base, edits: [{ path: "README.md", text: "different\n" }] }
    const beforeConflict = await reopened.transaction(transaction => transaction.list())
    await expect(tools.get(workspaceToolNames.edit)?.execute(changedInput, context)).rejects.toThrow("identity was reused with different input")
    expect(await reopened.transaction(transaction => transaction.list())).toEqual(beforeConflict)
    await reopened.close()
  } finally { releaseEdit?.(); await rm(directory, { recursive: true, force: true }) }
})

test("transaction handles expire after callbacks and close drains queued work", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    let leaked: { get<T = unknown>(key: string): Promise<T | undefined> } | undefined
    await opened.ledger.transaction(async transaction => { leaked = transaction })
    await expect(leaked?.get("late")).rejects.toThrow("transaction has ended")

    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const pending = opened.ledger.transaction(async transaction => {
      await gate
      await transaction.put("before-close", true)
    })
    const closing = opened.close()
    await expect(opened.ledger.transaction(async () => undefined)).rejects.toThrow("closing or closed")
    release?.()
    await pending
    await closing
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("rejects exposed directories, symlink databases, and malformed persisted values", async () => {
  const parent = await privateDirectory()
  const insecure = join(parent, "insecure")
  const linked = join(parent, "linked")
  const symlinkedDirectory = join(parent, "dir-link")
  try {
    await mkdir(insecure, { mode: 0o700 })
    await chmod(insecure, 0o755)
    await expect(openStandaloneWorkspaceLedger(insecure)).rejects.toThrow("owned, private")

    await mkdir(linked, { mode: 0o700 })
    const target = join(parent, "outside.sqlite")
    await writeFile(target, "not a database", { mode: 0o600 })
    await symlink(target, join(linked, "workspace-tools.sqlite"))
    await expect(openStandaloneWorkspaceLedger(linked)).rejects.toThrow("private, owned, regular file")

    await symlink(linked, symlinkedDirectory)
    await expect(openStandaloneWorkspaceLedger(symlinkedDirectory)).rejects.toThrow("owned, private, real directory")

    const corrupt = join(parent, "corrupt")
    await mkdir(corrupt, { mode: 0o700 })
    const opened = await provisionAndOpen(corrupt)
    await opened.close()
    const db = new Database(join(corrupt, "workspace-tools.sqlite"))
    db.query("INSERT INTO kv(key,value) VALUES(?,?)").run("bad", "not-json")
    db.close()
    await expect(openStandaloneWorkspaceLedger(corrupt)).rejects.toThrow("malformed JSON")
  } finally { await rm(parent, { recursive: true, force: true }) }
})

test("refuses existing empty and foreign databases without changing their bytes", async () => {
  const parent = await privateDirectory()
  try {
    for (const name of ["empty", "foreign", "foreign-with-ledger"]) {
      const directory = join(parent, name)
      await mkdir(directory, { mode: 0o700 })
      const path = join(directory, "workspace-tools.sqlite")
      const db = new Database(path)
      if (name === "foreign") db.exec("CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES('keep-me')")
      if (name === "foreign-with-ledger") {
        db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL); CREATE TABLE sqlitex(value TEXT)")
      }
      db.close()
      await chmod(path, 0o600)
      const before = Buffer.from(await Bun.file(path).arrayBuffer())
      const beforeMode = (await lstat(path)).mode
      await expect(openStandaloneWorkspaceLedger(directory)).rejects.toThrow()
      expect(Buffer.from(await Bun.file(path).arrayBuffer())).toEqual(before)
      expect((await lstat(path)).mode).toBe(beforeMode)
    }
  } finally { await rm(parent, { recursive: true, force: true }) }
})

test("missing ledger refuses replacement and preserves orphaned SQLite sidecars", async () => {
  const directory = await privateDirectory()
  try {
    const opened = await provisionAndOpen(directory)
    await opened.ledger.transaction(transaction => transaction.put("receipt", { status: "committed" }))
    await opened.close()
    const databasePath = join(directory, "workspace-tools.sqlite")
    await rm(databasePath)

    const sidecars = new Map<string, Buffer>()
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const path = databasePath + suffix
      const contents = Buffer.from(`orphaned ${suffix}`)
      await writeFile(path, contents, { mode: 0o600 })
      sidecars.set(path, contents)
    }

    await expect(openStandaloneWorkspaceLedger(directory)).rejects.toThrow()
    await expect(provisionStandaloneWorkspaceLedger(directory)).rejects.toThrow("orphaned SQLite sidecars")
    expect(await Bun.file(databasePath).exists()).toBe(false)
    for (const [path, contents] of sidecars) {
      expect((await readFile(path)).equals(contents)).toBe(true)
      expect((await lstat(path)).mode & 0o777).toBe(0o600)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("reopens the prior portable schema and validates SQLite sidecars before opening", async () => {
  const parent = await privateDirectory()
  try {
    const directory = join(parent, "compatible")
    await mkdir(directory, { mode: 0o700 })
    const path = join(directory, "workspace-tools.sqlite")
    const db = new Database(path)
    db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    db.query("INSERT INTO kv(key,value) VALUES(?,?)").run("receipt", JSON.stringify({ status: "committed" }))
    db.close()
    await chmod(path, 0o600)
    const existing = await openStandaloneWorkspaceLedger(directory)
    expect(await existing.ledger.transaction(transaction => transaction.get("receipt"))).toEqual({ status: "committed" })
    await existing.close()

    const sidecar = path + "-wal"
    const target = join(parent, "outside-wal")
    await writeFile(target, "preserve", { mode: 0o600 })
    await symlink(target, sidecar)
    const before = Buffer.from(await Bun.file(path).arrayBuffer())
    await expect(openStandaloneWorkspaceLedger(directory)).rejects.toThrow("SQLite sidecar")
    expect(Buffer.from(await Bun.file(path).arrayBuffer())).toEqual(before)
    expect(await Bun.file(target).text()).toBe("preserve")
  } finally { await rm(parent, { recursive: true, force: true }) }
})

test("SIGKILL during spilled writes recovers the last committed plugin receipt", async () => {
  const directory = await privateDirectory()
  let child: DirtyWriterProcess | undefined
  let opened: Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>> | undefined
  let editCalls = 0
  const workspace = crashReceiptWorkspace(() => { editCalls++ })
  try {
    opened = await provisionAndOpen(directory)
    const tools = await makePlugin(opened, workspace)
    const execute = editExecutor(tools)
    const context = { sessionID: "session-a", messageID: "message-crash", id: "call-crash" }
    const editInput = { expectedRevision: base, edits: [{ path: "README.md", text: "durably committed\n" }] }
    const first = await execute(editInput, context)
    const receipt = JSON.parse(first.content) as { status: string; revisionID: string }
    expect(receipt.status).toBe("committed")
    expect(editCalls).toBe(1)
    await opened.close()
    opened = undefined

    const databasePath = join(directory, "workspace-tools.sqlite")
    const before = await readFile(databasePath)
    const readyPath = join(directory, "dirty-transaction-ready")
    child = Bun.spawn([process.execPath, "--eval", dirtyWriterSource(), directory], { stdout: "ignore", stderr: "pipe" })
    await waitForDirtyWriter(child, readyPath)
    expect(await Bun.file(readyPath).exists()).toBe(true)

    const spilled = await readFile(databasePath)
    expect(spilled.byteLength).toBeGreaterThan(before.byteLength)
    expect(createHash("sha256").update(spilled).digest("hex")).not.toBe(createHash("sha256").update(before).digest("hex"))
    const journal = await lstat(databasePath + "-journal")
    expect(journal.isFile()).toBe(true)
    expect(journal.mode & 0o077).toBe(0)

    child.kill("SIGKILL")
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
    child = undefined

    opened = await openStandaloneWorkspaceLedger(directory)
    const reopenedTools = await makePlugin(opened, workspace)
    const replay = await reopenedTools.get(workspaceToolNames.edit)?.execute(editInput, context)
    expect(replay && JSON.parse(replay.content)).toEqual({ status: "committed", revisionID: receipt.revisionID, parentRevision: base })
    expect(editCalls).toBe(1)
    const afterRecovery = await opened.ledger.transaction(async transaction => ({
      spill: await transaction.get("uncommitted:0"),
      lastSpill: await transaction.get("uncommitted:63"),
      nextWrite: await transaction.get("after-crash"),
    }))
    expect(afterRecovery).toEqual({ spill: undefined, lastSpill: undefined, nextWrite: undefined })
    await opened.ledger.transaction(async transaction => transaction.put("after-crash", { status: "writable" }))
    expect(await opened.ledger.transaction(transaction => transaction.get("after-crash"))).toEqual({ status: "writable" })
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL")
      await child.exited
    }
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
