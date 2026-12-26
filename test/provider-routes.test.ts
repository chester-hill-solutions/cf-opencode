import { expect, test } from "vitest"
import { channelRoutes } from "../src/blood/api-channel-routes"
import { brokerIdentity, brokerKey, isBrokerTurn } from "../src/provider-channel/broker-key"
import { providerIngressError } from "../src/provider-channel/routes"

test("private broker keys are isolated even when identity validation fails", () => {
  const agent = { tenantID: "work", agentID: "alpha" }
  const id = "resp_" + "f".repeat(64)
  const key = brokerKey(agent, id, "-".repeat(36))
  expect(brokerIdentity(key)).toEqual({ agent, id })
  expect(isBrokerTurn(key + "x")).toBe(true)
  expect(() => brokerIdentity(key + "x")).toThrow("Invalid private conversation")
  expect(() => brokerIdentity("other")).toThrow("Missing private conversation")
})

test("provider ingress preserves unrelated responses and distinguishes timeout and size", async () => {
  const url = new URL("https://example.test/v1/responses")
  const timeout = new Response(null, { status: 408 })
  expect(providerIngressError(new URL("/v10", url), timeout)).toBe(timeout)
  const result = providerIngressError(url, timeout)
  expect(result.status).toBe(408)
  expect(await result.json()).toEqual({ error: {
    type: "invalid_request_error", code: "request_timeout", message: "The request body timed out.", param: null,
  } })
  expect(providerIngressError(url, new Response(null, { status: 413 })).status).toBe(413)
})

test("provider response IDs require exactly 64 lowercase hex digits", () => {
  const path = "/v1/responses/resp_" + "a".repeat(64)
  expect(channelRoutes.retained(path)).toBe("get")
  expect(channelRoutes.retained(path + "/cancel")).toBe("cancel")
  expect(channelRoutes.retained(path.slice(0, -1) + "A")).toBeUndefined()
  expect(channelRoutes.retained(path + "/cancel/")).toBeUndefined()
  expect(channelRoutes.jsonMedia("Application/Json \t; charset=UTF-8")).toBe(true)
  expect(channelRoutes.jsonMedia("application/json ")).toBe(false)
})
