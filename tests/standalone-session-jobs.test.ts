import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { ConversationStore } from "../src/state"

test("standalone admission wake commits with state, survives reopen and fences a late acknowledgement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-wake-"))
  let opened
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const deadline = Date.now() + 60_000
    const owner = { sessionID: "session", reservationID: "first" }
    await expect(opened.transaction(async tx => {
      await new ConversationStore(tx).patch({ sessionID: owner.sessionID })
      await standaloneSessionJobs(tx).observe(deadline, owner)
      throw new Error("wake publication interrupted")
    })).rejects.toThrow("wake publication interrupted")
    expect((await new ConversationStore(opened.storage).get()).sessionID).toBeUndefined()
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).next())).toBeUndefined()
    await opened.transaction(async tx => {
      await new ConversationStore(tx).patch({ sessionID: owner.sessionID })
      await standaloneSessionJobs(tx).observe(deadline, owner)
    })
    await opened.close()
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction })
    expect((await new ConversationStore(opened.storage).get()).sessionID).toBe(owner.sessionID)
    const first = await jobs.next()
    if (!first) throw new Error("committed wake missing")
    expect(first).toMatchObject({ kind: "turn:observe", time: deadline, payload: { ...owner, dueAt: deadline } })
    await Promise.all([jobs.observe(deadline + 5000, owner), jobs.observe(deadline + 1000, owner)])
    expect((await jobs.next())?.time).toBe(deadline)
    expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)
    await jobs.observe(deadline + 5000, { ...owner, reservationID: "next" })
    const next = await jobs.next()
    if (!next) throw new Error("replacement wake missing")
    expect(next).toMatchObject({ time: deadline + 5000, payload: { reservationID: "next" } })
    expect(await jobs.acknowledge(next.kind, next.token)).toBe(true)
    expect(await jobs.next()).toBeUndefined()
    await expect(jobs.schedule("container:idle", 0)).rejects.toThrow("Unsupported standalone session job")
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
