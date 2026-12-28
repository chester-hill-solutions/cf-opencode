import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { standaloneSessionJobs, type ScopedJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import { currentWake, startupWakes } from "./standalone-session-recovery"
import { terminalEvents } from "./standalone-session-observer"

const WAKE_INTERVAL_MS = 1_000

/** One-at-a-time wake scanning with coalesced rescans and bounded one-shot timers. */
export type WakeScan = "startup" | "sweep" | "once"

export interface WakeScheduler {
  armWake(delay: number | undefined): void
  scanWakes(scan: WakeScan): Promise<boolean>
  stop(): void
  suspend(): Promise<void>
}

export interface WakeSchedulerOptions {
  readonly intervalMs: number
  readonly aborted: () => boolean
  readonly closed: () => boolean
  readonly onStartupError: () => void
}

export function createWakeScheduler(
  runWakes: (scan: WakeScan) => Promise<boolean>,
  options: WakeSchedulerOptions,
): WakeScheduler {
  let waking: Promise<boolean> | undefined
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  let rescan = false
  function armWake(delay: number | undefined): void {
    if (wakeTimer !== undefined) { clearTimeout(wakeTimer); wakeTimer = undefined }
    if (delay === undefined || options.aborted()) return
    // Longer delays overflow to 1 ms in Bun. Each sweep rechecks the durable due time.
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined
      void scanWakes("sweep").catch(() => {})
    }, Math.min(2_147_483_647, Math.max(0, delay)))
    wakeTimer.unref?.()
  }
  function scanWakes(scan: WakeScan): Promise<boolean> {
    if (options.aborted()) return Promise.resolve(false)
    if (waking) {
      if (scan !== "startup") rescan = true
      return Promise.resolve(false)
    }
    waking = runWakes(scan).catch(error => {
      if (options.closed()) return false
      if (scan === "startup") options.onStartupError()
      else armWake(options.intervalMs)
      throw error
    }).finally(() => {
      waking = undefined
      if (rescan && !options.aborted() && !options.closed()) {
        rescan = false
        void scanWakes("sweep").catch(() => {})
      }
    })
    return waking
  }
  return {
    armWake,
    scanWakes,
    stop() {
      rescan = false
      armWake(undefined)
    },
    async suspend() {
      if (!waking) return
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000) })
      try { await Promise.race([waking.catch(() => {}), deadline]) }
      finally { clearTimeout(timer) }
    },
  }
}

export function sessionWakeLoop(
  storage: ConversationTransactionStorage, dispatchWake: (due: StandaloneSessionWake) => Promise<boolean>,
  shutdown: AbortController, options: {
    state: { closed: boolean }; observer: boolean; enabled: ScopedJobs
    observation?: { client: Parameters<typeof terminalEvents>[0] }; admitting?(): boolean
  },
) {
  const { state, observer, enabled } = options
  const sessionJobs = standaloneSessionJobs(storage, enabled)
  const canDispatch = (due: StandaloneSessionWake) => storage.transaction(tx => currentWake(tx, due, enabled))
  const actionable = (due: StandaloneSessionWake) => observer || due.kind === "admission:retry" || enabled.some(kind => kind === due.kind)
  async function processWake(due: StandaloneSessionWake): Promise<boolean> {
    if (!await canDispatch(due) || shutdown.signal.aborted) return false
    return dispatchWake(due)
  }
  async function drainDueWakes(pending: StandaloneSessionWake[], scan: WakeScan): Promise<boolean> {
    let progressed = false
    for (const due of pending) {
      if (!actionable(due)) continue
      if (due.time > Date.now() || shutdown.signal.aborted) break
      if (await processWake(due)) progressed = true
      if (scan === "once") break
    }
    return progressed
  }
  let scheduler: WakeScheduler
  async function armNextWake(): Promise<void> {
    if (observer) { scheduler.armWake(WAKE_INTERVAL_MS); return }
    const remaining = await sessionJobs.pending()
    const next = remaining.find(due => actionable(due))
    scheduler.armWake(next === undefined ? undefined : Math.max(WAKE_INTERVAL_MS, next.time - Date.now()))
  }
  async function runWakes(scan: WakeScan): Promise<boolean> {
    let pending = await (scan === "startup" ? startupWakes(storage, enabled) : sessionJobs.pending())
    if (events && !options.admitting?.() && await events.advance(storage, pending)) pending = await sessionJobs.pending()
    const progressed = await drainDueWakes(pending, scan)
    await armNextWake()
    return !state.closed && progressed
  }
  scheduler = createWakeScheduler(runWakes, {
    intervalMs: WAKE_INTERVAL_MS,
    aborted: () => shutdown.signal.aborted,
    closed: () => state.closed,
    onStartupError: () => { state.closed = true },
  })
  const scanWakes = scheduler.scanWakes
  const events = options.observation && terminalEvents(options.observation.client, shutdown.signal, () => {
    void scanWakes("sweep").catch(() => {})
  })
  const wakeOnce = () => scanWakes("once")
  const startup = scanWakes("startup")
  function stopWakes() {
    shutdown.abort()
    scheduler.stop()
  }
  async function suspendWakes(): Promise<void> {
    stopWakes()
    await scheduler.suspend()
  }
  return { wakeOnce, startup, suspendWakes, stopWakes, scanWakes, events }
}
