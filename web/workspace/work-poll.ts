import { useEffect } from "react"

const POLL_INTERVAL = 15_000

export function useWorkPoll(enabled: boolean, read: (signal: AbortSignal) => Promise<void>, revision = 0) {
  /**
   * @effect Poll a Work disclosure only while its reader is enabled.
   * @effect-deps enabled, read, revision
   * @effect-side-effects Abort the in-flight read and clear the next poll on cleanup.
   * @effect-why-not-loader The caller owns disclosure and mutation state.
   */
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    function poll() {
      const schedule = () => {
        if (!controller.signal.aborted) timer = setTimeout(poll, POLL_INTERVAL)
      }
      void read(controller.signal).then(schedule, schedule)
    }
    poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [enabled, read, revision])
}
