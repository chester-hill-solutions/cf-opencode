import { withOfflineImage } from "./standalone-podman-fixture"
import { boundWorkspaceTransaction, WORKSPACE_OWNERSHIP_BINDING_KEY } from "../scripts/standalone-workspace-ownership"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import { openObjectiveReader, openObjectiveStow, type Revision } from "../bench/hybrid/storage/objective-stow.mjs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { owner, pinnedPlan, prepareTurn, sha } from "./fixtures/podman-creator"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { createNativeStoragePorts } from "../scripts/standalone-native-storage"
import { AmbiguousPodmanInventory, podmanObservation, readRootlessPodman, singlePodmanID } from "../scripts/standalone-podman-discovery"
import { expect, test } from "bun:test"
import { createStandaloneNativeLifecycle, PODMAN_CREATE_INTENT, type PodmanInventory } from "../scripts/standalone-native-lifecycle"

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
      const workspace = await prepareTurn(original, intent)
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

const killedCreator = z.strictObject({
  executionID: z.uuid(), digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  witness: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
})

async function loseCreateReply(root: string, workspaceID: string, stopped: boolean) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "fixtures/podman-creator.ts"),
    root, workspaceID, stopped ? "stopped" : "ledger-only"], {
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      TMPDIR: root, ABOITEAU_PODMAN_FIXTURE: stopped ? "1" : "0" },
    stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 70_000, killSignal: "SIGKILL",
  })
  const [output] = await Promise.all([new Response(child.stdout).text(), child.exited])
  expect(child.signalCode).toBe("SIGKILL")
  const witness = killedCreator.parse(JSON.parse(output))
  expect(Boolean(witness.witness)).toBe(stopped)
  return witness
}

// Only the fixture janitor sees the one-way witness. Never remove by label
// or by the controller's discovery result.
async function stoppedFixture(witness: z.infer<typeof killedCreator>) {
  const rows = await readRootlessPodman(witness.executionID)
  const [{ containerID }] = z.tuple([z.object({ containerID: z.string().regex(/^[a-f0-9]{64}$/) })]).parse(rows)
  expect(witness.witness).toBe(sha(containerID))
  const local = async (...args: string[]) => (await promisify(execFile)("/usr/bin/podman", ["--remote=false", ...args], {
    timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024, encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
  })).stdout.trim()
  const reference = `localhost/aboiteau-${witness.executionID}:test`
  return {
    containerID,
    async assertStopped() {
      expect(await readRootlessPodman(witness.executionID)).toEqual(rows)
      const raw = await local("container", "inspect", containerID)
      expect(JSON.parse(raw)[0].State).toMatchObject({ Running: false, Pid: 0, StartedAt: "0001-01-01T00:00:00Z" })
    },
    async remove() {
      await local("rm", containerID)
      expect(await local("image", "inspect", "--format", "{{.Digest}}", reference)).toBe(witness.digest)
      await local("rmi", reference)
    },
  }
}

async function verifyRecovery(context: {
  root: string; pinned: ReturnType<typeof pinnedPlan>; revision: Revision; fixture: Awaited<ReturnType<typeof stoppedFixture>> | undefined
}, previous?: { snapshot: Map<string, unknown>; ownerNonce: string }) {
  const { root, pinned, revision, fixture } = context
  const reopened = await openStandaloneConversationStorage(join(root, "controller"), pinned.stowWorkspaceID)
  try {
    // Read-only recovery does not persist a new owner row, so each clean open
    // still derives generation 2 from the creator's durable generation 1.
    expect(reopened.fence.generation).toBe(2)
    const { storage } = createNativeStoragePorts(reopened)
    const before = await reopened.transaction(tx => tx.list())
    if (previous) {
      expect(reopened.fence.ownerNonce).not.toBe(previous.ownerNonce)
      expect(before).toEqual(previous.snapshot)
    }
    expect(before.get(PODMAN_CREATE_INTENT)).toEqual(pinned)
    expect(before.get("state")).toMatchObject(owner)
    const binding = before.get(WORKSPACE_OWNERSHIP_BINDING_KEY)
    expect(binding).toMatchObject({ generation: 1, operationID: pinned.operationID })
    expect(z.object({ ownerNonce: z.uuid() }).parse(binding).ownerNonce).not.toBe(reopened.fence.ownerNonce)
    const competitor = pinnedPlan(pinned.stowWorkspaceID, pinned.stowRevision, {
      executionID: crypto.randomUUID(), generation: String(reopened.fence.generation), imageDigest: pinned.imageDigest,
    })
    const lifecycle = createStandaloneNativeLifecycle({ store: { get: async () => owner }, storage,
      bound: boundWorkspaceTransaction(reopened), current: () => true, authorizePodman: () => competitor })
    expect(await lifecycle.recordNativeCreate()).toBe("quarantined")
    await expect(openObjectiveReader(root, crypto.randomUUID())).rejects.toThrow("owner mismatch")
    const reader = await openObjectiveReader(root, pinned.stowWorkspaceID)
    try {
      const checkBinding = async () => {
        expect(await reader.head()).toBe(pinned.stowRevision)
        expect(await reader.read(pinned.stowRevision)).toEqual(revision)
      }
      await checkBinding()
      const inventory: PodmanInventory = fixture ? readRootlessPodman : async () => []
      const inspect = () => lifecycle.discoverNativeCreate(inventory)
      const expected = fixture ? { status: "observed" as const, containerID: fixture.containerID } : { status: "quarantined" as const }
      if (!previous) {
        let capturedInventory: unknown
        let capturedExecutionID: string | undefined
        const lost = await lifecycle.discoverNativeCreate(async executionID => {
          capturedExecutionID = executionID
          capturedInventory = await inventory(executionID)
          throw new Error("discovery result lost after inventory read")
        })
        expect(lost).toEqual({ status: "quarantined" })
        expect(capturedExecutionID).toBe(pinned.executionID)
        expect(capturedInventory).toEqual(fixture ? [{
          containerID: fixture.containerID, executionID: pinned.executionID,
          generation: pinned.generation, imageDigest: pinned.imageDigest,
        }] : [])
      } else {
        expect(await inspect()).toEqual(expected)
        expect(await inspect()).toEqual(expected)
      }
      await checkBinding()
      expect(await reader.writes()).toBe(0)
      expect(await reopened.transaction(tx => tx.list())).toEqual(before)
      return { snapshot: before, ownerNonce: reopened.fence.ownerNonce }
    } finally { await reader.close() }
  } finally { await reopened.close() }
}

async function recoverKilledCreator(stopped: boolean) {
  const root = await mkdtemp(join(tmpdir(), "podman-crash-"))
  const workspaceID = crypto.randomUUID()
  const directory = join(root, "controller")
  try {
    await mkdir(directory, { mode: 0o700 })
    await provisionStandaloneConversationStorage(directory)
    const original = await openObjectiveStow(root, workspaceID)
    const files = [{ path: "input.bin", data: Uint8Array.of(0, 255, 1), mode: 0o755 }]
    const revision = await original.seed(files).finally(() => original.close())
    const witness = await loseCreateReply(root, workspaceID, stopped)
    const pinned = pinnedPlan(workspaceID, revision.revisionID, {
      executionID: witness.executionID, imageDigest: witness.digest, generation: "1",
    })
    const fixture = stopped ? await stoppedFixture(witness) : undefined
    try {
      await fixture?.assertStopped()
      const context = { root, pinned, revision, fixture }
      const lostReadSnapshot = await verifyRecovery(context)
      await verifyRecovery(context, lostReadSnapshot)
      await fixture?.assertStopped()
      if (fixture) console.log("Linux same-Stow lost-read recovery: original full ID and content rediscovered after controller/Stow reopen; hold unchanged; no adoption")
    } finally { await fixture?.remove() }
  } finally { await rm(root, { recursive: true, force: true }) }
}

if (process.env.ABOITEAU_PODMAN_FIXTURE === "1") test("rootless Podman: lost create reply after creator SIGKILL", async () => {
  await recoverKilledCreator(true)
  console.log("Rootless Podman lost reply: creator SIGKILL; original full ID and Stow revision recovered twice; competing intent quarantined; no start or adoption")
}, 150_000)

if (process.env.ABOITEAU_PODMAN_LEDGER_ONLY === "1") test("ledger-only SIGKILL before create retains Stow binding without Podman evidence", async () => {
  await recoverKilledCreator(false)
}, 90_000)
