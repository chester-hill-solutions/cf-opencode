import { describe, expect, test } from "bun:test"
import {
  coalescedConversationJobTime,
  conversationJobDescriptor,
  conversationJobKindForFunction,
  parseConversationJobPayload,
  sameConversationJobOwner,
  type ConversationJobKind,
} from "../src/conversation/job-descriptors"
import {
  decideDueWake, decideJobClaim, decideUnknownObservation, decideWakeFence,
  DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES,
} from "../src/conversation/dispatcher"
import {
  sessionJobCapabilities, sessionJobPolicies, sessionJobPoliciesExhaustive,
  type SessionJobPolicyExhaustive,
} from "../src/conversation/job-policies"

const allKinds: ConversationJobKind[] = [
  "turn:observe", "admission:retry", "checkpoint:retry", "recovery:wake", "legacy:bootstrap",
  "lease:renew", "container:idle", "check:notify", "reply:deliver", "workspace:sync",
  "automation:run", "github-review:run", "harness-feedback:verify",
]

describe("portable conversation job descriptors", () => {
  test("resolve known handlers and leave stale or unknown functions undispatched", () => {
    expect(conversationJobDescriptor("turn:observe")).toEqual({ id: "turn:observe", fn: "turnObserve" })
    expect(conversationJobKindForFunction("turnObserve")).toBe("turn:observe")
    expect(conversationJobKindForFunction("removedLegacyHandler")).toBeUndefined()
  })

  test("preserves shared descriptor identity and stale lookup behaviour", () => {
    const first = conversationJobDescriptor("turn:observe")
    expect(conversationJobDescriptor("turn:observe")).toBe(first)
    expect(Reflect.apply(conversationJobDescriptor, undefined, ["retired:job"])).toBeUndefined()
    expect(Reflect.apply(conversationJobDescriptor, undefined, [Symbol()])).toBeUndefined()
    expect(Reflect.apply(conversationJobDescriptor, undefined, [["turn:observe"]])).toBe(first)
    expect(Reflect.apply(conversationJobKindForFunction, undefined, [["turnObserve"]])).toBeUndefined()
  })

  test("parse only supported payload fields and validate time fences", () => {
    expect(parseConversationJobPayload({ sessionID: "s-1", dueAt: 123, epoch: -1, prompt: "drop" })).toEqual({
      sessionID: "s-1", dueAt: 123,
    })
    expect(parseConversationJobPayload({ unknownRetries: 2, reason: "dispatch-outcome-unknown" })).toEqual({
      unknownRetries: 2, reason: "dispatch-outcome-unknown",
    })
    expect(parseConversationJobPayload(null)).toEqual({})
  })

  test("coalesce the nearest future deadline only while the owner stays the same", () => {
    const payload = { sessionID: "s-1", epoch: 3 }
    const prior = { fn: "turnObserve", time: 500, payload: { ...payload, dueAt: 500 } }
    expect(sameConversationJobOwner(parseConversationJobPayload(prior.payload), payload)).toBe(true)
    expect(coalescedConversationJobTime(prior, { fn: "turnObserve", time: 800, payload }, 100)).toBe(500)
    expect(coalescedConversationJobTime(prior, { fn: "turnObserve", time: 300, payload }, 100)).toBe(300)
    expect(coalescedConversationJobTime(prior, { fn: "turnObserve", time: 800, payload: { sessionID: "s-2", epoch: 3 } }, 100)).toBe(800)
    expect(coalescedConversationJobTime(prior, { fn: "admissionRetry", time: 800, payload }, 100)).toBe(800)
    expect(coalescedConversationJobTime(prior, { fn: "turnObserve", time: 800, payload }, 500)).toBe(800)
  })

  test("the capability table is exhaustive and refuses ten unsupported kinds before admission", () => {
    const compileTime: SessionJobPolicyExhaustive = true
    expect(compileTime).toBe(true)
    expect(sessionJobPoliciesExhaustive).toBe(true)
    expect((Object.keys(sessionJobPolicies) as ConversationJobKind[]).sort()).toEqual([...allKinds].sort())
    expect(allKinds.filter(kind => sessionJobCapabilities[kind])).toEqual(["turn:observe", "admission:retry", "recovery:wake"])
    const refused = allKinds.filter(kind => !sessionJobCapabilities[kind])
    expect(refused).toHaveLength(10)
    for (const kind of refused) {
      const policy = sessionJobPolicies[kind]
      expect(policy.supported).toBe(false)
      expect(policy).toMatchObject({ code: expect.any(String), requires: expect.any(String) })
    }
  })

  test("shared due, token, owner, fence, unknown-cap and claim decisions have exact conformance cases", () => {
    const base = { supported: true, now: 100, dueAt: 100, tokenCurrent: true, ownerCurrent: true }
    expect(decideDueWake(base)).toBe("run")
    expect(decideDueWake({ ...base, dueAt: 101 })).toBe("wait")
    expect(decideDueWake({ ...base, tokenCurrent: false })).toBe("stale-token")
    expect(decideDueWake({ ...base, ownerCurrent: false })).toBe("superseded")
    expect(decideDueWake({ ...base, supported: false })).toBe("refused-kind")
    expect(decideWakeFence({ entryGeneration: 2, entryNonce: "owner-2", currentGeneration: 2, currentNonce: "owner-2" })).toBe("current")
    expect(decideWakeFence({ entryGeneration: 1, entryNonce: "owner-1", currentGeneration: 2, currentNonce: "owner-2" })).toBe("stale")
    expect(decideUnknownObservation({ attempts: 0, now: 100, retryMs: 20 })).toEqual({ action: "retry", attempts: 1, at: 120 })
    expect(decideUnknownObservation({ attempts: DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES, now: 100, retryMs: 20 }))
      .toEqual({ action: "stop", attempts: DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES })
    const claim = { epoch: 3, claimID: "claim-1", until: 200 }
    expect(decideJobClaim({ currentEpoch: 3, epoch: 3, sealed: false, claim: undefined, now: 100, claimID: "claim-1", leaseMs: 100 }))
      .toEqual({ kind: "claimed", claim })
    expect(decideJobClaim({ currentEpoch: 3, epoch: 3, sealed: false, claim, now: 100, claimID: "claim-2", leaseMs: 100 }))
      .toEqual({ kind: "active", until: 200 })
    expect(decideJobClaim({ currentEpoch: 4, epoch: 3, sealed: false, claim, now: 100, claimID: "claim-2", leaseMs: 100 }))
      .toEqual({ kind: "stale" })
  })
})
