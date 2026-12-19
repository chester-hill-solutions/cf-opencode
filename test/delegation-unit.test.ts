import { describe, expect, it } from "vitest"
import { parseDelegationSubmission, delegationPrompt, DELEGATION_POLICY_REVISION, type DelegationEnvelope } from "../src/delegation"
import { turnDigest } from "../src/turn-policy"
import { conversationCapability, mcpToolCapability } from "../src/api-key-scope"
import { createDelegationRecord, exportDelegationLedger, pruneExpiredDelegationRecords, appendDelegationEvent, listDelegationEvents, parseDelegationRecord } from "../src/delegation-ledger"
import { projectDelegationHandle } from "../src/delegation-handle"
import { newTurn } from "../src/turns"
import type { KeyValueStorage } from "../src/state"
import type { TrustedCaller } from "../src/caller-context"
import { recordAnswerReceipt, readAnswerReceipt, answerAck, ANSWER_RECEIPT_PREFIX } from "../src/conversation/answer-receipts"

const goal = "Prepare the fixture report"
const valid = {
  version: 1,
  goal,
  context: [{ kind: "file", reference: "notes/fixture.md", content: "Synthetic notes" }],
  constraints: ["  No network  ", "No network"],
  acceptanceCriteria: ["Report lists two items"],
  workspace: { class: "disposable" },
  policy: { actionGrants: ["read", "test"] },
}

const actor: TrustedCaller = {
  schemaVersion: 1, kind: "api_key", route: "mcp", id: "0123456789abcdef01234567",
  createdBy: "operator:test",
  scope: { kind: "tenant", tenantID: "default", agentID: null, channelID: null },
}

class MemoryStorage implements KeyValueStorage {
  readonly rows = new Map<string, unknown>()
  async get<T>(key: string): Promise<T | undefined> { return this.rows.get(key) as T | undefined }
  async put(key: string, value: unknown): Promise<void> { this.rows.set(key, structuredClone(value)) }
  async delete(key: string): Promise<boolean> { return this.rows.delete(key) }
  async list<T>(options: { prefix?: string; limit?: number } = {}): Promise<Map<string, T>> {
    const entries = [...this.rows.entries()].filter(([key]) => key.startsWith(options.prefix ?? ""))
      .sort(([left], [right]) => left.localeCompare(right)).slice(0, options.limit ?? 1000)
    return new Map(entries as [string, T][])
  }
}

function normalized(): DelegationEnvelope {
  const parsed = parseDelegationSubmission({ text: goal, delegation: valid, idempotencyKey: "key-1" })
  if (!parsed.envelope) throw new Error("delegation fixture did not parse")
  return parsed.envelope
}

describe("structured delegation envelope", () => {
  it("normalizes typed context, constraints and non-authoritative policy", () => {
    const envelope = normalized()
    expect(envelope).toEqual({
      version: 1,
      goal,
      context: [{ kind: "file", reference: "notes/fixture.md", content: "Synthetic notes" }],
      constraints: ["No network"],
      acceptanceCriteria: ["Report lists two items"],
      workspace: { class: "disposable" },
      policy: {
        actionGrants: ["read", "test"],
        budget: { authority: "existing_accounting_policy" },
        retention: { authority: "turn_retention" },
        publishing: { authority: "none" },
      },
    })
    expect(delegationPrompt(goal, envelope)).toContain("no publication authority")
    expect(delegationPrompt(goal, envelope)).toContain("this delegation grants none")
  })

  it("refuses missing keys, changed goals, unsupported versions, unknown and repository fields", () => {
    expect(parseDelegationSubmission({ text: goal, delegation: valid })).toEqual({ error: "delegation_idempotency_key_required" })
    expect(parseDelegationSubmission({ text: "Different goal", delegation: valid, idempotencyKey: "k" })).toEqual({ error: "delegation_goal_mismatch" })
    expect(parseDelegationSubmission({ text: goal, delegation: { ...valid, version: 2 }, idempotencyKey: "k" })).toEqual({ error: "unsupported_delegation_version" })
    expect(parseDelegationSubmission({ text: goal, delegation: { ...valid, repository: { name: "example/repo" } }, idempotencyKey: "k" })).toEqual({ error: "invalid_delegation" })
    expect(parseDelegationSubmission({ text: goal, delegation: { ...valid, budget: { maxUSD: 10 } }, idempotencyKey: "k" })).toEqual({ error: "invalid_delegation" })
    expect(parseDelegationSubmission({ text: goal, delegation: { ...valid, workspace: { class: "existing", hostPath: "/tmp/private" } }, idempotencyKey: "k" })).toEqual({ error: "invalid_delegation" })
    expect(parseDelegationSubmission({ text: goal, delegation: valid, workOrder: { context: "legacy" }, idempotencyKey: "k" })).toEqual({ error: "delegation_work_order_conflict" })
    expect(parseDelegationSubmission({ text: goal, delegation: valid, delivery: "steer", idempotencyKey: "k" })).toEqual({ error: "delegation_delivery_unsupported" })
    expect(parseDelegationSubmission({ text: goal, delegation: valid, replaceQueue: true, idempotencyKey: "k" })).toEqual({ error: "delegation_delivery_unsupported" })
    expect(parseDelegationSubmission({ text: goal, delegation: { ...valid, context: [{ kind: "file", content: "missing reference" }] }, idempotencyKey: "k" })).toEqual({ error: "invalid_delegation" })
    expect(parseDelegationSubmission({ text: goal, delegation: { ...valid, policy: { publishing: { authority: "public" } } }, idempotencyKey: "k" })).toEqual({ error: "invalid_delegation" })
  })

  it("keeps legacy digests byte-compatible and adds the versioned extension only when present", async () => {
    const legacy = await turnDigest({ text: "legacy work", delivery: "queue" })
    const legacyWorkOrder = await turnDigest({ text: "legacy work", delivery: "queue", workOrder: { goal: "legacy work", context: "ctx" } })
    const delegated = await turnDigest({ text: "legacy work", delivery: "queue", delegation: normalized() })
    expect(delegated).not.toBe(legacy)
    expect(await turnDigest({ text: "legacy work", delivery: "queue", delegation: normalized() })).toBe(delegated)
    // A legacy request with no delegation carries the exact old tuple shape.
    const bodyOfLegacy = JSON.stringify([null, "queue", "legacy work"])
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bodyOfLegacy))
    const expected = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)
    expect(legacy).toBe(expected)
    expect(legacyWorkOrder).not.toBe(legacy)
    // Changing delegation acceptance criteria changes the digest.
    const changed = { ...normalized(), acceptanceCriteria: ["changed"] }
    expect(await turnDigest({ text: "legacy work", delivery: "queue", delegation: changed })).not.toBe(delegated)
  })

  it("projects one safe bounded handle without issuer, reservation, host or transcript fields", () => {
    const record = createDelegationRecord({
      conversation: "tenant:default:agent:default:work:delegation",
      turnID: "turn_123", digest: "digest", acceptedAt: 1_000, actor,
      tenantID: "default", agentID: "default", scopeKind: "tenant", envelope: normalized(),
      retention: { turnCount: 50, turnWindowMs: 72 * 60 * 60 * 1000, keyWindowMs: 7 * 24 * 60 * 60 * 1000 },
    })
    const turn = { ...newTurn({ state: "queued", delivery: "queue", digest: "digest", acceptedAt: 1_000 }), id: "turn_123" }
    const handle = projectDelegationHandle({ record, turn })
    expect(handle).toMatchObject({
      schemaVersion: 1,
      conversation: record.conversation,
      turnID: "turn_123",
      state: "queued",
      workspace: { requestedClass: "disposable", status: "not_provisioned", reference: null },
      lifecycle: { progress: "queued", terminal: false },
      blocker: null,
      attention: null,
      retention: { basis: "existing_turn_retention", turnCount: 50, permanent: false,
        expiresAt: new Date(1_000 + 72 * 60 * 60 * 1000).toISOString() },
      delegation: { schemaVersion: 1, delegationID: record.delegationID, policyRevision: { schemaVersion: 1, id: DELEGATION_POLICY_REVISION } },
      nextAction: { action: "status", mcpTool: "status" },
    })
    const text = JSON.stringify(handle)
    expect(text).not.toContain(actor.id ?? "missing")
    expect(text).not.toContain("operator:test")
    expect(text).not.toContain("reservation")
    expect(text).not.toContain("r2")
    expect(text).not.toContain(record.envelope.context[0]?.content ?? "missing")
  })
})

describe("delegation ledger", () => {
  it("stores versioned records and append-only actor/decision/policy events, bounded by prune", async () => {
    const storage = new MemoryStorage()
    const record = createDelegationRecord({
      conversation: "tenant:default:agent:default:work:delegation",
      turnID: "turn_ledger", digest: "digest", acceptedAt: 1_000, actor,
      tenantID: "default", agentID: "default", scopeKind: "tenant", envelope: normalized(),
      retention: { turnCount: 50, turnWindowMs: 72 * 60 * 60 * 1000, keyWindowMs: 7 * 24 * 60 * 60 * 1000 },
    })
    await storage.put("delegationRecord:turn_ledger", record)
    const event = await appendDelegationEvent(storage, "turn_ledger", {
      type: "question_answered", actor, decision: { kind: "permission", outcome: "accepted", requestID: "perm-1", decision: "once" },
    })
    expect(event).toMatchObject({
      schemaVersion: 1, type: "question_answered", actor: { kind: "api_key", id: actor.id },
      policyRevision: { schemaVersion: 1, id: DELEGATION_POLICY_REVISION }, decision: { requestID: "perm-1", outcome: "accepted" },
    })
    expect(parseDelegationRecord(await storage.get("delegationRecord:turn_ledger"))?.authority).toEqual({
      actorKind: "api_key", directorClaim: "not_claimed", delegationChain: "unsupported_pending_G1_805",
    })
    expect(await listDelegationEvents(storage, "turn_ledger")).toHaveLength(1)
    const exported = await exportDelegationLedger(storage)
    expect(exported.records).toHaveLength(1)
    expect(exported.events).toHaveLength(1)
    expect(JSON.stringify(exported)).not.toContain("transcript")
    expect(JSON.stringify(exported)).not.toContain("recovery")
    // Expiry boundary: at expiresAt the record is pruned; one millisecond earlier it stays.
    expect(await pruneExpiredDelegationRecords(storage, record.expiresAt - 1)).toBe(0)
    expect(await pruneExpiredDelegationRecords(storage, record.expiresAt)).toBe(1)
  })
})

describe("capability and answer ack conformance", () => {
  it("maps every MCP tool to the same capability as its underlying HTTP route", () => {
    const rows: Array<[string, string, string[], string | undefined]> = [
      ["preview_github_review", "POST", ["workspace", "automation", "github", "preview"], undefined],
      ["status", "GET", ["turns", "id"], undefined],
      ["wait", "GET", ["turns", "id"], undefined],
      ["read", "GET", ["turns", "id", "reply"], undefined],
      ["questions", "GET", ["questions"], undefined],
      ["cancel", "POST", ["turns", "id", "cancel"], undefined],
      ["answer", "POST", ["questions", "id"], undefined],
      ["submit", "POST", ["messages"], undefined],
      ["submit", "POST", ["messages"], "steer"],
      ["submit", "POST", ["messages"], "interrupt"],
    ]
    for (const [tool, method, suffix, delivery] of rows) {
      expect(mcpToolCapability(tool, delivery)).toBe(conversationCapability(method, suffix, delivery))
    }
    expect(mcpToolCapability("unknown")).toBeUndefined()
  })

  it("records one scoped answer receipt and replays it until expiry", async () => {
    const storage = new MemoryStorage()
    const actorA = { kind: "api_key", id: "keyA", route: "mcp" }
    const first = await recordAnswerReceipt(storage, {
      scope: "conversation-1", requestID: "perm-1", turnID: "turn_1", sessionID: "ses_1",
      idempotencyKey: "answer-1", requestDigest: "digest-1", actor: actorA, now: 1_000,
    })
    expect(answerAck(first, false)).toMatchObject({ disposition: "accepted", digest: first.ackDigest })
    const replay = await readAnswerReceipt(storage, "perm-1", "answer-1", 1_001)
    expect(replay?.ackDigest).toBe(first.ackDigest)
    expect([...storage.rows.keys()]).toEqual([ANSWER_RECEIPT_PREFIX + first.receiptID])
    expect(await readAnswerReceipt(storage, "perm-1", "answer-1", first.expiresAt)).toBeUndefined()
    expect([...storage.rows.keys()]).toEqual([])
  })
})
