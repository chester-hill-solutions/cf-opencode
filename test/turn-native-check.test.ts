import { describe, expect, it } from "vitest"
import { TurnNativeChecks, type EmbeddedNativeChecks } from "../src/conversation/turn-native-check"
import type { ConversationWorkspaceChecks, WorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import { ConversationWorkspaceCheckDispatcher } from "../src/conversation/workspace-check-dispatcher"
import type { ConversationStore } from "../src/state"
import { parseWorkspaceCheckExecution, type WorkspaceCheckExecution } from "../src/workspace-check-dispatch"
import type { WorkspaceCheckRequest } from "../src/workspace-check"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"

const id = () => crypto.randomUUID()

function fixture(options: { binding?: WorkspaceRepositoryReceipt; receiptBinding?: WorkspaceRepositoryReceipt; cleanupConfirmed?: boolean; exitCode?: number | null; queueFirstPublication?: boolean; beforePublication?: () => void } = {}) {
  const binding = options.binding ?? repository()
  const requestID = id(), operationID = id(), revisionID = id(), sessionID = "ses_native_check_fixture"
  const owner = { turnID: `turn_${id()}`, sessionID, operationID, revisionID }
  const request: WorkspaceCheckRequest = { requestID, expectedBindingID: binding.bindingID, commitOID: "a".repeat(40),
    argv: ["bun", "test"], imageID: `sha256:${"1".repeat(64)}`, timeoutMs: 1000 }
  const receipt = { schemaVersion: 1 as const, mode: "committed_only" as const, provenance: "local_operator" as const, request,
    binding: options.receiptBinding ?? binding,
    treeOID: "b".repeat(40), sourceSHA256: "c".repeat(64), platform: "linux/amd64", startedAt: 100, finishedAt: 200,
    outcome: "passed" as const, exitCode: options.exitCode === undefined ? 0 : options.exitCode, cleanupConfirmed: options.cleanupConfirmed ?? true, freshness: { before: "matched" as const, after: "matched" as const },
    worktreeChanges: "unverified" as const, baselineChecks: "not_run" as const, testOrConfigChanges: "not_evaluated" as const,
    logs: { stdout: log(), stderr: log() } }
  const execution: WorkspaceCheckExecution = { schemaVersion: 1, requestID, status: "completed", queuedAt: 50, target: null,
    attempt: { attemptID: id(), collectorID: id(), claimRequestID: id(), claimedAt: 75 }, receipt, completedAt: 210,
    completionSHA256: "d".repeat(64), cleanupReconciledAt: null, logs: { key: "logs", sha256: "e".repeat(64) },
    notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 } }
  let locked = false
  const published: unknown[] = [], checks = { bindings: [] as unknown[] }
  const host: EmbeddedNativeChecks = {
    source: { async snapshot() { throw new Error("not used") }, async head() { throw new Error("not used") } },
    async publish(value) {
      expect(locked).toBe(true)
      published.push(value)
      if (options.queueFirstPublication && published.length === 1) return { status: "publication_queued", candidateRevision: value.requestID }
      return { status: "committed", revisionID: value.requestID }
    },
    connect() {},
  }
  const port = new TurnNativeChecks({
    store: {} as ConversationStore,
    checks: {
      async turnOwner() { return owner },
      async assertTurnOwner(_owner: WorkspaceCheckTurnOwner, expected?: WorkspaceRepositoryReceipt) {
        checks.bindings.push(expected)
        if (expected && JSON.stringify(expected) !== JSON.stringify(binding)) throw new Error("binding changed")
      },
    } as unknown as ConversationWorkspaceChecks,
    dispatcher: { async get() { return execution } } as unknown as ConversationWorkspaceCheckDispatcher,
    host,
    grants: {
      async command() { return request.argv },
      async assertPublication() { options.beforePublication?.() },
    },
    config: () => ({ imageID: request.imageID, timeoutMs: request.timeoutMs }),
    async admission(operation) {
      locked = true
      try { return await operation() } finally { locked = false }
    },
  })
  return { port, owner, receipt, published, checks, lock: () => locked }
}

function repository(): WorkspaceRepositoryReceipt {
  return { schemaVersion: 1, repository: "https://example.invalid/repo", baseBranch: "main", workingBranch: "task/check",
    bindingID: id(), status: "bound", baseCommit: "a".repeat(40) }
}

function log() { return { sha256: "0".repeat(64), bytes: 0, capturedBytes: 0, truncated: false } }

describe("turn scoped native check publication", () => {
  it("does not publish a receipt with unconfirmed cleanup", async () => {
    const value = fixture({ cleanupConfirmed: false })
    const result = await value.port.observe(value.receipt.request.requestID, value.owner.sessionID)
    expect(result).toMatchObject({ status: "unknown" })
    expect(value.published).toEqual([])
  })

  it("does not publish a purported pass without an exact zero exit", async () => {
    const value = fixture({ exitCode: null })
    const result = await value.port.observe(value.receipt.request.requestID, value.owner.sessionID)
    expect(result).toMatchObject({ status: "unknown" })
    expect(value.published).toEqual([])
  })

  it("rejects a foreign receipt binding", async () => {
    const value = fixture({ receiptBinding: repository() })
    await expect(value.port.observe(value.receipt.request.requestID, value.owner.sessionID)).rejects.toThrow("binding changed")
    expect(value.published).toEqual([])
  })

  it("reports the finished check while its publication waits and reuses the same receipt when the writer releases", async () => {
    const { port, owner, receipt, published } = fixture({ queueFirstPublication: true })
    const { requestID } = receipt.request
    expect(await port.wait(requestID, owner.sessionID)).toMatchObject({ requestID, status: "publication_queued", nativeOutcome: "passed" })
    expect(await port.wait(requestID, owner.sessionID)).toMatchObject({ requestID, status: "published", publishedRevision: requestID })
    expect(published[1]).toEqual(published[0])
  })

  it("publishes a valid receipt while the grant lock is held", async () => {
    const value = fixture()
    const result = await value.port.observe(value.receipt.request.requestID, value.owner.sessionID)
    expect(result).toMatchObject({ status: "published", nativeOutcome: "passed" })
    expect(value.checks.bindings.at(-1)).toEqual(value.receipt.binding)
    expect(value.published).toHaveLength(1)
    expect(value.lock()).toBe(false)
  })

  it("does not publish if cancellation arrives during the final authorization check", async () => {
    const controller = new AbortController()
    const value = fixture({ beforePublication: () => controller.abort() })
    await expect(value.port.observe(value.receipt.request.requestID, value.owner.sessionID, controller.signal)).rejects.toMatchObject({ name: "AbortError" })
    expect(value.published).toEqual([])
  })

  it("stops a pending completion wait promptly when the tool signal aborts", async () => {
    const controller = new AbortController()
    const requestID = id()
    const dispatcher = new ConversationWorkspaceCheckDispatcher({
      storage: { async get() { return parseWorkspaceCheckExecution({ schemaVersion: 1, requestID, status: "claimed", queuedAt: 1, target: null,
        attempt: { attemptID: id(), collectorID: id(), claimRequestID: id(), claimedAt: 1 }, receipt: null, completedAt: null,
        completionSHA256: null, cleanupReconciledAt: null, logs: null, notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 } }) } },
    } as never)
    const waiting = dispatcher.waitForCompletion(requestID, controller.signal)
    controller.abort(new DOMException("tool cancelled", "AbortError"))
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
  })
})
