import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import {
  conversationKeyPrefix, conversationScopeHash, discoverDueStandaloneConversationKeys, scanStandaloneWakeIndex,
  STANDALONE_WAKE_INDEX_MAX_ENTRIES, StandaloneWakeIndexOverflowError,
} from "../scripts/standalone-session-wake-index"
import {
  openStandaloneWorkspaceLedger, setStandaloneLedgerBarrierHooksForTests, StandaloneLedgerStaleGenerationError,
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

function indexKey(hash: string, kind: string): string {
  return "wakeIndex:" + hash + ":" + kind
}

test("malformed wake index keys and entries fail closed globally without mutation or leak", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-malformed-"))
  const key = "tenant:malformed"
  const hash = conversationScopeHash(key)
  const validIndexKey = indexKey(hash, "turn:observe")
  const malformedHash = "f".repeat(64)
  const malformedKey = indexKey(malformedHash, "turn:observe")
  let opened: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  let raw: Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, key)
    await verifySessionOwner(opened, true)
    await opened.transaction(tx => standaloneSessionJobs(tx).observe(100, { sessionID: "ses_malformed" }))
    expect(hash < malformedHash).toBe(true)
    raw = await openStandaloneWorkspaceLedger(directory)
    const entry = await raw.transaction(tx => tx.get<Record<string, unknown>>(validIndexKey))
    if (!entry) throw new Error("missing valid index entry")
    await raw.transaction(async tx => {
      await tx.put(validIndexKey, { ...entry, ownerNonce: "stale-owner" })
    })
    const variants: Array<{ name: string; key: string; value: unknown }> = [
      { name: "malformed key hash", key: "wakeIndex:short:turn:observe", value: entry },
      { name: "unsupported key kind", key: indexKey(malformedHash, "container:idle"), value: { ...entry, kind: "container:idle" } },
      { name: "non-object entry", key: malformedKey, value: "not-an-entry" },
      { name: "version mismatch", key: malformedKey, value: { ...entry, version: 2 } },
      { name: "kind mismatch", key: malformedKey, value: { ...entry, kind: "admission:retry" } },
      { name: "hash mismatch", key: malformedKey, value: { ...entry, conversationHash: "e".repeat(64) } },
      { name: "extra fields", key: malformedKey, value: { ...entry, extra: true } },
      { name: "invalid generation fence", key: malformedKey, value: { ...entry, generation: 0 } },
      { name: "invalid owner nonce", key: malformedKey, value: { ...entry, ownerNonce: "" } },
      { name: "invalid token", key: malformedKey, value: { ...entry, token: "not-a-token" } },
      { name: "invalid time", key: malformedKey, value: { ...entry, time: -1 } },
    ]
    for (const variant of variants) {
      await raw.transaction(tx => tx.put(variant.key, variant.value))
      const corrupted = await raw.transaction(tx => tx.list({ limit: 1000 }))
      for (const authorized of [[key], ["tenant:other"]]) {
        const scanError = await scanStandaloneWakeIndex({
          stateDirectory: directory, authorizedConversationKeys: authorized, now: 1_000,
        }).then(() => undefined, (error: unknown) => error)
        expect(scanError, variant.name).toBeInstanceOf(Error)
        expect((scanError as Error).message, variant.name).toMatch(/(?:Invalid|Unsupported) standalone wake index/)
        expect((scanError as Error).message, variant.name).not.toContain("tenant:")
        const discoverError = await discoverDueStandaloneConversationKeys({
          stateDirectory: directory, authorizedConversationKeys: authorized, now: 1_000,
        }).then(() => undefined, (error: unknown) => error)
        expect(discoverError, variant.name).toBeInstanceOf(Error)
        expect((discoverError as Error).message, variant.name).toMatch(/(?:Invalid|Unsupported) standalone wake index/)
      }
      const after = await raw.transaction(tx => tx.list({ limit: 1000 }))
      expect(after, variant.name).toEqual(corrupted)
      expect(after.get(validIndexKey), variant.name).toMatchObject({ ownerNonce: "stale-owner" })
      await raw.transaction(tx => tx.delete(variant.key))
    }
  } finally {
    await raw?.close()
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("reconciliation removes token/time mismatches and refreshes a stale owner nonce at the same generation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-reconcile-"))
  let tokenHolder: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  let timeHolder: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  let nonceHolder: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    const seed = async (key: string) => {
      const opened = await openStandaloneConversationStorage(directory, key)
      await verifySessionOwner(opened, true)
      await opened.transaction(tx => standaloneSessionJobs(tx).observe(100, { sessionID: "ses_" + key, reservationID: "op-" + key }))
      return opened
    }
    tokenHolder = await seed("tenant:token-mismatch")
    timeHolder = await seed("tenant:time-mismatch")
    nonceHolder = await seed("tenant:nonce-refresh")
    const raw = await openStandaloneWorkspaceLedger(directory)
    try {
      const wakeKeys = [
        conversationKeyPrefix(conversationScopeHash("tenant:token-mismatch")) + "sessionJob:turn:observe",
        conversationKeyPrefix(conversationScopeHash("tenant:time-mismatch")) + "sessionJob:turn:observe",
      ]
      const nonceIndexKey = indexKey(conversationScopeHash("tenant:nonce-refresh"), "turn:observe")
      await raw.transaction(async tx => {
        const tokenWake = await tx.get<Record<string, unknown>>(wakeKeys[0] ?? "")
        const timeWake = await tx.get<Record<string, unknown>>(wakeKeys[1] ?? "")
        if (!tokenWake || !timeWake) throw new Error("missing reconciliation wakes")
        await tx.put(wakeKeys[0] ?? "", { ...tokenWake, token: crypto.randomUUID() })
        await tx.put(wakeKeys[1] ?? "", { ...timeWake, time: Number(timeWake.time) + 1 })
        const nonceEntry = await tx.get<Record<string, unknown>>(nonceIndexKey)
        if (!nonceEntry) throw new Error("missing nonce index row")
        await tx.put(nonceIndexKey, { ...nonceEntry, ownerNonce: "stale-owner" })
      })
      const mismatched = await scanStandaloneWakeIndex({
        stateDirectory: directory, authorizedConversationKeys: ["tenant:token-mismatch", "tenant:time-mismatch"], now: 1_000,
      })
      expect(mismatched.removed).toBe(2)
      expect(mismatched.entries).toEqual([])
      expect(mismatched.due).toEqual([])
      const modifiedToken = await raw.transaction(tx => tx.get<Record<string, unknown>>(wakeKeys[0] ?? ""))
      const modifiedTime = await raw.transaction(tx => tx.get<Record<string, unknown>>(wakeKeys[1] ?? ""))
      expect(modifiedToken?.token).toBeString()
      expect(modifiedTime?.time).toBe(101)
      expect(await raw.transaction(tx => tx.get(indexKey(conversationScopeHash("tenant:token-mismatch"), "turn:observe"))))
        .toBeUndefined()
      const refreshed = await scanStandaloneWakeIndex({
        stateDirectory: directory, authorizedConversationKeys: ["tenant:nonce-refresh"], now: 1_000,
      })
      expect(refreshed.refreshed).toBe(1)
      expect(refreshed.due).toHaveLength(1)
      expect(refreshed.due[0]).toMatchObject({
        generation: nonceHolder.fence.generation, ownerNonce: nonceHolder.fence.ownerNonce,
      })
      expect(refreshed.due[0]?.ownerNonce).not.toBe("stale-owner")
    } finally {
      await raw.close()
    }
  } finally {
    await nonceHolder?.close()
    await timeHolder?.close()
    await tokenHolder?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("wake publication, acknowledgement and token-checked cancellation update the index atomically", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-atomic-"))
  const key = "tenant:atomic"
  let opened: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  let raw: Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, key)
    await verifySessionOwner(opened, true)
    raw = await openStandaloneWorkspaceLedger(directory)
    const indexKeyTurn = indexKey(conversationScopeHash(key), "turn:observe")
    const indexKeyAdmission = indexKey(conversationScopeHash(key), "admission:retry")
    const payload = { sessionID: "ses_atomic", reservationID: "operation-atomic" }
    await opened.transaction(tx => standaloneSessionJobs(tx).observe(100, payload))
    const first = await opened.transaction(tx => standaloneSessionJobs(tx).next())
    if (!first) throw new Error("missing first wake")
    expect(await raw.transaction(tx => tx.get(indexKeyTurn))).toMatchObject({ token: first.token, time: 100 })
    await opened.transaction(tx => standaloneSessionJobs(tx).observe(200, payload))
    const second = await opened.transaction(tx => standaloneSessionJobs(tx).next())
    if (!second) throw new Error("missing replacement wake")
    expect(second.token).not.toBe(first.token)
    expect(await raw.transaction(tx => tx.get(indexKeyTurn))).toMatchObject({ token: second.token, time: 200 })
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).acknowledge(second.kind, first.token))).toBe(false)
    expect(await raw.transaction(tx => tx.get(indexKeyTurn))).toMatchObject({ token: second.token, time: 200 })

    setStandaloneLedgerBarrierHooksForTests({
      beforeCommit: context => {
        if (context.phase === "transaction") throw new Error("injected acknowledgement rollback")
      },
    })
    try {
      await expect(opened.transaction(tx => standaloneSessionJobs(tx).acknowledge(second.kind, second.token)))
        .rejects.toThrow("injected acknowledgement rollback")
    } finally {
      setStandaloneLedgerBarrierHooksForTests(undefined)
    }
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).next())).toEqual(second)
    expect(await raw.transaction(tx => tx.get(indexKeyTurn))).toMatchObject({ token: second.token, time: 200 })

    await opened.transaction(tx => standaloneSessionJobs(tx).schedule("admission:retry", 300, { queueID: "queue-atomic" }))
    const admission = (await opened.transaction(tx => standaloneSessionJobs(tx).pending()))
      .find(wake => wake.kind === "admission:retry")
    if (!admission) throw new Error("missing admission wake")
    expect(await raw.transaction(tx => tx.get(indexKeyAdmission))).toMatchObject({ token: admission.token, time: 300 })
    await opened.transaction(tx => standaloneSessionJobs(tx).cancelQueuedAdmission(crypto.randomUUID()))
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).pending())).toContainEqual(admission)
    expect(await raw.transaction(tx => tx.get(indexKeyAdmission))).toMatchObject({ token: admission.token, time: 300 })
    await opened.transaction(tx => standaloneSessionJobs(tx).cancelQueuedAdmission(admission.token))
    expect((await opened.transaction(tx => standaloneSessionJobs(tx).pending())).some(wake => wake.kind === "admission:retry"))
      .toBe(false)
    expect(await raw.transaction(tx => tx.get(indexKeyAdmission))).toBeUndefined()
    expect(await raw.transaction(tx => tx.get(indexKeyTurn))).toMatchObject({ token: second.token, time: 200 })

    expect(await opened.transaction(tx => standaloneSessionJobs(tx).acknowledge(second.kind, second.token))).toBe(true)
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).next())).toBeUndefined()
    expect(await raw.transaction(tx => tx.get(indexKeyTurn))).toBeUndefined()
  } finally {
    setStandaloneLedgerBarrierHooksForTests(undefined)
    await raw?.close()
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
