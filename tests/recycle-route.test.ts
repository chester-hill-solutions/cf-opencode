import { describe, expect, test } from "bun:test"
import { recycleRoute, type RecycleDeps } from "../src/conversation/recycle-route"

interface Overrides {
  upgradesPending?: boolean
  blocked?: Response | undefined
  stopStream?: boolean
  capture?: unknown
  stop?: boolean
  releaseLease?: boolean
}

function harness(overrides: Overrides = {}, events: string[] = []) {
  const calls: string[] = []
  const log = (name: string) => { calls.push(name) }
  const deps: RecycleDeps = {
    async withLock<T>(task: () => Promise<T>): Promise<T> {
      log("withLock:enter")
      try { return await task() } finally { calls.push("withLock:exit") }
    },
    async upgradesPending() { log("upgradesPending"); return overrides.upgradesPending ?? false },
    async blocked() { log("blocked"); return overrides.blocked },
    async stopStream() { log("stopStream"); return overrides.stopStream ?? true },
    async withUsageLifecycle(task) {
      log("usage:enter")
      try { return await task() } finally { calls.push("usage:exit") }
    },
    async capture() { log("capture"); return overrides.capture === undefined ? true : overrides.capture },
    async stop() { log("stop"); return overrides.stop ?? true },
    async releaseLease() { log("releaseLease"); return overrides.releaseLease ?? true },
    async clearSnapshot() { log("clearSnapshot") },
  }
  return { deps, calls, events }
}

describe("recycle route", () => {
  test("runs gates and usage effects in order and returns ok", async () => {
    const h = harness()
    const events = h.events
    const response = await recycleRoute(h.deps, () => { events.push("restart") })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")
    expect(await response.text()).toBe('{"ok":true}')
    expect(events).toEqual(["restart"])
    expect(h.calls).toEqual([
      "withLock:enter", "upgradesPending", "blocked", "stopStream",
      "usage:enter", "capture", "stop", "releaseLease", "clearSnapshot",
      "usage:exit", "withLock:exit",
    ])
  })

  test("success without restart never calls restart", async () => {
    const h = harness()
    const response = await recycleRoute(h.deps, undefined)
    expect(response.status).toBe(200)
    expect(h.calls).not.toContain("restart")
  })

  test("pending upgrade refuses with 409 before blocked or usage work", async () => {
    const h = harness({ upgradesPending: true, blocked: new Response("blocked", { status: 403 }) })
    const response = await recycleRoute(h.deps, () => { throw new Error("restart must not run") })
    expect(response.status).toBe(409)
    expect(await response.text()).toBe('{"error":"runtime upgrade is pending; resume it before recycling"}')
    expect(h.calls).toEqual(["withLock:enter", "upgradesPending", "withLock:exit"])
  })

  test("blocked response passes through unchanged without usage work", async () => {
    const blocked = new Response("Workspace Internet access denied", { status: 403, headers: { "cache-control": "no-store" } })
    const h = harness({ blocked })
    const response = await recycleRoute(h.deps)
    expect(response).toBe(blocked)
    expect(h.calls).toEqual(["withLock:enter", "upgradesPending", "blocked", "withLock:exit"])
  })

  test("undrained stream refuses with 503 before usage work", async () => {
    const h = harness({ stopStream: false })
    const response = await recycleRoute(h.deps)
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('{"ok":false,"error":"runtime stream did not drain; not recycling"}')
    expect(h.calls).toEqual(["withLock:enter", "upgradesPending", "blocked", "stopStream", "withLock:exit"])
  })

  test("checkpoint failure refuses with 503 before stop or release", async () => {
    const h = harness({ capture: null })
    const response = await recycleRoute(h.deps)
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('{"ok":false,"error":"checkpoint failed; not recycling"}')
    expect(h.calls).toEqual([
      "withLock:enter", "upgradesPending", "blocked", "stopStream",
      "usage:enter", "capture", "usage:exit", "withLock:exit",
    ])
  })

  test("unconfirmed stop refuses with 503 before release or snapshot clear", async () => {
    const h = harness({ stop: false })
    const response = await recycleRoute(h.deps)
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('{"ok":false,"error":"container stop was not confirmed; not recycling"}')
    expect(h.calls).toEqual([
      "withLock:enter", "upgradesPending", "blocked", "stopStream",
      "usage:enter", "capture", "stop", "usage:exit", "withLock:exit",
    ])
  })

  test("pending lease release refuses with 503 before snapshot clear or restart", async () => {
    let restarted = false
    const h = harness({ releaseLease: false })
    const response = await recycleRoute(h.deps, () => { restarted = true })
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('{"ok":false,"error":"container lease release is pending; not recycling"}')
    expect(restarted).toBe(false)
    expect(h.calls).toEqual([
      "withLock:enter", "upgradesPending", "blocked", "stopStream",
      "usage:enter", "capture", "stop", "releaseLease", "usage:exit", "withLock:exit",
    ])
  })
})
