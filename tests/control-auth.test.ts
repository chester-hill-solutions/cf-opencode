import { backend } from "../src/blood/backend"
import { wasm } from "../src/blood/runtime"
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
