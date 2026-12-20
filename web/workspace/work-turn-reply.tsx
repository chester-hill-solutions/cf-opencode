import { useEffect, useState } from "react"
import { Button } from "@aboiteau/ui"
import { isTerminalTurn, type TurnState } from "../../src/turn-policy"
import { CopyReply, MessageBody } from "../chat/message"
import { RefreshCw } from "lucide-react"
import { ApiError } from "../shared/api"
import { errorMessage, type ListedTurn } from "./work-data"
import { readWorkReply, streamWorkReply, type WorkReply, type WorkReplySource } from "./work-reply-stream"

type ReplyView = { reply: WorkReply | null; error: string; reconnecting: boolean }
const initial: ReplyView = { reply: null, error: "", reconnecting: false }

function canRetry(cause: unknown): boolean {
  return !(cause instanceof ApiError && [401, 403, 404].includes(cause.status))
}

export function useWorkReply({ token, conversation, turnID }: WorkReplySource, live: boolean, revision: number,
  failureReason?: ListedTurn["failureReason"]) {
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
  source: WorkReplySource; state: TurnState; failureReason?: ListedTurn["failureReason"]
}) {
  const [revision, setRevision] = useState(0)
  const view = useWorkReply(source, liveStates.includes(state), revision, failureReason)
  return (
    <div className="work-reply">
      {view.error && <p role="alert" className="field-error">{view.error}</p>}
      {view.reconnecting && <p role="status">Reconnecting to the reply…</p>}
      <ReplyBody view={view} state={state} />
      <div className="work-actions" role="group" aria-label="Reply actions">
        {view.reply?.available && !liveStates.includes(state) && <CopyReply text={view.reply.reply} />}
        <Button size="sm" variant="ghost" onPress={() => setRevision(current => current + 1)}>
          <RefreshCw size={14} aria-hidden="true" />Refresh reply
        </Button>
      </div>
    </div>
  )
}

function ReplyBody({ view: { reply, error, reconnecting }, state }: { view: ReplyView; state: TurnState }) {
  if (reply?.available) return <div className="chat-message"><MessageBody text={reply.reply} /></div>
  if (error || reconnecting) return null
  if (reply && liveStates.includes(state)) return <p role="status">Waiting for the first reply. Updates appear here automatically.</p>
  if (reply) return <p>{isTerminalTurn(state) && reply.replay === "none" ? "No reply was recorded." : "No reply is currently retained."}</p>
  return <p>Reading reply…</p>
}
