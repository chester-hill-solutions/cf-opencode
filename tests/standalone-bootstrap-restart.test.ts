import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  openStandaloneConversationStorage, provisionStandaloneConversationStorage, type StandaloneConversationStorage,
} from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { LEGACY_ALARM_MIGRATION_KEY, type LegacyAlarmMigration } from "../src/conversation/job-state"
import { prepareLifecycleJob } from "../src/conversation/lifecycle-handlers"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY, verifySessionOwner } from "../src/conversation/session-owner"

// #487 storage probe only. No supported bootstrap wake exists; keep the
// synthetic acknowledgement outside the sessionJob namespace.
const pending = "fixture:bootstrap-token"
const marker = { version: 1, scheduled: true, consumed: false, dueAt: 100 } as const
const wake = { kind: "legacy:bootstrap", time: 100, token: "original", payload: { epoch: 1, dueAt: 100, claimID: "original", reason: "legacy-alarm-bootstrap" } } as const

async function reopen<T>(directory: string, run: (db: StandaloneConversationStorage) => Promise<T>) {
  const db = await openStandaloneConversationStorage(directory, "sealed")
  try { return await run(db) } finally { await db.close() }
}

function attempt(db: StandaloneConversationStorage, interrupt?: "before-ack" | "retire") {
  let generation = 1
  const owner = generation
  return db.transaction(async tx => {
    if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) return false
    const epoch = await tx.get<number>("conversationJobEpoch")
    if (epoch === undefined || await tx.get("lifecycleJobsSealed") !== true) return false
    const decision = prepareLifecycleJob(wake, {
      now: 200, epoch, sealed: true, receipt: "new", currentToken: await tx.get<string>(pending),
      migration: await tx.get<LegacyAlarmMigration>(LEGACY_ALARM_MIGRATION_KEY),
    })
    if (decision.action !== "consume-only") return false
    await tx.put(LEGACY_ALARM_MIGRATION_KEY, decision.consumed)
    if (interrupt === "before-ack") throw new Error("interrupted before acknowledgement")
    if (!await tx.delete(pending)) throw new Error("missing acknowledgement target")
    if (interrupt === "retire") generation++
    return true
  }, () => generation === owner)
}

test("sealed bootstrap: marker and synthetic acknowledgement survive restart together or neither does", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sealed-bootstrap-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    await reopen(directory, async db => {
      await verifySessionOwner(db, true)
      await db.transaction(async tx => {
        await tx.put("conversationJobEpoch", 1)
        await tx.put("lifecycleJobsSealed", true)
        await tx.put(LEGACY_ALARM_MIGRATION_KEY, marker)
      })
      const jobs = standaloneSessionJobs({ ...db.storage, transaction: db.transaction })
      await expect(jobs.schedule(wake.kind, wake.time, wake.payload)).rejects.toThrow("Unsupported standalone session job")
    })

    // A scheduled migration marker is not a standalone delivery token.
    // Check the real queue and durable state before introducing the fixture.
    await reopen(directory, async db => {
      const before = await db.transaction(tx => tx.list())
      expect(before.get(LEGACY_ALARM_MIGRATION_KEY)).toEqual(marker)
      expect(before.has("sessionJob:legacy:bootstrap")).toBe(false)
      expect(await db.transaction(tx => standaloneSessionJobs(tx).pending())).toEqual([])
      // A caller crossing the untyped boundary cannot acknowledge the marker.
      const jobs = standaloneSessionJobs({ ...db.storage, transaction: db.transaction })
      // @ts-expect-error Bootstrap is not a supported standalone acknowledgement.
      await expect(jobs.acknowledge(wake.kind, wake.token)).rejects.toThrow("Unsupported standalone session job: legacy:bootstrap")
      expect(await attempt(db)).toBe(false)
      expect(await db.transaction(tx => tx.list())).toEqual(before)
      await db.storage.put(pending, wake.token)
    })

    for (const fault of ["before-ack", "retire"] as const) {
      await reopen(directory, async db => {
        await expect(attempt(db, fault)).rejects.toThrow(fault === "retire" ? "owner retired" : "interrupted before acknowledgement")
      })
      await reopen(directory, async db => {
        expect(await db.storage.get(LEGACY_ALARM_MIGRATION_KEY)).toEqual(marker)
        expect(await db.storage.get(pending)).toBe(wake.token)
      })
    }

    await reopen(directory, async db => {
      await db.storage.delete(pending)
      expect(await attempt(db)).toBe(false)
      await db.storage.put(pending, "replacement")
      expect(await attempt(db)).toBe(false)
      expect(await db.storage.get(pending)).toBe("replacement")
      await db.storage.put(pending, wake.token)
      await db.storage.put("conversationJobEpoch", 2)
      expect(await attempt(db)).toBe(false)
      await db.storage.put("conversationJobEpoch", 1)
      const results = await Promise.all([attempt(db), attempt(db)])
      expect(results.filter(Boolean)).toHaveLength(1)
    })
    await reopen(directory, async db => {
      expect(await attempt(db)).toBe(false)
      expect(await db.storage.get(pending)).toBeUndefined()
      expect(await db.storage.get(LEGACY_ALARM_MIGRATION_KEY)).toEqual({ ...marker, scheduled: false, consumed: true })
      expect(await db.storage.get("lifecycleJobsSealed")).toBe(true)
      expect((await db.transaction(tx => tx.list({ prefix: "sessionJob:" }))).size).toBe(0)
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
