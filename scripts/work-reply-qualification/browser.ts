import type { Page } from "playwright"

export type ObservedReplyEvent = { id: number | null; event: string; turnID?: string }
export type ReplyObservation = {
  streams: { after: number | null; events: ObservedReplyEvent[] }[]
  snapshots: { status: number; cursor: number | null }[]
}

type ReplyObservationControl = {
  pause(): void
  resume(): void
  read(): ReplyObservation
}

declare global {
  interface Window {
    __workReplyObservation?: ReplyObservationControl
  }
}

/** Observe real Work traffic while allowing qualification code to cut the event stream. */
export async function armReplyObservation(
  page: Page,
  { origin, eventsPath, replyPath }: { origin: string; eventsPath: string; replyPath: string },
): Promise<{ pause(): Promise<void>; resume(): Promise<void>; read(): Promise<ReplyObservation> }> {
  await page.addInitScript(({ origin, eventsPath, replyPath }) => {
    type WireEvent = { id: number | null; event: string; turnID?: string }
    type Snapshot = { status: number; cursor: number | null }
    type Control = { pause(): void; resume(): void; read(): { streams: { after: number | null; events: WireEvent[] }[]; snapshots: Snapshot[] } }
    type ObservedWindow = Window & { __workReplyObservation?: Control }

    const streams: { after: number | null; events: WireEvent[] }[] = []
    const snapshots: Snapshot[] = []
    let paused = false
    let releases: (() => void)[] = []
    const pending = new Set<AbortController>()
    const nativeFetch = window.fetch.bind(window)
    const asCursor = (value: string | null): number | null => {
      if (value === null || value === "") return null
      const number = Number(value)
      return Number.isSafeInteger(number) ? number : null
    }

    async function parseSse(response: Response, destination: WireEvent[]): Promise<void> {
      const body = response.body
      if (!body) return
      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let fields: { id: string | null; event: string; data: string[] } = { id: null, event: "message", data: [] }
      const dispatch = () => {
        if (fields.data.length) {
          let turnID: string | undefined
          try {
            const payload: unknown = JSON.parse(fields.data.join("\n"))
            if (payload && typeof payload === "object" && "turnID" in payload && typeof payload.turnID === "string") turnID = payload.turnID
          } catch { /* Ignore malformed payloads without retaining their contents. */ }
          destination.push({ id: asCursor(fields.id), event: fields.event || "message", ...(turnID ? { turnID } : {}) })
        }
        fields = { id: null, event: "message", data: [] }
      }
      const parseLine = (line: string) => {
        if (line.endsWith("\r")) line = line.slice(0, -1)
        if (!line) { dispatch(); return }
        if (line.startsWith(":")) return
        const separator = line.indexOf(":")
        const name = separator < 0 ? line : line.slice(0, separator)
        const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "")
        if (name === "id" && !value.includes("\0")) fields.id = value
        else if (name === "event") fields.event = value
        else if (name === "data") fields.data.push(value)
      }
      const consume = (chunk: string) => {
        buffer += chunk
        let newline: number
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          parseLine(line)
        }
      }
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          consume(decoder.decode(value, { stream: true }))
        }
        consume(decoder.decode())
        if (buffer) consume("\n")
        if (fields.data.length) dispatch()
      } catch { /* A paused stream is expected to terminate here. */ }
    }

    const control: Control = {
      pause() {
        if (paused) return
        paused = true
        for (const controller of pending) controller.abort()
      },
      resume() {
        paused = false
        for (const release of releases) release()
        releases = []
      },
      read() {
        return { streams: streams.map(({ after, events }) => ({ after, events: [...events] })), snapshots: [...snapshots] }
      },
    }
    ;(window as ObservedWindow).__workReplyObservation = control

    async function observeEvents(request: Request): Promise<Response> {
      while (paused) await new Promise<void>(resolve => { releases.push(resolve) })
      request.signal.throwIfAborted()
      const after = asCursor(request.headers.get("last-event-id"))
      const observed = { after, events: [] as WireEvent[] }
      streams.push(observed)
      const controller = new AbortController()
      pending.add(controller)
      const parentAbort = () => controller.abort(request.signal.reason)
      if (request.signal.aborted) controller.abort(request.signal.reason)
      else request.signal.addEventListener("abort", parentAbort, { once: true })
      const cleanup = () => {
        pending.delete(controller)
        request.signal.removeEventListener("abort", parentAbort)
      }
      try {
        const response = await nativeFetch(new Request(request, { signal: controller.signal }))
        void parseSse(response.clone(), observed.events).then(cleanup, cleanup)
        return response
      } catch (error) {
        cleanup()
        throw error
      }
    }

    const wrappedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      let url: URL
      try { url = new URL(input instanceof Request ? input.url : input, window.location.href) } catch { return nativeFetch(input, init) }
      const isEvents = url.origin === origin && url.pathname === eventsPath
      const isReply = url.origin === origin && url.pathname === replyPath
      if (!isEvents && !isReply) return nativeFetch(input, init)
      if (isEvents) return observeEvents(new Request(input, init))

      const response = await nativeFetch(input, init)
      snapshots.push({ status: response.status, cursor: asCursor(response.headers.get("x-aboiteau-reply-cursor")) })
      return response
    }
    Object.defineProperty(window, "fetch", { configurable: true, writable: true, value: wrappedFetch })
  }, { origin, eventsPath, replyPath })

  const call = async (method: "pause" | "resume") => page.evaluate((name) => {
    const control = (window as Window & { __workReplyObservation?: ReplyObservationControl }).__workReplyObservation
    if (!control) throw new Error("Reply observer was not installed before navigation")
    control[name]()
  }, method)
  return {
    pause: () => call("pause"),
    resume: () => call("resume"),
    read: () => page.evaluate(() => {
      const control = (window as Window & { __workReplyObservation?: ReplyObservationControl }).__workReplyObservation
      if (!control) throw new Error("Reply observer was not installed before navigation")
      return control.read()
    }),
  }
}
