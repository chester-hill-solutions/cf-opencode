import { expect, test } from "bun:test"
import { createWakeScheduler, type WakeScan } from "../scripts/standalone-session-wake-scheduler"

async function waitUntil(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (check()) return
    await Bun.sleep(5)
  }
  throw new Error("condition was not reached before timeout")
}

test("arms one bounded one-shot timer for the next due wake", async () => {
  const calls: WakeScan[] = []
  const scheduler = createWakeScheduler(async scan => {
    calls.push(scan)
    return true
  }, {
    intervalMs: 15, aborted: () => false, closed: () => false, onStartupError: () => {},
  })
  try {
    scheduler.armWake(2 ** 31)
    await Bun.sleep(40)
    expect(calls).toEqual([])
    scheduler.armWake(10)
    await waitUntil(() => calls.length === 1)
    await Bun.sleep(60)
    expect(calls).toEqual(["sweep"])
  } finally {
    scheduler.stop()
  }
  const stopped = createWakeScheduler(async scan => {
    calls.push(scan)
    return true
  }, {
    intervalMs: 15, aborted: () => false, closed: () => false, onStartupError: () => {},
  })
  stopped.armWake(10)
  stopped.stop()
  await Bun.sleep(40)
  expect(calls).toEqual(["sweep"])
})

test("coalesces concurrent sweep requests into one follow-up scan", async () => {
  const calls: WakeScan[] = []
  const first = Promise.withResolvers<boolean>()
  const scheduler = createWakeScheduler(async scan => {
    calls.push(scan)
    if (scan === "startup") return first.promise
    return true
  }, {
    intervalMs: 1_000, aborted: () => false, closed: () => false, onStartupError: () => {},
  })
  try {
    const startup = scheduler.scanWakes("startup")
    expect(await scheduler.scanWakes("sweep")).toBe(false)
    expect(await scheduler.scanWakes("sweep")).toBe(false)
    expect(calls).toEqual(["startup"])
    first.resolve(true)
    expect(await startup).toBe(true)
    await waitUntil(() => calls.filter(scan => scan === "sweep").length === 1)
    await Bun.sleep(30)
    expect(calls).toEqual(["startup", "sweep"])
  } finally {
    scheduler.stop()
  }
})

test("a failed sweep re-arms and a failed startup reports one startup error", async () => {
  const calls: WakeScan[] = []
  let sweeps = 0
  let startupErrors = 0
  const scheduler = createWakeScheduler(async scan => {
    calls.push(scan)
    if (scan === "startup") throw new Error("startup failed")
    if (scan === "sweep" && ++sweeps === 1) throw new Error("sweep failed")
    return true
  }, {
    intervalMs: 15, aborted: () => false, closed: () => false,
    onStartupError: () => { startupErrors++ },
  })
  try {
    const startupError = await scheduler.scanWakes("startup").then(() => undefined, (error: unknown) => error)
    expect(startupError).toBeInstanceOf(Error)
    expect(startupErrors).toBe(1)
    const sweepError = await scheduler.scanWakes("sweep").then(() => undefined, (error: unknown) => error)
    expect(sweepError).toBeInstanceOf(Error)
    expect((sweepError as Error).message).toBe("sweep failed")
    await waitUntil(() => calls.filter(scan => scan === "sweep").length >= 2)
    expect(calls).toEqual(["startup", "sweep", "sweep"])
    expect(sweeps).toBe(2)
  } finally {
    scheduler.stop()
  }
})

test("closing during a failed recovery sweep suppresses retry", async () => {
  const pending = Promise.withResolvers<boolean>()
  let closed = false
  let calls = 0
  const scheduler = createWakeScheduler(async () => {
    calls++
    return pending.promise
  }, {
    intervalMs: 15, aborted: () => false, closed: () => closed, onStartupError: () => {},
  })
  try {
    const sweep = scheduler.scanWakes("sweep")
    closed = true
    pending.reject(new Error("closed during recovery"))
    expect(await sweep).toBe(false)
    await Bun.sleep(40)
    expect(calls).toBe(1)
  } finally {
    scheduler.stop()
  }
})
