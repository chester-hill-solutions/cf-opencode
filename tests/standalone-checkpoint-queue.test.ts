import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { discoverDueStandaloneConversationKeys } from "../scripts/standalone-session-wake-index"
import { conversationKey } from "../src/tenancy"

const operation = "550e8400-e29b-41d4-a716-446655440000"

test("checkpoint retry is opt-in, strict, indexed and token-acknowledged without coalescing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "checkpoint-queue-"))
  const key = conversationKey({ tenantID: "checkpoint", agentID: "default" }, "local")
  let opened: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, key)
    const storage = { ...opened.storage, transaction: opened.transaction }
    const dueAt = Date.now() + 60_000
    const payload = { epoch: 1, claimID: operation, dueAt }
    await expect(standaloneSessionJobs(storage).schedule("checkpoint:retry", dueAt, payload))
      .rejects.toThrow("Unsupported standalone session job")
    const jobs = standaloneSessionJobs(storage, ["checkpoint:retry"])
    for (const invalid of [
      { ...payload, extra: true }, { ...payload, epoch: 0 }, { ...payload, epoch: 1.5 },
      { ...payload, claimID: "not-uuid" }, { ...payload, dueAt: dueAt + 1 },
      { epoch: 1, claimID: operation },
    ]) {
      await expect(jobs.schedule("checkpoint:retry", dueAt, invalid)).rejects.toThrow("Invalid standalone session job payload")
    }
    expect(await opened.transaction(tx => tx.list({ prefix: "sessionJob:" }))).toEqual(new Map())

    await jobs.schedule("checkpoint:retry", dueAt, payload)
    const first = await jobs.next()
    if (first?.kind !== "checkpoint:retry") throw new Error("checkpoint wake missing")
    const secondAt = dueAt + 5_000
    await jobs.schedule("checkpoint:retry", secondAt, { epoch: 2, claimID: crypto.randomUUID(), dueAt: secondAt })
    const second = await jobs.next()
    if (!second) throw new Error("replacement checkpoint wake missing")
    expect(second?.time).toBe(secondAt)
    expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)
    expect(await jobs.acknowledge(second.kind, "invalid-token")).toBe(false)
    expect(await jobs.acknowledge(second.kind, second.token)).toBe(true)

    await jobs.schedule("checkpoint:retry", dueAt, payload)
    const found = await discoverDueStandaloneConversationKeys({
      stateDirectory: directory, authorizedConversationKeys: [key], now: dueAt,
    })
    expect(found).toContainEqual({ conversationKey: key, kind: "checkpoint:retry", dueAt })
    expect(await discoverDueStandaloneConversationKeys({
      stateDirectory: directory, authorizedConversationKeys: ["other"], now: dueAt,
    })).toEqual([])
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("configured reader rejects a malformed persisted checkpoint before acknowledging", async () => {
  const directory = await mkdtemp(join(tmpdir(), "checkpoint-corrupt-"))
  let opened: Awaited<ReturnType<typeof openStandaloneConversationStorage>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "checkpoint-corrupt")
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction }, ["checkpoint:retry"])
    const at = Date.now() + 60_000
    await opened.storage.put("sessionJob:checkpoint:retry", {
      version: 1, kind: "checkpoint:retry", fn: "checkpointRetry", token: crypto.randomUUID(), time: at,
      payload: { epoch: 1, claimID: operation, dueAt: at, reason: "forbidden" },
    })
    await expect(jobs.pending()).rejects.toThrow("Invalid standalone session job payload")
    await expect(jobs.acknowledge("checkpoint:retry", operation)).rejects.toThrow("Invalid standalone session job payload")
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
