import { withOfflineImage } from "./standalone-podman-fixture"
import { boundWorkspaceTransaction, openStandaloneWorkspaceOwnership } from "../scripts/standalone-workspace-ownership"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SESSION_OWNER_KEY, EMBEDDED_MARKER } from "../src/conversation/session-owner"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { createNativeStoragePorts } from "../scripts/standalone-native-storage"
import { AmbiguousPodmanInventory, podmanObservation, readRootlessPodman, singlePodmanID } from "../scripts/standalone-podman-discovery"
import { expect, test } from "bun:test"
import { createStandaloneNativeLifecycle, PODMAN_CREATE_INTENT } from "../scripts/standalone-native-lifecycle"
import type { ConversationState } from "../src/state"

const owner: ConversationState = {
  phase: "running", turnID: "turn_active", sessionID: "session_active",
  budgetReservation: { reservationID: "hold_active", date: "2026-12-03", dispatched: true },
  seen: [], pending: {},
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test("native start and terminal settlement share a fence; an unresolved exact job keeps the hold", async () => {
  let pending = true
  const pinnedOwner = { turnID: "turn_active", sessionID: "session_active", operationID: "hold_active" }
  const lifecycle = createStandaloneNativeLifecycle({
    store: { get: async () => owner },
    pendingNativeJob: async identity => {
      expect(identity).toEqual(pinnedOwner)
      return pending
    },
  })
  const order: string[] = []
  await lifecycle.withFence(async () => { order.push("native-start"); await Promise.resolve() })
  let continued = false
  expect(await lifecycle.terminalFence(owner, async () => { continued = true; return true })).toBe(false)
  expect(continued).toBe(false)
  pending = false
  const gate = deferred()
  const entered = deferred()
  const terminal = lifecycle.terminalFence(owner, async () => { order.push("terminal-enter"); entered.resolve(); await gate.promise; order.push("terminal-finish"); return true })
  await entered.promise
  const laterStart = lifecycle.withFence(async () => { order.push("later-start") })
  expect(order).toEqual(["native-start", "terminal-enter"])
  gate.resolve()
  await terminal
  await laterStart
  expect(order).toEqual(["native-start", "terminal-enter", "terminal-finish", "later-start"])
})

test("a terminal observation for a superseded turn cannot settle it", async () => {
  const current = { ...owner, turnID: "turn_successor", sessionID: "session_successor",
    budgetReservation: { reservationID: "hold_successor", date: "2026-12-03", dispatched: true } }
  const lifecycle = createStandaloneNativeLifecycle({ store: { get: async () => current } })
  let continued = false
  expect(await lifecycle.terminalFence(owner, async () => { continued = true; return true })).toBe(false)
  expect(continued).toBe(false)
})

const executionID = "c537ca17-403d-44e6-a9dd-fbb9ca2b9c3e"
const identity = { executionID, generation: "1", imageDigest: `sha256:${"b".repeat(64)}` }
const intent = { ...identity, phase: "create_requested" as const, epoch: 3, turnID: "turn_active",
  sessionID: "session_active", operationID: "hold_active", stowWorkspaceID: "workspace-1",
  stowRevision: crypto.randomUUID(), planDigest: `sha256:${"e".repeat(64)}` }
const candidate = { ...identity, containerID: "a".repeat(64) }

const defaultIntent = intent
async function withReopenedIntent(check: (storage: ConversationTransactionStorage) => Promise<void>, intent = defaultIntent) {
  const directory = await mkdtemp(join(tmpdir(), "podman-discovery-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const open = () => openStandaloneConversationStorage(directory, "synthetic-owner")
    const original = await open()
    try {
      await original.transaction(async tx => {
        await tx.put(SESSION_OWNER_KEY, EMBEDDED_MARKER)
        await tx.put("conversationJobEpoch", intent.epoch)
        await tx.put("state", { ...owner, turns: [{ id: intent.turnID, sessionID: intent.sessionID,
          reservationID: intent.operationID, state: "running", startedAt: 1 }] })
      })
      const workspace = await openStandaloneWorkspaceOwnership({
        fence: original.fence,
        transaction: (run, current, fence) => original.transaction(tx => run(tx), current, fence),
      })
      const config = { store: { get: async () => owner }, bound: boundWorkspaceTransaction(original), current: () => true }
      const record = (value: typeof intent) =>
        createStandaloneNativeLifecycle({ ...config, authorizePodman: () => value }).recordNativeCreate()
      expect(await createStandaloneNativeLifecycle(config).recordNativeCreate()).toBe("disabled")
      expect(await record(intent)).toBe("quarantined")
      await workspace.bindTurn({ turnID: intent.turnID, operationID: intent.operationID, sessionID: intent.sessionID })
      expect(await record({ ...intent, generation: "9" })).toBe("quarantined")
      expect(await original.storage.get(PODMAN_CREATE_INTENT)).toBeUndefined()
      let authorized = true
      const retired = createStandaloneNativeLifecycle({ ...config, authorizePodman: () => authorized ? intent : undefined })
      const pending = retired.recordNativeCreate()
      authorized = false
      expect(await pending).toBe("quarantined")
      expect(await original.storage.get(PODMAN_CREATE_INTENT)).toBeUndefined()
      const unknown = { ...intent, phase: "unknown" }
      await original.storage.put(PODMAN_CREATE_INTENT, unknown)
      expect(await record(intent)).toBe("quarantined")
      expect(await original.storage.get(PODMAN_CREATE_INTENT)).toEqual(unknown)
      await original.storage.delete(PODMAN_CREATE_INTENT)
      expect(await record(intent)).toBe("recorded")
      expect(await record(intent)).toBe("unchanged")
      for (const change of [
        { executionID: crypto.randomUUID() }, { stowWorkspaceID: "other" }, { stowRevision: crypto.randomUUID() },
        { planDigest: identity.imageDigest }, { imageDigest: intent.planDigest }, { epoch: 4 },
        { operationID: "other" }, { sessionID: "other" }, { turnID: "other" },
      ]) expect(await record({ ...intent, ...change })).toBe("quarantined")
      expect(await original.storage.get(PODMAN_CREATE_INTENT)).toEqual(intent)
    } finally { await original.close() }
    const reopened = await open()
    try {
      const reader = createStandaloneNativeLifecycle({ store: { get: async () => owner }, bound: boundWorkspaceTransaction(reopened),
        current: () => true, authorizePodman: () => ({ ...intent, generation: String(reopened.fence.generation) }) })
      expect(await reader.recordNativeCreate()).toBe("quarantined")
      expect(await reopened.storage.get(PODMAN_CREATE_INTENT)).toEqual(intent)
      await check(createNativeStoragePorts(reopened).storage)
    }
    finally { await reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
}

test("uncertain create is opt-in and read-only across ledger reopen; only one exact identity is observed", async () => {
  await withReopenedIntent(async storage => {
    const { discoverNativeCreate } = createStandaloneNativeLifecycle({ store: { get: async () => owner }, storage, current: () => true })
    const before = await storage.get("state")
    expect(await discoverNativeCreate()).toEqual({ status: "disabled" })
    const inspected = {
      Id: candidate.containerID, ImageDigest: identity.imageDigest,
      Config: { Labels: { "org.aboiteau.execution": executionID, "org.aboiteau.generation": identity.generation } },
    }
    const observed = await discoverNativeCreate(async id => id === executionID ? podmanObservation(candidate.containerID, [inspected]) : [])
    expect(observed).toEqual({ status: "observed", containerID: candidate.containerID })
    for (const row of [
      { ...inspected, Id: "d".repeat(64) },
      { ...inspected, ImageDigest: undefined, Image: identity.imageDigest },
      { ...inspected, Config: { Labels: { "org.aboiteau.execution": executionID } } },
    ]) {
      expect(await discoverNativeCreate(async () => podmanObservation(candidate.containerID, [row]))).toEqual({ status: "quarantined" })
    }
    for (const rows of [
      [], null, [candidate, candidate], [candidate, { ...candidate, generation: "4" }],
      [{ ...candidate, executionID: crypto.randomUUID() }], [{ ...candidate, generation: "9007199254740992" }],
      [{ ...candidate, generation: 9007199254740992 }], [{ ...candidate, containerID: "abc" }],
      [{ ...candidate, imageDigest: `sha256:${"c".repeat(64)}` }], [{ ...candidate, imageDigest: "latest" }],
    ]) expect(await discoverNativeCreate(async () => rows)).toEqual({ status: "quarantined" })
    expect(await discoverNativeCreate(async () => { throw new Error("unsupported host") })).toEqual({ status: "quarantined" })
    expect(await storage.get("state")).toEqual(before)
    expect(await storage.get(PODMAN_CREATE_INTENT)).toEqual(intent)
  })
})

test("stale ownership, changed intent, retirement or missing evidence cannot adopt a container", async () => {
  await withReopenedIntent(async storage => {
    let live = true
    const { discoverNativeCreate } = createStandaloneNativeLifecycle({ store: { get: async () => owner }, storage, current: () => live })
    for (const change of [{ operationID: "other" }, { epoch: 4 }, { phase: "settled" }, { generation: "01" }]) {
      await storage.put(PODMAN_CREATE_INTENT, { ...intent, ...change })
      let called = false
      expect(await discoverNativeCreate(async () => { called = true; return [candidate] })).toEqual({ status: "quarantined" })
      expect(called).toBe(false)
    }
    await storage.put(PODMAN_CREATE_INTENT, intent)
    expect(await discoverNativeCreate(async () => {
      await storage.put(PODMAN_CREATE_INTENT, { ...intent, generation: "4" })
      return [candidate]
    })).toEqual({ status: "quarantined" })
    await storage.put(PODMAN_CREATE_INTENT, intent)
    expect(await discoverNativeCreate(async () => { live = false; return [candidate] })).toEqual({ status: "quarantined" })
    live = true
    await storage.delete(PODMAN_CREATE_INTENT)
    expect(await discoverNativeCreate(async () => [candidate])).toEqual({ status: "quarantined" })
  })
})

test("only distinct complete Podman IDs establish ambiguous inventory", () => {
  const id = candidate.containerID
  expect(singlePodmanID(id)).toBe(id)
  expect(() => singlePodmanID(id + "\n" + "d".repeat(64))).toThrow(AmbiguousPodmanInventory)
  for (const invalid of [id, "partial"]) {
    expect(() => singlePodmanID(id + "\n" + invalid)).toThrow()
    expect(() => singlePodmanID(id + "\n" + invalid)).not.toThrow(AmbiguousPodmanInventory)
  }
})

// Opt-in Linux observation only. No fixture containers are created or started.
if (process.env.ABOITEAU_PODMAN_READ_ONLY === "1") test("rootless Podman: an absent job stays quarantined", async () => {
  await withReopenedIntent(async storage => {
    const { discoverNativeCreate } = createStandaloneNativeLifecycle({ store: { get: async () => owner }, storage, current: () => true })
    let inventory: unknown
    const result = await discoverNativeCreate(async id => {
      inventory = await readRootlessPodman(id)
      return inventory
    })
    expect(inventory).toEqual([])
    expect(result).toEqual({ status: "quarantined" })
    console.log("Rootless local Podman: absent execution quarantined")
  })
})

if (process.env.ABOITEAU_PODMAN_FIXTURE === "1") test("rootless Podman: stopped offline fixtures after reopen", async () => {
  await withOfflineImage(async (executionID, imageDigest, create) => {
    const pinned = { ...intent, executionID, imageDigest }
    await withReopenedIntent(async storage => {
      const lifecycle = createStandaloneNativeLifecycle({ store: { get: async () => owner }, storage, current: () => true })
      const lookup = () => lifecycle.discoverNativeCreate(readRootlessPodman)
      const containerID = await create(pinned.generation)
      expect(await lookup()).toEqual({ status: "observed", containerID })
      expect(await create("2")).not.toBe(containerID)
      let observedError: unknown
      const ambiguous = await lifecycle.discoverNativeCreate(async id => {
        try { return await readRootlessPodman(id) }
        catch (error) { observedError = error; throw error }
      })
      expect(ambiguous).toEqual({ status: "quarantined" })
      expect(observedError).toBeInstanceOf(AmbiguousPodmanInventory)
      expect(await storage.get(PODMAN_CREATE_INTENT)).toEqual(pinned)
      console.log("Rootless local Podman: stopped exact match observed; second generation quarantined; no start; distinct full IDs confirmed")
    }, pinned)
  })
}, 60_000)
