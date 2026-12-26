import { expect, test, vi } from "vitest"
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

test("provider polling reads status, abort, clock and retry facts only as needed", () => {
  const unexpected = (): never => { throw new Error("unexpected read") }
  const wait = {
    input: { background: true }, get signal() { return unexpected() },
    get deadline() { return unexpected() }, get keyed() { return unexpected() },
  }
  const clock = vi.spyOn(Date, "now").mockImplementation(unexpected)
  try {
    expect(channelRoutes.waitAction({ get status() { return unexpected() } }, wait)).toBe("deliver")
    wait.input.background = false
    expect(channelRoutes.waitAction({ status: "completed" }, wait)).toBe("deliver")
    const record = { status: "queued" }
    const stopped = { input: wait.input, signal: { aborted: true }, get deadline() { return unexpected() }, keyed: false }
    expect(channelRoutes.waitAction(record, stopped)).toBe("duplicate")
    stopped.keyed = true
    expect(channelRoutes.waitAction(record, stopped)).toBe("retry")
    clock.mockReturnValue(10)
    const active = { input: wait.input, signal: { aborted: false }, deadline: 11, get keyed() { return unexpected() } }
    expect(channelRoutes.waitAction(record, active)).toBe("poll")
    expect(channelRoutes.waitAction({ status: "in_progress" }, {
      input: wait.input, signal: active.signal, deadline: 10, keyed: true,
    })).toBe("retry")
  } finally {
    clock.mockRestore()
  }
})

test("provider parse and key gates preserve header order and native number semantics", () => {
  const request = new Request("https://example.test/v1/responses")
  const headers = vi.spyOn(request.headers, "get")
  headers.mockReturnValueOnce("text/plain")
  expect(channelRoutes.parseGate(request)).toBe("media")
  expect(headers).toHaveBeenCalledTimes(1)
  for (const length of ["65536", "NaN", "-Infinity", "0x10000"]) {
    headers.mockReturnValueOnce("application/json").mockReturnValueOnce(length)
    expect(channelRoutes.parseGate(request)).toBeUndefined()
  }
  headers.mockReturnValueOnce("application/json").mockReturnValueOnce("Infinity")
  expect(channelRoutes.parseGate(request)).toBe("tooLarge")
  headers.mockRestore()
  expect(channelRoutes.parseError(new Error("hit size limit!"))).toBe("tooLarge")
  expect(channelRoutes.parseError({ message: "size limit" })).toBe("json")
  expect(channelRoutes.parseError(new Error("deadline"))).toBe("json")
  for (const key of ["!", "~".repeat(128)]) expect(channelRoutes.validKey(key)).toBe(true)
  for (const key of ["", " ", "x\n", "\x7f", "é", "!".repeat(129)]) expect(channelRoutes.validKey(key)).toBe(false)
})

test("retained provider requests reject wrong methods and nonempty arguments", () => {
  const path = "/v1/responses/resp_" + "a".repeat(64)
  const request = new Request("https://example.test" + path)
  expect(channelRoutes.retainedRequest(path, request)).toBe("get")
  expect(channelRoutes.retainedRequest(path + "/cancel", request)).toBeUndefined()
  expect(channelRoutes.emptyArguments({})).toBe(true)
  for (const body of [null, [], false, "", { x: null }]) expect(channelRoutes.emptyArguments(body)).toBe(false)
})
