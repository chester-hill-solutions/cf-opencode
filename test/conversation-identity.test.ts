import { expect, test, vi } from "vitest"
import { Conversation } from "../src/conversation"

const methods = Conversation.prototype
function unexpected(): never { throw new Error("unexpected read") }

test("canonical mismatch skips the current key; binding rechecks ownership", async () => {
  const request = new Request("https://conversation", { headers: { "x-conversation-key": "a" } })
  const accept = methods["acceptForwardedIdentity"]
  const mismatch = Reflect.apply(accept, { ctx: { id: { name: "b" } }, get key() { return unexpected() } }, [request])
  expect(mismatch?.status).toBe(400)
  expect(await mismatch?.json()).toEqual({ error: "conversation identity mismatch" })
  const target = { ctx: { id: {} }, key: "" }
  expect(Reflect.apply(accept, target, [request])).toBeUndefined()
  expect(target.key).toBe("a")
  target.key = "b"
  expect(Reflect.apply(accept, target, [request])?.status).toBe(400)
  expect(target.key).toBe("b")
})

test("lease adoption checks intent and renewal before sampling time", async () => {
  const schedule = vi.fn()
  const target = {
    nativeLeaseEnabled: methods["nativeLeaseEnabled"], ctx: { container: { running: true }, get id() { return unexpected() } },
    env: {}, key: "a", leases: { status: vi.fn().mockResolvedValueOnce({}) },
    scheduler: { has: vi.fn().mockReturnValueOnce(true), schedule },
  }
  const adopt = () => Reflect.apply(methods["scheduleLeaseAdoptionIfNeeded"], target, [])
  const clock = vi.spyOn(Date, "now").mockReturnValue(123)
  try {
    await adopt()
    expect(target.scheduler.has).not.toHaveBeenCalled()
    await adopt()
    expect(clock).not.toHaveBeenCalled()
    await adopt()
    expect(schedule).toHaveBeenCalledWith("lease:renew", 123, { reason: "adopt-running-lease" })
  } finally {
    clock.mockRestore()
  }
})

test("context keeps storage faults outside the upstream error boundary", async () => {
  const fault = new Error("upstream")
  const get = vi.fn().mockRejectedValueOnce(fault).mockResolvedValueOnce({}).mockResolvedValue({ sessionID: "id" })
  const use = vi.fn().mockRejectedValueOnce(fault).mockResolvedValueOnce([{ text: "ok" }])
  const context = () => Reflect.apply(methods["onContext"], { store: { get }, host: { use } }, [])
  await expect(context()).rejects.toBe(fault)
  expect((await context()).status).toBe(404)
  const failed = await context()
  expect(failed.status).toBe(502)
  expect(await failed.json()).toEqual({ error: "upstream" })
  expect(await (await context()).json()).toEqual({ sessionID: "id", messages: [{ text: "ok" }] })
})

test("delivery shares the stamped copy, preserves empty turns and defers Slack options", async () => {
  const event = { type: "error" as const, message: "x" }
  const appendEvent = vi.fn().mockResolvedValue(8)
  const publish = vi.fn()
  const deliverToSlack = vi.fn()
  const get = vi.fn().mockResolvedValue({ turnID: "stored" })
  const target = {
    store: { get, appendEvent }, eventStream: { publish }, slackAdapter: { deliverToSlack },
    serializeEvent: methods["serializeEvent"], eventTail: Promise.resolve(),
  }
  const deliver = methods["deliver"]
  await Reflect.apply(deliver, target, [event])
  const copy = appendEvent.mock.calls[0]?.[0]
  expect(copy).toEqual({ ...event, turnID: "stored" })
  expect(copy).not.toBe(event)
  expect(publish.mock.calls[0]?.[0]).toBe(copy)
  expect(publish.mock.calls[0]?.[1]).toBe(8)
  expect(deliverToSlack.mock.calls[0]?.[0]).toBe(copy)
  const empty = { ...event, turnID: "" }
  await Reflect.apply(deliver, target, [empty, { slack: false }])
  expect(appendEvent.mock.calls[1]?.[0]).toBe(empty)
  expect(get).toHaveBeenCalledTimes(1)
  expect(deliverToSlack).toHaveBeenCalledTimes(1)
  const fault = new Error("publish")
  publish.mockRejectedValueOnce(fault)
  await expect(Reflect.apply(deliver, target, [event, { get slack() { return unexpected() } }])).rejects.toBe(fault)
})
