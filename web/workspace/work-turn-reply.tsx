import { useEffect, useState } from "react"
import { Button } from "@aboiteau/ui"
import { isTerminalTurn, type TurnState } from "../../src/turn-policy"
import type { TurnFailureReason } from "../../src/turns"
import { ApiError } from "../shared/api"
import { errorMessage } from "./work-data"
import { readWorkReply, streamWorkReply, type WorkReply, type WorkReplySource } from "./work-reply-stream"

type ReplyView = { reply: WorkReply | null; error: string; reconnecting: boolean }
const initial: ReplyView = { reply: null, error: "", reconnecting: false }

function canRetry(cause: unknown): boolean {
  return !(cause instanceof ApiError && [401, 403, 404].includes(cause.status))
}

export function useWorkReply({ token, conversation, turnID }: WorkReplySource, live: boolean, revision: number,
  failureReason?: TurnFailureReason) {
  const [view, setView] = useState(initial)

  /**
   * @effect Follow an open reply and reread it when settlement confirms a failure reason.
   * @effect-deps token, conversation, turnID, live, revision, failureReason
   * @effect-side-effects Read a snapshot, reconnect by cursor and cancel the stream and retry on cleanup.
   * @effect-why-not-loader The stream belongs to the open turn disclosure.
   */
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const source = { token, conversation, turnID }
    let timer: ReturnType<typeof setTimeout> | undefined
    let cursor = 0
    let needsSnapshot = true
    let polling = false
    let settled = !live
    let delay = 750

    const update = (project: (current: ReplyView) => ReplyView) => {
      if (!signal.aborted) setView(project)
    }
    async function snapshot() {
      const next = await readWorkReply(source, signal)
      signal.throwIfAborted()
      cursor = next.cursor
      needsSnapshot = false
      update(() => ({ ...initial, reply: next.reply }))
    }
    function reconnect() {
      update(current => ({ ...current, error: "", reconnecting: true }))
      timer = setTimeout(() => void follow(), delay)
      delay = Math.min(delay * 2, 8_000)
    }
    function poll() {
      polling = true
      needsSnapshot = true
      timer = setTimeout(() => void follow(), 3_000)
    }
    async function follow() {
      try {
        if (needsSnapshot) await snapshot()
        if (settled) return
        if (polling) return poll()
        const end = await streamWorkReply(source, cursor, signal, {
          connected: () => update(current => ({ ...current, error: "", reconnecting: false })),
          sequence: (id) => { cursor = id; delay = 750 },
          reply: (reply) => update(() => ({ ...initial, reply: { reply, available: !!reply, replay: "retained" } })),
        })
        signal.throwIfAborted()
        if (end === "settled") await finish()
        else resume(end)
      } catch (cause) {
        if (signal.aborted) return
        if (live && canRetry(cause)) reconnect()
        else update(current => ({ ...current, error: errorMessage(cause), reconnecting: false }))
      }
    }
    async function finish() {
      settled = true
      needsSnapshot = true
      await snapshot()
    }
    function resume(end: "reload" | "poll" | "disconnect") {
      if (end === "poll") return poll()
      if (end === "reload") needsSnapshot = true
      reconnect()
    }

    void follow()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [token, conversation, turnID, live, revision, failureReason])

  return view
}

const liveStates: readonly TurnState[] = ["accepted", "dispatched", "running"]

export function WorkTurnReply({ source, state, failureReason }: {
  source: WorkReplySource; state: TurnState; failureReason?: TurnFailureReason
}) {
  const [revision, setRevision] = useState(0)
  const view = useWorkReply(source, liveStates.includes(state), revision, failureReason)
  return (
    <div className="work-reply">
      <p role="alert" className="field-error">{view.error}</p>
      {view.reconnecting && <p role="status">Reconnecting to the reply…</p>}
      <ReplyBody view={view} state={state} />
      <Button size="sm" variant="outline" onPress={() => setRevision(current => current + 1)}>Refresh reply</Button>
    </div>
  )
}

function ReplyBody({ view: { reply, error, reconnecting }, state }: { view: ReplyView; state: TurnState }) {
  if (reply?.available) return <pre>{reply.reply}</pre>
  if (reply && liveStates.includes(state)) return <p>No reply recorded yet.</p>
  if (reply) return <p>{isTerminalTurn(state) && reply.replay === "none" ? "No reply was recorded." : "No reply is currently retained."}</p>
  return error || reconnecting ? null : <p>Reading reply…</p>
}
