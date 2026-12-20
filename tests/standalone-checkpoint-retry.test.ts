import { expect, test, setSystemTime } from "bun:test"
import { join } from "node:path"
import { fixture, turn } from "./fixtures/standalone-checkpoint"
import { CHECKPOINT_RECEIPT_KEY, writeStandaloneCheckpoint, type Capture, type Receipt } from "../scripts/standalone-checkpoint"
import type { CheckpointRetryBinding } from "../scripts/standalone-checkpoint-binding"
import { openStandaloneSessionAdmission, type StandaloneSessionAdmission } from "../scripts/standalone-session-admission"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { WORKSPACE_OWNERSHIP_BINDING_KEY } from "../scripts/standalone-workspace-ownership"
import { decryptBytes } from "../src/archive-crypto"
import { verifyWorkspaceSnapshot } from "../bench/hybrid/storage/backup.mjs"

const conversationID = "conversation-checkpoint"
const pending = async () => false
function unexpected(): never { throw new Error("No live session, provider or accounting call expected") }

async function open(root: string, checkpointRetry?: CheckpointRetryBinding) {
  return openStandaloneSessionAdmission({
    conversationID, stateDirectory: join(root, "state"), workspaceDirectory: root, checkpointRetry,
    settings: { fetch: unexpected }, beforeDispatch: unexpected,
    recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
      workspacePending: pending, providerRepairPending: pending, upgradePending: pending },
    delivery: { event: unexpected, count: unexpected, waitUntil: unexpected },
    openCode: { createSession: unexpected, getSession: unexpected, context: unexpected, prompt: unexpected },
  })
}

function binding(input: Capture): CheckpointRetryBinding {
  const { checkpoint, key, source, archive } = input
  return { requestID: crypto.randomUUID(), conversationID, turn, checkpoint, key, source, archive }
}

async function scheduled(root: string, config: CheckpointRetryBinding, deadline: number) {
  const host = await open(root, config)
  try {
    await host.startup
    const retry = host.checkpointRetry()
    const row = await retry.schedule(deadline)
    expect(row.status).toBe("pending")
    expect(await retry.schedule(0)).toEqual(row)
    return retry
  } finally { await host.close() }
}

async function next(input: Capture) {
  return input.handle.transaction(tx => standaloneSessionJobs(tx, true).next())
}

test("configured checkpoint retry catches up on cold open and replays the original encrypted receipt once", () =>
  fixture(async (input, reopen, root) => {
    const config = binding(input)
    const deadline = Date.now() + 60_000
    const retired = await scheduled(root, config, deadline)
    const original = await next(input)
    expect(original?.time).toBe(deadline)
    await expect(retired.cancel()).rejects.toThrow()
    const fresh = await reopen()
    let puts = 0
    let offline = false
    const archive: Capture["archive"] = {
      ...fresh.archive,
      async put(...args) {
        puts++
        await fresh.archive.put(...args)
        offline = true
        throw new Error("lost archive ACK")
      },
      async head(name) {
        if (offline) throw new Error("offline until reopen")
        return fresh.archive.head(name)
      },
    }
    let host: StandaloneSessionAdmission | undefined
    try {
      setSystemTime(deadline + 1)
      host = await open(root, { ...config, archive })
      expect(await host.startup).toBe(true)
      expect(puts).toBe(1)
      expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toBeUndefined()
      const retry = await next(fresh)
      if (!retry) throw new Error("Missing retry")
      expect(retry.payload.claimID).toBe(config.requestID)
      expect(retry.token).not.toBe(original?.token)
      expect(retry.time).toBeGreaterThanOrEqual(deadline + 30_000)
      await host.close()
      const reopened = await reopen()
      setSystemTime(retry.time)
      host = await open(root, { ...config, archive: { ...reopened.archive, async put() { puts++; unexpected() } } })
      expect(await host.startup).toBe(true)
      const control = host.checkpointRetry()
      const completed = await control.status()
      if (!completed?.receipt) throw new Error("Missing receipt")
      expect(completed.status).toBe("verified")
      expect(completed.attempts).toBe(2)
      expect(await control.schedule()).toEqual(completed)
      expect(await control.cancel()).toEqual(completed)
      expect(await host.wakeOnce()).toBe(false)
      expect(await next(reopened)).toBeUndefined()
      expect(puts).toBe(1)
      await verifyReceipt(reopened, completed.receipt)
    } finally { setSystemTime(); await host?.close() }
  }))

async function verifyReceipt(input: Capture, receipt: Receipt) {
  expect(await input.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(receipt)
  const stored = await input.archive.get(receipt.key)
  if (!stored) throw new Error("Missing ciphertext")
  const ciphertext = new Uint8Array(await new Response(stored.body).arrayBuffer())
  const snapshot = JSON.parse(new TextDecoder().decode(await decryptBytes(ciphertext, input.key)))
  await verifyWorkspaceSnapshot(snapshot, input.checkpoint)
}

async function checkAttempt(fresh: Capture, host: StandaloneSessionAdmission, attempt: number, at: number) {
  expect(await host.startup).toBe(true)
  const status = await host.checkpointRetry().status()
  if (!status) throw new Error("Missing retry status")
  expect(status.attempts).toBe(Math.min(3, attempt))
  const wake = await next(fresh)
  if (attempt < 4) {
    if (!wake) throw new Error("Missing next retry")
    expect(wake.time).toBeGreaterThanOrEqual(at + 30_000)
    return wake.time
  }
  expect(status.status).toBe("exhausted")
  expect(wake).toBeUndefined()
  expect(await host.checkpointRetry().schedule()).toEqual(status)
  return at
}

test("checkpoint retry caps three failed captures across reopen and preserves the previous checkpoint", () =>
  fixture(async (input, reopen, root) => {
    const prior = await writeStandaloneCheckpoint(input)
    const config = binding(input)
    let writes = 0
    const deadline = Date.now() + 60_000
    await scheduled(root, config, deadline)
    let at = deadline
    try {
      for (let attempt = 1; attempt <= 4; attempt++) {
        setSystemTime(at)
        const fresh = await reopen()
        const host = await open(root, { ...config, archive: { ...fresh.archive, async put() { writes++; throw new Error("offline") } } })
        try {
          at = await checkAttempt(fresh, host, attempt, at)
          expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toEqual(prior)
        }
        finally { await host.close() }
      }
      expect(writes).toBe(3)
    } finally { setSystemTime() }
  }))

test("checkpoint retry requires scoped bindings and cancellation survives startup", () =>
  fixture(async (input, reopen, root) => {
    const config = binding(input)
    const at = Date.now() + 60_000
    await scheduled(root, config, at)
    const wake = await next(input)
    const disabled = await open(root)
    try {
      expect(await disabled.startup).toBe(false)
      expect(() => disabled.checkpointRetry()).toThrow("unsupported")
      expect(await next(input)).toEqual(wake)
    } finally { await disabled.close() }
    await expect(open(root, { ...config, conversationID: "other" })).rejects.toThrow("binding")
    const host = await open(root, config)
    try {
      await host.startup
      expect((await host.checkpointRetry().cancel())?.status).toBe("cancelled")
    } finally { await host.close() }
    const fresh = await reopen()
    const cold = await open(root, { ...config, archive: fresh.archive })
    try {
      expect(await cold.startup).toBe(false)
      expect((await cold.checkpointRetry().schedule())?.status).toBe("cancelled")
      expect(await next(fresh)).toBeUndefined()
      expect(await fresh.handle.storage.get(CHECKPOINT_RECEIPT_KEY)).toBeUndefined()
    } finally { await cold.close() }
  }))

test.each(["payload", "binding", "epoch", "token"])("checkpoint retry refuses a changed %s before publication", fault =>
  fixture(async (input, _, root) => {
    const config = binding(input)
    const deadline = Date.now() + 60_000
    await scheduled(root, config, deadline)
    const wake = await next(input)
    const db = input.handle.storage
    if (fault === "payload") await db.put("sessionJob:checkpoint:retry", { ...wake, payload: { ...wake?.payload, extra: true } })
    if (fault === "token") await db.put("sessionJob:checkpoint:retry", { ...wake, token: crypto.randomUUID() })
    if (fault === "epoch") await db.put("conversationJobEpoch", 2)
    if (fault === "binding") {
      const owner = await db.get<object>(WORKSPACE_OWNERSHIP_BINDING_KEY)
      await db.put(WORKSPACE_OWNERSHIP_BINDING_KEY, { ...owner, operationID: "replaced" })
    }
    setSystemTime(deadline)
    const host = await open(root, config)
    try {
      if (fault === "epoch" || fault === "token") expect(await host.startup).toBe(false)
      else await expect(host.startup).rejects.toThrow()
      expect(await db.get(CHECKPOINT_RECEIPT_KEY)).toBeUndefined()
      expect(await db.get("sessionJob:checkpoint:retry")).toBeDefined()
    } finally { setSystemTime(); await host.close() }
  }))

test("configured checkpoint timer publishes without a client sweep and replays after SQLite reopen", () =>
  fixture(async (input, reopen, root) => {
    const config = binding(input)
    const uploaded = Promise.withResolvers<void>()
    let puts = 0
    const host = await open(root, { ...config, archive: {
      ...input.archive,
      async put(...args) {
        puts++
        await input.archive.put(...args)
        uploaded.resolve()
      },
    } })
    const watchdog = setTimeout(() => uploaded.reject(new Error("Checkpoint timer did not fire")), 5_000)
    try {
      await host.startup
      await host.checkpointRetry().schedule(Date.now() + 300)
      await uploaded.promise
      const row = await host.checkpointRetry().status()
      if (!row?.receipt) throw new Error("Missing original checkpoint")
      await host.close()
      const cold = await reopen()
      const replay = await open(root, { ...config, archive: cold.archive })
      try {
        await replay.startup
        expect(await replay.checkpointRetry().schedule()).toEqual(row)
        expect(await next(cold)).toBeUndefined()
        expect(puts).toBe(1)
        await verifyReceipt(cold, row.receipt)
      } finally { await replay.close() }
    } finally { clearTimeout(watchdog); await host.close() }
  }), 10_000)
