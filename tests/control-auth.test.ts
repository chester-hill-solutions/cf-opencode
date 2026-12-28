import { z } from "zod"
import { transferBody } from "../src/blood/api-work-run-transfer-route"
import { workRunTransferReplyFits, workRunTransferSourceSelection, workRunTransferOfferInput } from "../src/work-run-transfer"
import { backend } from "../src/blood/backend"
import { isolatedJson, wasm } from "../src/blood/runtime"
import { describe, expect, test } from "bun:test"
import { bearerAuthorized, constantTimeEqual } from "../src/control-auth"

describe("constantTimeEqual", () => {
  test("matches identical strings and rejects different ones", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true)
    expect(constantTimeEqual("abc", "abd")).toBe(false)
    expect(constantTimeEqual("abc", "abcd")).toBe(false)
    expect(constantTimeEqual("", "")).toBe(true)
  })
})

describe("bearerAuthorized", () => {
  test("accepts only the expected bearer token", () => {
    expect(bearerAuthorized("Bearer secret", "secret")).toBe(true)
    expect(bearerAuthorized("Bearer other", "secret")).toBe(false)
    expect(bearerAuthorized("secret", "secret")).toBe(false)
    expect(bearerAuthorized(null, "secret")).toBe(false)
  })

  test("refuses everything when no token is configured", () => {
    expect(bearerAuthorized("Bearer ", "")).toBe(false)
    expect(bearerAuthorized("Bearer anything", "")).toBe(false)
  })
})

test("control comparisons clear shared input memory on success and refusal", () => {
  const token = crypto.randomUUID()
  const other = crypto.randomUUID()
  for (const value of [token, other]) {
    expect(bearerAuthorized("Bearer " + value, token)).toBe(value === token)
    expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
    expect(Buffer.from(wasm.memory.buffer).includes(value)).toBe(false)
    expect(constantTimeEqual(token, value)).toBe(value === token)
    expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
    expect(Buffer.from(wasm.memory.buffer).includes(value)).toBe(false)
  }
})

test("conversation runtime and internet gates keep token values on the host", () => {
  const token = crypto.randomUUID()
  expect(backend.conversationRuntimeAuthorizationHeader({ token }).value).toBe(`Bearer ${token}`)
  expect(backend.conversationRuntimeWarmTokenGate({ token }).ok).toBe(true)
  expect(backend.conversationInternetBrokerGate({
    token, policyCount: 0, handlerIsFunction: true, interceptOutboundHttp: true,
  }).error).toBe("")
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
})

test("Slack notification and alert plans keep bot tokens on the host", () => {
  const token = crypto.randomUUID()
  const input = { token, alertChannel: "C1", channel: "C1", message: "notice", escalate: false }
  expect(backend.alertDeliveryRoute(input).action).toBe("post")
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  expect(backend.alertDeliveryPayload(input).authorization).toBe(`Bearer ${token}`)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
  const notify = backend.workspaceCheckRegistrationNotifyPlan({ token, target: null, text: "notice" })
  expect(notify.authorization).toBe(`Bearer ${token}`)
  expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
})

test("work transfer routing uses only the secret length", () => {
  const secret = crypto.randomUUID()
  backend.workRunTransferRoutePlan({ pathname: "/", method: "GET", hasQuery: false, tenancy: true, secret })
  expect(Buffer.from(wasm.memory.buffer).includes(secret)).toBe(false)
})

test("branch grant checks leave bearer and privileged tokens out of Wasm memory", () => {
  const token = crypto.randomUUID()
  const api = crypto.randomUUID()
  const mcp = crypto.randomUUID()
  for (const value of [token, api, mcp, token + "!"]) {
    const header = "Bearer " + value
    expect(backend.branchBearerToken(header)).toBe(value === token + "!" ? null : value)
    expect(Buffer.from(wasm.memory.buffer).includes(token)).toBe(false)
    expect(backend.branchTokenAllowed(header, api, mcp)).toBe(value === token)
    for (const secret of [token, api, mcp]) expect(Buffer.from(wasm.memory.buffer).includes(secret)).toBe(false)
  }
})

for (const step of ["validate", "plan", "body", "form", "payload", "submit", "gate"] as const) {
  test(`workspace ${step} keeps keys out of reusable Wasm memory`, () => {
    const key = crypto.randomUUID()
    const capability = crypto.randomUUID().replaceAll("-", "").repeat(2)
    const value = { key, capability, origin: "https://example.org", turnID: "turn_example" }
    if (step === "validate") expect(backend.workspaceAccessRootValidKey({ key })).toBe(true)
    if (step === "plan") {
      for (const auth of ["bearer", "api-key"]) {
        const plan = backend.workspaceAccessRootStatusPlan({ connection: { auth }, key })
        expect(Object.values(plan.headers)).toContain(auth === "bearer" ? "Bearer " + key : key)
      }
    }
    if (step === "body") {
      const text = JSON.stringify({ echo: [key, key] }).replace("-", "\\u002d")
      expect(backend.workspaceAccessRootStatusBody({ text, key, projection: null }))
        .toEqual({ ok: true, data: { echo: ["[redacted]", "[redacted]"] } })
    }
    if (step === "form") backend.workspaceAccessIngressSubmission({ body: `link=${capability}&key=${key}` })
    if (step === "payload") expect(backend.workspaceAccessIngressSubmitPayload(value)).toEqual(value)
    if (step === "submit") backend.workspaceAccessSubmitInput({ value })
    if (step === "gate") backend.workspaceAccessSubmitGate({ input: value, row: null, state: {}, hash: "", now: 0 })
    expect(Buffer.from(wasm.memory.buffer).includes(key)).toBe(false)
    expect(Buffer.from(wasm.memory.buffer).includes(capability)).toBe(false)
  })
}

test("workspace link issuance and Slack rendering keep capabilities private", () => {
  const capability = crypto.randomUUID().replaceAll("-", "").repeat(2)
  const { reply } = backend.workspaceAccessIssueLinkResult({ row: {}, hash: "", capability, now: 0 })
  expect(reply.capability).toBe(capability)
  expect(Buffer.from(wasm.memory.buffer).includes(capability)).toBe(false)
  const href = "https://example.org/#" + capability
  expect(backend.workspaceAccessIngressLinkMessage({ href })).toContain(href)
  expect(Buffer.from(wasm.memory.buffer).includes(capability)).toBe(false)
})

test("isolated calls wipe grown memory on refusal and exceptions", () => {
  for (const trap of [false, true]) {
    let memory: WebAssembly.Memory | undefined
    expect(() => isolatedJson({ key: crypto.randomUUID() }, local => {
      memory = local.memory
      return () => {
        local.memory.grow(1)
        new Uint8Array(local.memory.buffer).fill(1)
        if (trap) throw new Error("trap")
        return -2
      }
    })).toThrow(trap ? "trap" : "Blood backend refused the call (-2)")
    expect(memory).toBeDefined()
    if (memory) expect(new Uint8Array(memory.buffer).some(Boolean)).toBe(false)
  }
})

test("work transfer inputs match the public schemas and keep addresses private", () => {
  const source = { sourceConversation: "chan:1", sourceTurnID: "turn_" + crypto.randomUUID() }
  const offer = { ...source, requestID: crypto.randomUUID(), recipientEmail: "  A+b@Example.test ", expectedReplySHA256: "a".repeat(64) }
  for (const [create, fields, schema] of [
    [false, source, workRunTransferSourceSelection], [true, offer, workRunTransferOfferInput],
  ] as const) {
    for (const key of [...Object.keys(fields), "extra"]) {
      for (const value of [null, false, 1, "", "😀", "\ud800", {}, "a@b.co", "a".repeat(250) + "@b.co"]) {
        const input = { ...fields, [key]: value }
        const expected = schema.safeParse(input)
        const actual = transferBody(create, input, z.regexes.email)
        expect(Boolean(actual)).toBe(expected.success)
      }
    }
  }
  const reply = crypto.randomUUID()
  expect(backend.turnTransferReplyFits(reply)).toBe(true)
  for (const text of [reply, "", " \n", "\uFEFFa", "\ud800", "😀".repeat(16384), "x".repeat(65537)]) {
    expect(backend.turnTransferReplyFits(text)).toBe(workRunTransferReplyFits(text))
  }
  expect(Buffer.from(wasm.memory.buffer).includes(reply)).toBe(false)
  const email = crypto.randomUUID() + "@example.test"
  expect(transferBody(true, { ...offer, recipientEmail: email }, z.regexes.email)).toEqual({ ...offer, recipientEmail: email })
  expect(Buffer.from(wasm.memory.buffer).includes(email)).toBe(false)
  expect(transferBody(true, offer, z.regexes.email)?.recipientEmail).toBe("a+b@example.test")
})


test("work transfer storage keeps recipient addresses and replies in private instances", () => {
  const email = crypto.randomUUID() + "@example.test"
  expect(backend.workRunTransferStoreNormalizeEmail({ email }).email).toBe(email)
  expect(Buffer.from(wasm.memory.buffer).includes(email)).toBe(false)
  const reply = crypto.randomUUID()
  expect(backend.workRunTransferStoreReplyGate({ reply }).ok).toBe(true)
  expect(Buffer.from(wasm.memory.buffer).includes(reply)).toBe(false)
  const row = { id: "o1", request_id: "r1", source_conversation: "c1", recipient_sha256: "aaa", expires_at: 1000,
    source_turn_id: "t1", source_finished_at: 900, source_reply_sha256: "bbb", reply,
    claimed_at: 950, claimed_tenant_id: "tenant", claimed_user_id: "user" }
  expect(backend.workRunTransferStoreRow({ row })?.reply).toBe(reply)
  expect(Buffer.from(wasm.memory.buffer).includes(reply)).toBe(false)
  const claim = { row, tenantID: "tenant", userID: "user" }
  expect(backend.workRunTransferStoreClaimedRow(claim)?.reply).toBe(reply)
  expect(Buffer.from(wasm.memory.buffer).includes(reply)).toBe(false)
  backend.workRunTransferStoreRecipientOffer({ ...claim, now: 990, recipientSHA256: "aaa" })
  expect(Buffer.from(wasm.memory.buffer).includes(reply)).toBe(false)
})
