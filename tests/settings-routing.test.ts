import { expect, test } from "bun:test"
import { dispatchSettings, settingsSteps } from "../src/blood/api-settings-routing.js"

function trace(path: string, method: string) {
  const steps = settingsSteps(path, { method })
  const result = []
  for (;;) {
    const step = steps.next()
    result.push(step.value)
    if (step.done) return result
  }
}

test("only intake bypasses serialization; credential use skips both probes on exact POST", () => {
  const unreadable = { get method(): never { throw new Error("unexpected method") } }
  expect(settingsSteps("/slack/intake", unreadable).next()).toEqual({ done: true, value: "intake" })
  expect(trace("/credentials/use", "POST")).toEqual(["credential"])
  for (const method of ["post", "POST ", "GET", "constructor"]) {
    expect(trace("/credentials/use", method)).toEqual(["provider", "accounting", "auth"])
  }
})

test("exact gates, prefix boundaries and domain-owned verb handling", () => {
  for (const [path, method, action] of [
    ["/usage/cutover", "GET", "auth"], ["/usage/cutover", "POST", "cutover"],
    ["/usage/reconciliation", "GET", "snapshot"], ["/usage/reconciliation", "POST", "reconcile"],
    ["/alerts", "DELETE", "clearAlerts"], ["/alerts", "delete", "auth"],
    ["/metrics", "GET", "metrics"], ["/metrics", "POST", "increment"],
    ["/put", "post", "auth"], ["/get", "PATCH", "get"], ["/get/", "GET", "auth"],
    ["/agent-access", "GET", "auth"], ["/agent-access/private", "OPTIONS", "access"],
    ["/conversations/delete", "PUT", "registry"], ["/secrets/get", "GET", "auth"],
  ] as const) {
    expect(trace(path, method)).toEqual(["provider", "accounting", action])
  }
})

test("probes short circuit before later method reads and propagate errors", async () => {
  const response = new Response()
  const unreadable = { get method(): never { throw new Error("unexpected method") } }
  function run(provider: () => Promise<Response> | undefined, accounting: () => Promise<Response | undefined>) {
    const steps = settingsSteps("/metrics", unreadable)
    return dispatchSettings(steps, steps.next().value, {
      provider, accounting, handle() { throw new Error("unexpected handler") },
    })
  }
  expect(await run(() => Promise.resolve(response), () => { throw new Error("accounting") })).toBe(response)
  expect(await run(() => undefined, () => Promise.resolve(response))).toBe(response)
  await expect(run(() => undefined, () => Promise.reject(new Error("storage")))).rejects.toThrow("storage")
})