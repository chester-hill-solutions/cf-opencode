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
