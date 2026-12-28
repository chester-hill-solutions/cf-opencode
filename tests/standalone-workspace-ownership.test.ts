import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registeredTools } from "../bench/hybrid/harness/scoped-tool-fixture"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../src/conversation/workspace-file-tools"
import type { ScopedTool } from "../src/conversation/native-check-tools"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage,
  type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import {
  createStandaloneWorkspaceOwnershipGate, openStandaloneWorkspaceOwnership, WORKSPACE_OWNERSHIP_BINDING_KEY,
  type StandaloneWorkspaceOwnership,
} from "../scripts/standalone-workspace-ownership"
import {
  WORKSPACE_LIFECYCLE_OWNER_KEY, WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX,
  type WorkspaceLifecycleStore,
} from "../scripts/standalone-workspace-lifecycle"
import { StandaloneLedgerStaleGenerationError } from "../scripts/standalone-workspace-ledger"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import type { ConversationState } from "../src/conversation-state"
import type { SettingsReservationStorage } from "../src/settings-reservations"
import type { SettingsHandle } from "../src/vault"
import {
  applyWorkspaceEdits, createWorkspace, readWorkspaceFile, readWorkspaceHead, reconcileWorkspaceEdit,
  type WorkspaceObjectAPI,
} from "../runtime/stow/workspace.mjs"

const BASE = "11111111-1111-4111-8111-111111111111"
const encoder = new TextEncoder()
type Opened = StandaloneConversationStorage
type ToolCall = { sessionID: string; messageID: string; callID: string }

function storeOf(getLedger: () => Opened | undefined): WorkspaceLifecycleStore {
  return {
    get fence() {
      const ledger = getLedger()
      if (!ledger) throw new Error("Standalone ledger is closed")
      return ledger.fence
    },
    transaction: (run, current, expectedFence) => {
      const ledger = getLedger()
      if (!ledger) throw new Error("Standalone ledger is closed")
      return ledger.transaction(tx => run(tx), current, expectedFence)
    },
  }
}

function databaseDigest(path: string): Promise<string> {
  return readFile(path).then(bytes => createHash("sha256").update(bytes).digest("hex"))
}

function memoryStow() {
  const objects = new Map<string, { data: Uint8Array; etag: string }>()
  let writes = 0
  let nextEtag = 1
  const precondition = () => Object.assign(new Error("precondition failed"), { status: 412 })
  const api: WorkspaceObjectAPI = {
    async get(key) {
      const row = objects.get(key)
      if (!row) throw Object.assign(new Error("not found: " + key), { status: 404 })
      return { data: new Uint8Array(row.data), etag: row.etag }
    },
    async put(key, value, options = {}) {
      writes++
      const previous = objects.get(key)
      if (options.ifNoneMatch === "*" && previous) throw precondition()
      if (options.ifMatch !== undefined && previous?.etag !== options.ifMatch) throw precondition()
      objects.set(key, { data: new Uint8Array(value), etag: "etag-" + nextEtag++ })
    },
  }
  return { api, writes: () => writes }
}

function stowWorkspace(api: WorkspaceObjectAPI) {
  let fetches = 0
  return {
    fetchCount: () => fetches,
    async fetch(request: Request): Promise<Response> {
      fetches++
      const route = new URL(request.url).pathname.replace(/^\/+/, "")
      const input = await request.json() as Record<string, unknown>
      if (route === "workspace-head") return Response.json(await readWorkspaceHead(api))
      if (route === "workspace-file") {
        const file = await readWorkspaceFile(api, input.revisionID as string, input.path as string)
        return Response.json({
          revisionID: input.revisionID,
          file: file ? { path: file.path, data: Array.from(file.data), executable: file.executable } : null,
        })
      }
      if (route === "workspace-edit") {
        const edits = input.edits as Array<{ path: string; data: string; executable?: boolean }>
        return Response.json(await applyWorkspaceEdits(api, input.expected as string, edits, input.candidate as string))
      }
      if (route === "workspace-inspect") {
        return Response.json({
          ...await reconcileWorkspaceEdit(api, {
            revisionID: input.revisionID as string, parentRevision: input.parentRevision as string,
          }),
          writes: 0,
        })
      }
      throw new Error("unexpected workspace route: " + route)
    },
  }
}

async function seedWorkspace(api: WorkspaceObjectAPI): Promise<string> {
  const created = await createWorkspace(api, [{ path: "README.md", data: encoder.encode("base\n") }], BASE)
  if (created.status !== "committed") throw new Error("workspace seed did not commit")
  return created.revisionID
}

async function invokeTool(tools: Awaited<ReturnType<typeof registeredTools>>, call: ToolCall,
  name: string, input: unknown): Promise<Record<string, unknown>> {
  const tool: ScopedTool | undefined = tools.get(name)
  if (!tool) throw new Error("missing workspace tool " + name)
  const response = await tool.execute(input, { sessionID: call.sessionID, messageID: call.messageID, id: call.callID })
  const content = response.content
  if (typeof content !== "string") throw new Error("workspace tool returned non-text content")
  return JSON.parse(content) as Record<string, unknown>
}

function pluginFor(ownership: StandaloneWorkspaceOwnership, workspace: { fetch(request: Request): Promise<Response> },
  turn: { sessionID: string; turnID: string; operationID: string }) {
  return createWorkspaceToolsPlugin({
    workspace: ownership.guardWorkspace(workspace, turn),
    ledger: ownership.ledger,
    readPaths: ["README.md"],
    writePaths: ["README.md"],
    operationID: async () => turn.operationID,
  })
}

function settingsStorage(handle: Opened): SettingsReservationStorage {
  return {
    transaction: callback => handle.transaction(tx => callback({
      get: <T>(key: string) => tx.get<T>(key),
      list: <T>(options: { prefix?: string; limit?: number }) => tx.list<T>(options),
      put: (key: string, value: unknown) => tx.put(key, value),
      async delete(key: string) { await tx.delete(key) },
    })),
  }
}

test("production ledger generation takeover refuses stale ownership before Stow fetch or write", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-ownership-stale-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "ownership-ledger")
    const store = storeOf(() => ledger)
    const stow = memoryStow()
    const baseRevision = await seedWorkspace(stow.api)
    const workspace = stowWorkspace(stow.api)
    const turn = { sessionID: "session-a", turnID: "turn-a", operationID: "operation-a" }
    const ownership = await openStandaloneWorkspaceOwnership(store)
    expect(ownership.fence).toEqual(ledger.fence)
    const binding = await ownership.bindTurn(turn)
    expect(binding).toMatchObject({
      ...turn, generation: ledger.fence.generation, ownerNonce: ledger.fence.ownerNonce,
    })
    expect(await ownership.readAdmission()).toMatchObject({
      schemaVersion: 1, kind: "standalone-workspace-ownership",
      generation: ledger.fence.generation, state: "active", turn,
    })
    const database = join(directory, "workspace-tools.sqlite")
    const activeDigest = await databaseDigest(database)
    const writesBefore = stow.writes()
    const readsBefore = workspace.fetchCount()
    const guarded = ownership.guardWorkspace(workspace, turn)
    expect(await ownership.status()).toBe("active")
    expect(await ownership.read(tx => tx.get(WORKSPACE_OWNERSHIP_BINDING_KEY))).toMatchObject(turn)
    const head = await (await guarded.fetch(new Request("https://workspace/workspace-head", { method: "POST", body: "{}" }))).json() as { revisionID: string }
    expect(head).toEqual({ revisionID: baseRevision })
    expect(workspace.fetchCount()).toBe(readsBefore + 1)
    expect(stow.writes()).toBe(writesBefore)
    expect(await databaseDigest(database)).toBe(activeDigest)

    const retired = ownership
    const retiredGeneration = ledger.fence.generation
    await ledger.close()
    ledger = await openStandaloneConversationStorage(directory, "ownership-ledger")
    expect(ledger.fence.generation).toBe(retiredGeneration + 1)
    const takeover = await openStandaloneWorkspaceOwnership(store)
    expect(takeover.fence.generation).toBe(retiredGeneration + 1)
    expect(takeover.fence.ownerNonce).not.toBe(retired.fence.ownerNonce)
    const nextTurn = { sessionID: "session-a", turnID: "turn-b", operationID: "operation-b" }
    await takeover.bindTurn(nextTurn)
    expect(await takeover.readAdmission()).toMatchObject({ state: "active", generation: takeover.fence.generation, turn: nextTurn })

    const staleWrites = stow.writes()
    const staleReads = workspace.fetchCount()
    let effectCallbacks = 0
    await expect(retired.guardWorkspace(workspace, turn).fetch(new Request("https://workspace/workspace-edit", {
      method: "POST", body: JSON.stringify({
        expected: baseRevision, candidate: crypto.randomUUID(),
        edits: [{ path: "README.md", data: "stale\n" }],
      }),
    }))).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(retired.guardWorkspace(workspace, turn).fetch(new Request("https://workspace/workspace-head", {
      method: "POST", body: "{}",
    }))).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(retired.effect(async () => { effectCallbacks++; return "ran" }))
      .rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(retired.bindTurn(turn)).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(retired.readAdmission()).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await expect(retired.dispose()).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect(effectCallbacks).toBe(0)
    expect(workspace.fetchCount()).toBe(staleReads)
    expect(stow.writes()).toBe(staleWrites)
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(baseRevision)

    const wrongStore: WorkspaceLifecycleStore = {
      get fence() {
        const current = ledger
        if (!current) throw new Error("Standalone ledger is closed")
        return { generation: current.fence.generation, ownerNonce: current.fence.ownerNonce + "-wrong" }
      },
      transaction: store.transaction,
    }
    await expect(openStandaloneWorkspaceOwnership(wrongStore)).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(baseRevision)
    expect(stow.writes()).toBe(staleWrites)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("composer ownership guard limits concurrent edits to one head and retains exact conflicts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-ownership-composer-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "composer")
    const ownership = await openStandaloneWorkspaceOwnership(storeOf(() => ledger))
    const turn = { sessionID: "session-a", turnID: "turn-a", operationID: "operation-a" }
    await ownership.bindTurn(turn)
    const call: ToolCall = { sessionID: "session-a", messageID: "assistant-a", callID: "call-a" }
    const stow = memoryStow()
    const baseRevision = await seedWorkspace(stow.api)
    const workspace = stowWorkspace(stow.api)
    const tools = await registeredTools(pluginFor(ownership, workspace, turn))
    const invoke = (name: string, input: unknown, callID = call.callID) =>
      invokeTool(tools, { ...call, callID }, name, input)
    const edit = (text: string, id: string) => invoke(workspaceToolNames.edit, {
      expectedRevision: baseRevision,
      edits: [{ path: "README.md", text, executable: true }],
    }, id)
    const [first, second] = await Promise.all([edit("winner\n", "call-winner"), edit("loser\r\n", "call-loser")])
    const statuses = [first.status, second.status].sort()
    expect(statuses).toEqual(["committed", "conflict"])
    const winner = first.status === "committed" ? first : second
    const conflict = first.status === "conflict" ? first : second
    const conflictText = conflict === first ? "winner\n" : "loser\r\n"
    const winnerRevision = winner.revisionID
    if (typeof winnerRevision !== "string") throw new Error("missing committed revision")
    expect(winnerRevision).not.toBe(conflict.candidateRevision)
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(winnerRevision)
    expect(await invoke(workspaceToolNames.read, {
      revisionID: winnerRevision, path: "README.md",
    }, "read-winner")).toMatchObject({
      revisionID: winnerRevision, path: "README.md", executable: true, text: winner === first ? "winner\n" : "loser\r\n",
    })

    const writesAfterConflict = stow.writes()
    const inspected = await invoke(workspaceToolNames.editResult, {
      candidateRevision: conflict.candidateRevision,
    }, "inspect")
    expect(inspected).toEqual({
      status: "conflict",
      candidateRevision: conflict.candidateRevision,
      parentRevision: baseRevision,
      headRevision: winnerRevision,
    })
    expect(stow.writes()).toBe(writesAfterConflict)
    expect(await invoke(workspaceToolNames.read, {
      revisionID: conflict.candidateRevision, path: "README.md",
    }, "read-candidate")).toMatchObject({ text: conflictText, executable: true })
    const discarded = await invoke(workspaceToolNames.discard, {
      candidateRevision: conflict.candidateRevision,
    }, "discard")
    expect(discarded).toEqual({ ...inspected, status: "discarded" })
    expect(stow.writes()).toBe(writesAfterConflict)
    const conflictID = conflict === first ? "call-winner" : "call-loser"
    const replay = await invoke(workspaceToolNames.edit, {
      expectedRevision: baseRevision,
      edits: [{ path: "README.md", text: conflictText, executable: true }],
    }, conflictID)
    expect(replay).toEqual(discarded)
    expect(stow.writes()).toBe(writesAfterConflict)
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(winnerRevision)
    expect(await ownership.dispose()).toBe("released")
    await expect(invoke(workspaceToolNames.edit, {
      expectedRevision: winnerRevision,
      edits: [{ path: "README.md", text: "closed\n" }],
    }, "call-closed")).rejects.toThrow("workspace closing")
    expect(stow.writes()).toBe(writesAfterConflict)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("disposal while an edit outcome is unknown drains until the terminal receipt then releases once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-ownership-drain-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "drain")
    let disconnects = 0
    const ownership = await openStandaloneWorkspaceOwnership(storeOf(() => ledger), { disconnect: () => { disconnects++ } })
    const turn = { sessionID: "session-a", turnID: "turn-a", operationID: "operation-a" }
    await ownership.bindTurn(turn)
    const call: ToolCall = { sessionID: "session-a", messageID: "assistant-a", callID: "call-a" }
    const stow = memoryStow()
    const baseRevision = await seedWorkspace(stow.api)
    const raw = stowWorkspace(stow.api)
    let mode: "normal" | "lose" = "normal"
    const workspace = {
      fetchCount: raw.fetchCount,
      async fetch(request: Request): Promise<Response> {
        const route = new URL(request.url).pathname.replace(/^\/+/, "")
        if (route === "workspace-inspect" && mode === "lose") throw new Error("withheld inspection")
        const response = await raw.fetch(request)
        if (route === "workspace-edit" && mode === "lose") throw new Error("lost edit acknowledgement")
        return response
      },
    }
    const tools = await registeredTools(pluginFor(ownership, workspace, turn))
    const invoke = (name: string, input: unknown, callID = call.callID) =>
      invokeTool(tools, { ...call, callID }, name, input)
    mode = "lose"
    const unknown = await invoke(workspaceToolNames.edit, {
      expectedRevision: baseRevision,
      edits: [{ path: "README.md", text: "pending\n" }],
    }, "call-pending")
    expect(unknown).toMatchObject({ status: "unknown", parentRevision: baseRevision })
    const candidate = unknown.candidateRevision as string
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(candidate)
    const writesAfterUnknown = stow.writes()
    const fetchesAfterUnknown = workspace.fetchCount()
    expect(await ownership.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await expect(ownership.effect(async () => "late")).rejects.toThrow("workspace closing")
    await expect(ownership.bindTurn({ ...turn, turnID: "turn-b", operationID: "operation-b" })).rejects.toThrow("workspace closing")
    await expect(invoke(workspaceToolNames.edit, {
      expectedRevision: candidate, edits: [{ path: "README.md", text: "closing\n" }],
    }, "call-closing")).rejects.toThrow("workspace closing")
    expect(workspace.fetchCount()).toBe(fetchesAfterUnknown)
    expect(stow.writes()).toBe(writesAfterUnknown)
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(candidate)

    mode = "normal"
    const resolved = await invoke(workspaceToolNames.editResult, {
      candidateRevision: candidate,
    }, "inspect-pending")
    expect(resolved).toEqual({ status: "committed", revisionID: candidate, parentRevision: baseRevision })
    expect(await ownership.status()).toBe("released")
    expect(disconnects).toBe(1)
    expect(stow.writes()).toBe(writesAfterUnknown)
    expect((await readWorkspaceHead(stow.api)).revisionID).toBe(candidate)
    expect(await ownership.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    expect((await ledger.transaction(tx => tx.list({ prefix: WORKSPACE_LIFECYCLE_PENDING_INDEX_PREFIX }))).size).toBe(0)
    await expect(invoke(workspaceToolNames.edit, {
      expectedRevision: candidate, edits: [{ path: "README.md", text: "closed\n" }],
    }, "call-closed")).rejects.toThrow("workspace closing")
    expect(stow.writes()).toBe(writesAfterUnknown)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("a new generation reactivates a released owner and carries draining pending receipts until terminal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-ownership-reopen-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "reopen")
    const first = await openStandaloneWorkspaceOwnership(storeOf(() => ledger))
    expect(await first.dispose()).toBe("released")
    const firstGeneration = first.fence.generation
    await ledger.close()
    ledger = await openStandaloneConversationStorage(directory, "reopen")
    const second = await openStandaloneWorkspaceOwnership(storeOf(() => ledger))
    expect(second.fence.generation).toBe(firstGeneration + 1)
    expect(await second.status()).toBe("active")
    const pendingKey = "workspace-tool:v1:pending-reopen"
    await second.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "unknown" } }))
    let disconnects = 0
    const draining = await openStandaloneWorkspaceOwnership(storeOf(() => ledger), { disconnect: () => { disconnects++ } })
    expect(draining.fence.generation).toBe(second.fence.generation)
    expect(await draining.dispose()).toBe("draining")
    expect(disconnects).toBe(0)
    await ledger.close()
    ledger = await openStandaloneConversationStorage(directory, "reopen")
    const successor = await openStandaloneWorkspaceOwnership(storeOf(() => ledger), { disconnect: () => { disconnects++ } })
    expect(successor.fence.generation).toBe(second.fence.generation + 1)
    expect(await successor.status()).toBe("draining")
    await expect(draining.effect(async () => "stale")).rejects.toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    await successor.ledger.transaction(tx => tx.put(pendingKey, { result: { status: "committed" } }))
    expect(await successor.status()).toBe("released")
    expect(disconnects).toBe(1)
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("standalone admission lazily records generation-bound turn ownership and disposes on stop", async () => {
  const conversationDirectory = await mkdtemp(join(tmpdir(), "admission-ownership-conversation-"))
  const settingsDirectory = await mkdtemp(join(tmpdir(), "admission-ownership-settings-"))
  const conversationID = "standalone-ownership-fixture"
  const sessionID = "ses_ownership_fixture"
  const baseline = { id: "prior-reply", type: "assistant" }
  const messages: unknown[] = [baseline]
  const promptIDs: string[] = []
  let duringContext: (() => Promise<void>) | undefined
  let settingsLedger: Opened | undefined
  let host: StandaloneSessionAdmission | undefined
  let inspector: Opened | undefined

  async function checkCancellation(host: StandaloneSessionAdmission, { storage }: Opened) {
    const original = await storage.get<ConversationState>("state")
    if (!original?.turnID) throw new Error("missing active turn")
    duringContext = async () => {
      await storage.put("state", {
        ...original,
        turns: original.turns?.map(turn => turn.id === original.turnID
          ? { ...turn, cancellation: { requested: true, observedStop: false, settled: false } }
          : turn),
      })
    }
    expect(await host.activeToolOwner({ sessionID, messageID: "assistant-ownership", callID: "call-cancelled" })).toBeUndefined()
    const cancelled = await storage.get<ConversationState>("state")
    expect(cancelled?.turns?.find(turn => turn.id === original.turnID)?.cancellation?.requested).toBe(true)
    expect(await storage.get(WORKSPACE_OWNERSHIP_BINDING_KEY)).toBeUndefined()
    duringContext = undefined
    await storage.put("state", original)
  }

  try {
    await provisionStandaloneConversationStorage(conversationDirectory)
    await provisionStandaloneConversationStorage(settingsDirectory)
    settingsLedger = await openStandaloneConversationStorage(settingsDirectory, "settings-global")
    await settingsLedger.storage.put("settings", { dailyBudgetUSD: 1 })
    const authority = settingsStorage(settingsLedger)
    const settings: SettingsHandle = {
      async fetch(input, init) {
        const request = new Request(String(input), init)
        return await handleSettingsAccountingRequest(request, authority, {})
          ?? Response.json({ error: "settings route not found" }, { status: 404 })
      },
    }
    const options = {
      stateDirectory: conversationDirectory, conversationID, workspaceDirectory: conversationDirectory,
      settings,
      openCode: {
        async createSession() { return { id: sessionID } },
        async getSession(id: string) { return { id } },
        async context() {
          await duringContext?.()
          return messages
        },
        async prompt(id: string, text: string, input: { id: string }) {
          promptIDs.push(input.id)
          messages.push({ id: input.id, type: "user", text })
          messages.push({ id: "assistant-ownership", type: "assistant" })
          return { accepted: true }
        },
      },
      async beforeDispatch() {},
      recovery: {
        active: () => false, pumping: () => false, pendingUpgrade: async () => false, pendingMaintenance: async () => false,
        providerRepairPending: async () => false, workspacePending: async () => false, upgradePending: async () => false,
      },
      delivery: { async event() {}, async count() {}, waitUntil() {} },
    }
    host = await openStandaloneSessionAdmission(options)
    inspector = await openStandaloneConversationStorage(conversationDirectory, conversationID)
    expect((await inspector.transaction(tx => tx.list({ prefix: "workspace-" }))).size).toBe(0)
    const accepted = await host.message({ text: "Please review the workspace", transport: "http", idempotencyKey: "ownership-1" })
    expect(accepted.status).toBe(200)
    const body = await accepted.json() as { turn: { id: string } }
    const reservationID = promptIDs[0]?.slice("msg_".length)
    if (!reservationID) throw new Error("missing prompt reservation")
    const fence = inspector.fence
    const owner = await inspector.transaction(tx => tx.get<{ generation: number; ownerNonce: string; state: string }>(WORKSPACE_LIFECYCLE_OWNER_KEY))
    expect(owner).toEqual({ generation: fence.generation, ownerNonce: fence.ownerNonce, state: "active" })
    expect(await inspector.transaction(tx => tx.get(WORKSPACE_OWNERSHIP_BINDING_KEY))).toBeUndefined()
    await checkCancellation(host, inspector)
    const later = { id: "another-prompt", type: "user" }
    messages.shift()
    expect(await host.activeToolOwner({ sessionID, messageID: "assistant-ownership", callID: "no-baseline" })).toBeUndefined()
    messages.unshift(baseline)
    messages.splice(2, 0, later)
    expect(await host.activeToolOwner({ sessionID, messageID: "assistant-ownership", callID: "after-boundary" })).toBeUndefined()
    messages.splice(2, 1)
    messages.push(later)
    const toolOwner = await host.activeToolOwner({ sessionID, messageID: "assistant-ownership", callID: "call-1" })
    messages.pop()
    expect(toolOwner).toEqual({ operationID: reservationID, reservationID, sessionID, turnID: body.turn.id })
    const binding = await inspector.transaction(tx => tx.get<Record<string, unknown>>(WORKSPACE_OWNERSHIP_BINDING_KEY))
    expect(binding).toMatchObject({
      schemaVersion: 1, generation: fence.generation, ownerNonce: fence.ownerNonce,
      sessionID, turnID: body.turn.id, operationID: reservationID,
    })
    expect(await host.activeToolOwner({ sessionID, messageID: "assistant-ownership", callID: "call-2" }))
      .toEqual(toolOwner)
    expect(await inspector.transaction(tx => tx.get(WORKSPACE_OWNERSHIP_BINDING_KEY))).toEqual(binding)

    await host.close()
    host = undefined
    expect(await inspector.transaction(tx => tx.get<{ state: string }>(WORKSPACE_LIFECYCLE_OWNER_KEY)))
      .toMatchObject({ state: "released" })
    const retiredGeneration = fence.generation
    await inspector.close()
    inspector = await openStandaloneConversationStorage(conversationDirectory, conversationID)
    expect(inspector.fence.generation).toBe(retiredGeneration + 1)
    host = await openStandaloneSessionAdmission(options)
    const second = await host.message({ text: "Second turn", transport: "http", idempotencyKey: "ownership-2" })
    expect(second.ok).toBe(true)
    expect(promptIDs).toHaveLength(1)
    const nextOwner = await inspector.transaction(tx => tx.get<{ generation: number; ownerNonce: string; state: string }>(WORKSPACE_LIFECYCLE_OWNER_KEY))
    expect(nextOwner).toEqual({ generation: inspector.fence.generation, ownerNonce: inspector.fence.ownerNonce, state: "active" })
    expect(nextOwner?.generation).toBe(retiredGeneration + 1)
    expect(await host.activeToolOwner({ sessionID, messageID: "assistant-ownership", callID: "call-3" })).toEqual(toolOwner)
    expect(await inspector.transaction(tx => tx.get<Record<string, unknown>>(WORKSPACE_OWNERSHIP_BINDING_KEY)))
      .toMatchObject({ generation: inspector.fence.generation, ownerNonce: inspector.fence.ownerNonce, turnID: body.turn.id })
  } finally {
    await host?.close().catch(() => undefined)
    await inspector?.close().catch(() => undefined)
    await settingsLedger?.close().catch(() => undefined)
    await rm(conversationDirectory, { recursive: true, force: true })
    await rm(settingsDirectory, { recursive: true, force: true })
  }
}, 30_000)

test("standalone ownership gate acquires once and disposes without exposing a retired handle", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-ownership-gate-"))
  let ledger: Opened | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    ledger = await openStandaloneConversationStorage(directory, "gate")
    let closed = false
    let disconnects = 0
    const gate = createStandaloneWorkspaceOwnershipGate(storeOf(() => ledger), {
      disconnect: () => { disconnects++ }, closed: () => closed,
    })
    expect(gate.current()).toBeUndefined()
    expect(await gate.dispose()).toBeUndefined()
    const turn = { sessionID: "session-a", turnID: "turn-a", operationID: "operation-a" }
    const [first, second] = await Promise.all([gate.acquire(), gate.acquire()])
    expect(first).toBe(second)
    expect(gate.current()).toBe(first)
    expect(await gate.bind(turn)).toMatchObject(turn)
    expect(await gate.dispose()).toBe("released")
    expect(disconnects).toBe(1)
    expect(gate.current()).toBeUndefined()
    closed = true
    await expect(gate.acquire()).rejects.toThrow("Standalone conversation is closed")
  } finally {
    await ledger?.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
