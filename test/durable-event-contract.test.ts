import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { DurableLogUnreplayable } from "../src/conversation/usage"

type UsageLedgerClientPort = {
  withClient<T>(fn: (client: {
    experimental: { session: { log(options: { sessionID: string; after: number; follow: false }): AsyncIterable<unknown> } }
  }) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
}

function row(seq: number, type: string, data: Record<string, unknown> = {}) {
  return {
    id: "evt_" + seq,
    created: Date.now(),
    type,
    durable: { aggregateID: "ses_1", seq, version: 1 },
    data: { sessionID: "ses_1", ...data },
  }
}

const started = () => row(1, "session.execution.started")
const step = () => row(2, "session.step.ended", { assistantMessageID: "a1", cost: 0, tokens: { input: 0, output: 0 } })
const sync = (seq: number) => ({ type: "log.synced", aggregateID: "ses_1", seq })

async function replay(name: string, rows: unknown[], state: Record<string, unknown> = { sessionID: "ses_1", seen: [], pending: {} }) {
  const stub = env.CONVERSATION.getByName("C1:" + name)
  return runInDurableObject(stub, async (instance, storage) => {
    await storage.storage.put("state", state)
    const target = instance as unknown as {
      withClient: UsageLedgerClientPort["withClient"]
      usage: { refresh(sessionID: string): Promise<void> }
    }
    target.withClient = async (fn) => fn({
      experimental: { session: { log: async function* () { yield* rows } } },
    })
    const failure = await target.usage.refresh("ses_1").then(() => undefined, (error: unknown) => error)
    return {
      failure,
      saved: await storage.storage.get<{
        usageCursor?: { sessionID: string; seq: number }
        usageError?: string
        usageExecution?: { startedSeq: number; terminalSeq: number; terminalOutcome?: string }
      }>("state"),
    }
  })
}

describe("product durable log contract", () => {
  it("rejects an unsupported durable version before acknowledging the cursor", async () => {
    const future = row(2, "session.step.ended", { assistantMessageID: "a1", cost: 0, tokens: { input: 0, output: 0 } })
    future.durable.version = 3
    const result = await replay("contract-future-version", [started(), future, sync(2)])
    expect(result.failure).toBeInstanceOf(DurableLogUnreplayable)
    expect((result.failure as Error).message).toContain("unsupported durable version")
    expect(result.saved?.usageCursor).toBeUndefined()
    expect(result.saved?.usageError).toContain("unsupported durable version")
  })

  it("accepts reserved fork, import and migration sequence gaps", async () => {
    // Forked session: only session.forked at seq 0 is excluded after=0 and the
    // marker carries the copied sequence cursor.
    const fork = await replay("contract-fork-marker", [sync(7)])
    expect(fork.failure).toBeUndefined()
    expect(fork.saved?.usageCursor).toEqual({ sessionID: "ses_1", seq: 7 })

    // Imported/migrated log: first durable event starts beyond sequence one,
    // later events have reserved gaps, and the marker can be ahead of them.
    const imported = await replay("contract-import-gap", [
      row(5, "session.execution.started"),
      row(9, "session.step.ended", { assistantMessageID: "a1", cost: 0, tokens: { input: 0, output: 0 } }),
      sync(12),
    ])
    expect(imported.failure).toBeUndefined()
    expect(imported.saved?.usageCursor).toEqual({ sessionID: "ses_1", seq: 12 })
    expect(imported.saved?.usageExecution).toMatchObject({ startedSeq: 5, terminalSeq: 0, latestStepSeq: 9 })

    const v2Fork = row(1, "session.forked")
    v2Fork.durable.version = 2
    const v2Deleted = row(2, "session.deleted")
    v2Deleted.durable.version = 2
    const deleted = await replay("contract-v2-types", [v2Fork, v2Deleted, sync(2)])
    expect(deleted.failure).toBeUndefined()
    expect(deleted.saved?.usageCursor).toEqual({ sessionID: "ses_1", seq: 2 })
  })

  it("rejects duplicate or non-increasing rows and rows after log.synced", async () => {
    const duplicate = await replay("contract-duplicate-seq", [
      started(), row(2, "session.step.ended", { assistantMessageID: "a1", cost: 0, tokens: { input: 0, output: 0 } }),
      { ...row(2, "session.step.ended", { assistantMessageID: "a1", cost: 0, tokens: { input: 0, output: 0 } }), id: "evt_dup" }, sync(2),
    ])
    expect(duplicate.failure).toBeInstanceOf(DurableLogUnreplayable)
    expect((duplicate.failure as Error).message).toContain("out of order or duplicate")
    expect(duplicate.saved?.usageCursor).toBeUndefined()
    const ordered = await replay("contract-after-sync", [started(), sync(1), step()])
    expect(ordered.failure).toBeInstanceOf(DurableLogUnreplayable)
    expect((ordered.failure as Error).message).toContain("rows after log.synced")
    expect(ordered.saved?.usageCursor).toBeUndefined()
  })

  it("rejects a terminal-only suffix without a stored start and accepts one with a stored start", async () => {
    const orphan = await replay("contract-terminal-only", [
      row(3, "session.execution.succeeded"), sync(3),
    ], {
      sessionID: "ses_1",
      usageCursor: { sessionID: "ses_1", seq: 2 },
      usageExecution: { sessionID: "ses_1", startedSeq: 0, terminalSeq: 0, latestStepSeq: 0 },
      seen: [], pending: {},
    })
    expect(orphan.failure).toBeInstanceOf(DurableLogUnreplayable)
    expect((orphan.failure as Error).message).toContain("terminal has no preceding start")
    expect(orphan.saved?.usageCursor).toEqual({ sessionID: "ses_1", seq: 2 })

    const suffix = await replay("contract-terminal-suffix", [
      row(3, "session.execution.succeeded"), sync(3),
    ], {
      sessionID: "ses_1",
      usageCursor: { sessionID: "ses_1", seq: 2 },
      usageExecution: { sessionID: "ses_1", startedSeq: 1, terminalSeq: 0, latestStepSeq: 2 },
      seen: [], pending: {},
    })
    expect(suffix.failure).toBeUndefined()
    expect(suffix.saved?.usageCursor).toEqual({ sessionID: "ses_1", seq: 3 })
    expect(suffix.saved?.usageExecution).toMatchObject({ startedSeq: 1, terminalSeq: 3, terminalOutcome: "succeeded" })
  })

  it("keeps a non-user interruption as a terminal fence without claiming a user stop", async () => {
    const result = await replay("contract-shutdown", [
      started(), step(), row(3, "session.execution.interrupted", { reason: "shutdown" }), sync(3),
    ])
    expect(result.failure).toBeUndefined()
    expect(result.saved?.usageExecution).toMatchObject({ startedSeq: 1, terminalSeq: 3 })
    expect(result.saved?.usageExecution?.terminalOutcome).toBeUndefined()

    const user = await replay("contract-user-stop", [
      started(), step(), row(3, "session.execution.interrupted", { reason: "user" }), sync(3),
    ])
    expect(user.failure).toBeUndefined()
    expect(user.saved?.usageExecution).toMatchObject({ terminalSeq: 3, terminalOutcome: "interrupted" })
  })

  it("accepts upstream restart exhaustion after a shutdown-interrupted terminal", async () => {
    const result = await replay("contract-restart-exhausted", [
      started(),
      row(2, "session.execution.interrupted", { reason: "shutdown" }),
      row(3, "session.execution.failed", { error: { message: "RESUME_EXHAUSTED" } }),
      sync(3),
    ])
    expect(result.failure).toBeUndefined()
    expect(result.saved?.usageExecution).toMatchObject({
      startedSeq: 1, terminalSeq: 3, terminalOutcome: "failed",
    })
  })

  it("rejects malformed stored execution fences before terminal proof", async () => {
    const result = await replay("contract-bad-fence", [
      row(3, "session.execution.succeeded"), sync(3),
    ], {
      sessionID: "ses_1",
      usageCursor: { sessionID: "ses_1", seq: 2 },
      usageExecution: { sessionID: "ses_1", startedSeq: Number.NaN, terminalSeq: 0, latestStepSeq: 2 },
      seen: [], pending: {},
    })
    expect(result.failure).toBeInstanceOf(DurableLogUnreplayable)
    expect((result.failure as Error).message).toContain("start fence is unreadable")
    expect(result.saved?.usageCursor).toEqual({ sessionID: "ses_1", seq: 2 })
  })
})
