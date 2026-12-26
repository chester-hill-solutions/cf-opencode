import { describe, expect, test } from "bun:test"
import {
  coalescedConversationJobTime,
  conversationJobDescriptor,
  conversationJobKindForFunction,
  parseConversationJobPayload,
  sameConversationJobOwner,
} from "../src/conversation/job-descriptors"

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
})
