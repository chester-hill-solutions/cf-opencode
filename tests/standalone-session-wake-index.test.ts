import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import {
  conversationScopeHash, discoverDueStandaloneConversationKeys, scanStandaloneWakeIndex,
  STANDALONE_WAKE_INDEX_MAX_ENTRIES, StandaloneWakeIndexOverflowError,
} from "../scripts/standalone-session-wake-index"
import {
  openStandaloneWorkspaceLedger, StandaloneLedgerStaleGenerationError,
} from "../scripts/standalone-workspace-ledger"
import { verifySessionOwner } from "../src/conversation/session-owner"
import { ConversationStore } from "../src/state"

const conversationID = "restart-fixture"
const start = Date.parse("2026-12-16T12:00:00Z")

async function runCommitFixture(directory: string) {
  const fixture = join(import.meta.dir, "../bench/hybrid/standalone/standalone-session-jobs.fixture.ts")
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", fixture, "commit", directory, String(start)], {
    env: {}, stderr: "inherit", stdout: "pipe",
  })
  const timeout = setTimeout(() => child.kill("SIGTERM"), 5000)
  try {
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
  } finally {
    clearTimeout(timeout)
  }
}

test("durable due-key index discovers authorized due keys without traffic and hides unregistered hashes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-discovery-"))
  const now = 100_000
  const seedWake = async (key: string, time: number) => {
    const opened = await openStandaloneConversationStorage(directory, key)
    try {
      await verifySessionOwner(opened, true)
      await opened.transaction(tx => standaloneSessionJobs(tx).observe(time, {
        sessionID: "ses_" + key, reservationID: "op-" + key,
      }))
    } finally {
      await opened.close()
    }
  }
  try {
    await provisionStandaloneConversationStorage(directory)
    await seedWake("tenant:due", now - 1_000)
    await seedWake("tenant:future", now + 60_000)
    await seedWake("tenant:unregistered-secret", now - 500)
    const authorized = ["tenant:due", "tenant:future"]
    const scan = await scanStandaloneWakeIndex({ stateDirectory: directory, authorizedConversationKeys: authorized, now })
    expect(scan.removed).toBe(0)
    expect(scan.refreshed).toBe(2)
    expect(scan.entries).toHaveLength(2)
    expect(scan.due.map(entry => entry.conversationHash)).toEqual([conversationScopeHash("tenant:due")])
    expect(JSON.stringify(scan)).not.toContain("tenant:")
    expect(await discoverDueStandaloneConversationKeys({ stateDirectory: directory, authorizedConversationKeys: authorized, now }))
      .toEqual([{ conversationKey: "tenant:due", kind: "turn:observe", dueAt: now - 1_000 }])
    expect(await discoverDueStandaloneConversationKeys({ stateDirectory: directory, authorizedConversationKeys: [], now }))
      .toEqual([])
    const raw = await openStandaloneWorkspaceLedger(directory)
    try {
      const keys = [...(await raw.transaction(tx => tx.list({ prefix: "wakeIndex:", limit: 10 }))).keys()]
      expect(keys).toHaveLength(3)
      for (const key of keys) expect(key).not.toContain("tenant:")
    } finally {
      await raw.close()
    }
    const secret = await openStandaloneConversationStorage(directory, "tenant:unregistered-secret")
    try {
      const wake = await secret.transaction(tx => standaloneSessionJobs(tx).next())
      expect(wake).toMatchObject({ kind: "turn:observe", time: now - 500 })
      if (!wake) throw new Error("missing unregistered wake")
      expect(await secret.transaction(tx => standaloneSessionJobs(tx).acknowledge(wake.kind, wake.token))).toBe(true)
    } finally {
      await secret.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("wake index capacity refuses new keys atomically while updates at capacity stay allowed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-capacity-"))
  let opened: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "capacity-real")
    await verifySessionOwner(opened, true)
    await opened.transaction(tx => standaloneSessionJobs(tx).observe(100, { sessionID: "ses_real" }))
    const raw = await openStandaloneWorkspaceLedger(directory)
    try {
      await raw.transaction(async tx => {
        for (let index = 1; index < STANDALONE_WAKE_INDEX_MAX_ENTRIES; index++) {
          const hash = createHash("sha256").update("filler-" + index).digest("hex")
          await tx.put("wakeIndex:" + hash + ":turn:observe", { filler: index })
        }
      })
    } finally {
      await raw.close()
    }
    await opened.transaction(tx => standaloneSessionJobs(tx).observe(200, { sessionID: "ses_real" }))
    const rawCheck = await openStandaloneWorkspaceLedger(directory)
    try {
      expect((await rawCheck.transaction(tx => tx.list({ prefix: "wakeIndex:", limit: 300 }))).size)
        .toBe(STANDALONE_WAKE_INDEX_MAX_ENTRIES)
    } finally {
      await rawCheck.close()
    }
    const overflow = await openStandaloneConversationStorage(directory, "capacity-overflow")
    try {
      await verifySessionOwner(overflow, true)
      const failure = await overflow.transaction(async tx => {
        await new ConversationStore(tx).patch({ sessionID: "must-roll-back" })
        await standaloneSessionJobs(tx).observe(100, { sessionID: "must-roll-back", reservationID: "overflow" })
      }).then(() => undefined, (error: unknown) => error)
      expect(failure).toBeInstanceOf(StandaloneWakeIndexOverflowError)
      expect((failure as StandaloneWakeIndexOverflowError).code).toBe("STANDALONE_WAKE_INDEX_OVERFLOW")
      expect((await new ConversationStore(overflow.storage).get()).sessionID).toBeUndefined()
      expect(await overflow.transaction(tx => standaloneSessionJobs(tx).next())).toBeUndefined()
    } finally {
      await overflow.close()
    }
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("stale generation acknowledgements are refused, current scans refresh the fence and stale rows clean up", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-fence-"))
  let current: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    const first = await openStandaloneConversationStorage(directory, "tenant:generation")
    const firstFence = first.fence
    await verifySessionOwner(first, true)
    await first.transaction(tx => standaloneSessionJobs(tx).observe(500, { sessionID: "ses_gen", reservationID: "op-gen" }))
    const wake = await first.transaction(tx => standaloneSessionJobs(tx).next())
    if (!wake) throw new Error("missing generation wake")
    await first.close()
    current = await openStandaloneConversationStorage(directory, "tenant:generation")
    expect(current.fence.generation).toBe(firstFence.generation + 1)
    expect(await current.transaction(tx => standaloneSessionJobs(tx).next())).toEqual(wake)
    const stale = await current.transaction(
      tx => standaloneSessionJobs(tx).acknowledge(wake.kind, wake.token), undefined, firstFence,
    ).then(() => undefined, (error: unknown) => error)
    expect(stale).toBeInstanceOf(StandaloneLedgerStaleGenerationError)
    expect((stale as StandaloneLedgerStaleGenerationError).code).toBe("STANDALONE_LEDGER_STALE_GENERATION")
    expect(await current.transaction(tx => standaloneSessionJobs(tx).next())).toEqual(wake)
    const authorized = ["tenant:generation"]
    const refreshed = await scanStandaloneWakeIndex({ stateDirectory: directory, authorizedConversationKeys: authorized, now: 1_000 })
    expect(refreshed.refreshed).toBe(1)
    expect(refreshed.due[0]).toMatchObject({
      token: wake.token, generation: current.fence.generation, ownerNonce: current.fence.ownerNonce,
    })
    await current.transaction(tx => standaloneSessionJobs(tx).observe(2_000, wake.payload))
    const replacement = await current.transaction(tx => standaloneSessionJobs(tx).next())
    if (!replacement) throw new Error("missing replacement wake")
    expect(replacement.token).not.toBe(wake.token)
    expect(await current.transaction(tx => standaloneSessionJobs(tx).acknowledge(wake.kind, wake.token))).toBe(false)
    expect(await current.transaction(tx => standaloneSessionJobs(tx).next())).toEqual(replacement)
    const handler = current
    await handler.storage.delete("sessionJob:turn:observe")
    const cleaned = await scanStandaloneWakeIndex({ stateDirectory: directory, authorizedConversationKeys: authorized, now: 3_000 })
    expect(cleaned.removed).toBe(1)
    expect(cleaned.entries).toEqual([])
    expect(await scanStandaloneWakeIndex({ stateDirectory: directory, authorizedConversationKeys: authorized, now: 4_000 }))
      .toMatchObject({ entries: [], due: [], removed: 0, refreshed: 0 })
  } finally {
    await current?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("the due index survives SIGKILL after commit and finds only the authorized key without opening it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-kill-"))
  try {
    await runCommitFixture(directory)
    expect(await discoverDueStandaloneConversationKeys({
      stateDirectory: directory, authorizedConversationKeys: [conversationID], now: start + 1,
    })).toEqual([{ conversationKey: conversationID, kind: "admission:retry", dueAt: start }])
    expect(await discoverDueStandaloneConversationKeys({
      stateDirectory: directory, authorizedConversationKeys: ["unregistered"], now: start + 1,
    })).toEqual([])
    expect(await Bun.file(join(directory, "accepted")).exists()).toBe(false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

