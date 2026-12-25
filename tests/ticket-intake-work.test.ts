import { describe, expect, test } from "bun:test"
import { backend } from "../src/blood/backend"

const REPOSITORY = "https://github.com/chester-hill-solutions/callcaster"

describe("ticket intake work Blood decisions", () => {
  test("matches only the admission path and classifies method and query precedence", () => {
    expect(backend.ticketIntakePath("/ticket-intake/admit")).toBe(true)
    expect(backend.ticketIntakePath("/ticket-intake/admit/")).toBe(false)
    expect(backend.ticketIntakeRequestPlan({ method: "GET", issueQuery: "3811" })).toEqual({
      action: "lookup",
      issue: 3811,
      response: null,
    })
    expect(backend.ticketIntakeRequestPlan({ method: "GET", issueQuery: " 0x10 " })).toEqual({
      action: "lookup",
      issue: 16,
      response: null,
    })
    expect(backend.ticketIntakeRequestPlan({ method: "GET", issueQuery: "1e3" })).toEqual({
      action: "lookup",
      issue: 1000,
      response: null,
    })
    for (const issueQuery of [null, "", "0", "-0", "-1", "1.5", "abc", "Infinity", "9007199254740992"]) {
      expect(backend.ticketIntakeRequestPlan({ method: "GET", issueQuery })).toEqual({
        action: "reply",
        issue: 0,
        response: { status: 400, json: false, body: null, allow: null },
      })
    }
    expect(backend.ticketIntakeRequestPlan({ method: "DELETE", issueQuery: null })).toEqual({
      action: "reply",
      issue: 0,
      response: { status: 405, json: false, body: null, allow: "GET, POST" },
    })
    expect(backend.ticketIntakeRequestPlan({ method: "POST", issueQuery: "bad" })).toEqual({
      action: "parse",
      issue: 0,
      response: null,
    })
  })

  test("builds exact keys, receipt field order and replay/prior decisions", () => {
    expect(backend.ticketIntakeStorageKey({ receiptKey: "ticket-intake:3811" })).toEqual({
      key: "ticketIntakeTurn:ticket-intake:3811",
    })
    expect(backend.ticketIntakeInvalidRecordPlan()).toEqual({
      status: 400, json: false, body: null, allow: null,
    })
    const fresh = backend.ticketIntakeReceiptPlan({
      turnID: "turn-1", keyPresent: true, key: "ticket-intake", replayed: false,
    })
    expect(fresh).toEqual({
      status: 202,
      json: true,
      body: { conversationKey: "ticket-intake", turnID: "turn-1" },
      allow: null,
    })
    expect(JSON.stringify(fresh.body)).toBe('{"conversationKey":"ticket-intake","turnID":"turn-1"}')
    const replayed = backend.ticketIntakeReceiptPlan({
      turnID: "turn-1", keyPresent: true, key: "ticket-intake", replayed: true,
    })
    expect(JSON.stringify(replayed.body)).toBe(
      '{"conversationKey":"ticket-intake","turnID":"turn-1","replayed":true}',
    )
    const keyless = backend.ticketIntakeLookupPlan({
      turnID: "turn-1", keyPresent: false, key: null,
    })
    expect(JSON.stringify(keyless.body)).toBe('{"turnID":"turn-1","replayed":true}')
    expect(backend.ticketIntakeLookupPlan({ turnID: "", keyPresent: true, key: "k" })).toEqual({
      status: 404, json: false, body: null, allow: null,
    })
    expect(backend.ticketIntakePriorPlan({ prior: "", keyPresent: true, key: "k" })).toEqual({
      action: "continue", response: null,
    })
    expect(backend.ticketIntakePriorPlan({ prior: "turn-1", keyPresent: true, key: "k" })).toEqual({
      action: "reply",
      response: {
        status: 202,
        json: true,
        body: { conversationKey: "k", turnID: "turn-1", replayed: true },
        allow: null,
      },
    })
  })

  test("gates bound repository and queue outcome", () => {
    const state = {
      workspaceRepository: { repository: REPOSITORY, baseBranch: "main", workingBranch: "aboiteau/work" },
    }
    expect(backend.ticketIntakeBindingGate({ state, repository: REPOSITORY })).toEqual({
      action: "continue", response: null,
    })
    for (const blocked of [
      { ...state, slack: true },
      { ...state, slackEngaged: 1 },
      { ...state, transport: "slack" },
      { workspaceRepository: { repository: "https://github.com/acme/other" } },
      {},
    ]) {
      expect(backend.ticketIntakeBindingGate({ state: blocked, repository: REPOSITORY })).toEqual({
        action: "reply",
        response: { status: 409, json: false, body: null, allow: null },
      })
    }
    expect(backend.ticketIntakeEnqueuePlan({ outcomeKind: "enqueued" })).toEqual({
      action: "continue", response: null,
    })
    expect(backend.ticketIntakeEnqueuePlan({ outcomeKind: "full" })).toEqual({
      action: "reply",
      response: { status: 503, json: false, body: null, allow: null },
    })
  })
})
