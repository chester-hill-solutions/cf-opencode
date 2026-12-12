import { useEffect, useRef, useState } from "react"
import { Button, Logo, Status } from "@aboiteau/ui"
import { workAttentionLabel, workProgressLabel } from "../../src/work-progress"
import { conversationLink } from "../shared/work-link"
import { WorkComposer } from "../workspace/work-composer"
import { dateTime, readTurn, type ListedTurn } from "../workspace/work-data"
import { useWork } from "../workspace/work-panel"
import type { WorkSubmission } from "../workspace/work-submissions"
import { WorkTurnControls, type TurnControlContext } from "../workspace/work-turn-controls"
import { useWorkReply } from "../workspace/work-turn-reply"
import { ChatMessage } from "./message"

interface ThreadProps {
  conversation: string
  name: string
  scope: string | null
  fresh: boolean
  locked: boolean
  submission?: WorkSubmission
  onSubmissions(entries: WorkSubmission[]): void
  onAccepted(): void
  onDirty(value: boolean): void
  remember(text: string): void
}

function Prompt({ conversation, id, title, sent }: {
  conversation: string; id: string; title?(value: string): void; sent?: string
}) {
  const [result, setResult] = useState<string | null | undefined>(sent)
  const [revision, retry] = useState(0)
  /**
   * @effect Resolve an explicitly retained goal for the visible turn.
   * @effect-deps conversation, id, title, revision, sent
   * @effect-side-effects Abort the turn read when the message leaves view.
   * @effect-why-not-loader The user can reveal older messages within a conversation.
   */
  useEffect(() => {
    if (sent) return
    const controller = new AbortController()
    readTurn("", conversation, id, controller.signal).then(({ turn }) => {
      if (controller.signal.aborted || turn.id !== id) return
      const goal = turn.workOrder?.goal
      if (goal) title?.(goal)
      setResult(goal ?? "")
    }).catch(() => {
      if (!controller.signal.aborted) setResult(null)
    })
    return () => controller.abort()
  }, [conversation, id, title, revision, sent])
  if (result === undefined) return <p className="chat-muted">Loading message…</p>
  if (result === null) return <Button variant="ghost" size="xs" onPress={() => retry(value => value + 1)}>Load message</Button>
  if (!result) return <p className="chat-muted">Original message not retained.</p>
  return <div className="chat-user"><span className="sr-only">You</span>{result}</div>
}

function EmptyReply({ replay }: { replay: string }) {
  return <p className="chat-muted">{replay === "expired" ? "This reply is no longer retained." : "No reply was recorded."}</p>
}

function Reply({ turn, conversation }: { turn: ListedTurn; conversation: string }) {
  const [revision, reload] = useState(0)
  const live = ["running", "accepted", "dispatched"].includes(turn.state)
  const { reply, error, reconnecting } = useWorkReply({ token: "", conversation, turnID: turn.id }, live, revision)
  return <>
    {reply?.available && <ChatMessage text={reply.reply} live={live} />}
    {reconnecting && <p role="status">Reconnecting to the reply…</p>}
    {error && <div role="alert">Couldn’t refresh this reply. <Button variant="outline" size="xs"
      onPress={() => reload(current => current + 1)}>Retry reply</Button></div>}
    {!reply && ![error, reconnecting].some(Boolean) && <p className="chat-muted">Loading reply…</p>}
    {reply && !reply.available && !live && <EmptyReply replay={reply.replay} />}
  </>
}

function Exchange({ turn, context, name, title, sent }: {
  turn: ListedTurn; context: TurnControlContext; name: string; title?(value: string): void; sent?: string
}) {
  const progress = context.work.lastProgress
  const label = progress?.turnID === turn.id ? progress.kind : turn.state
  return (
    <article className="chat-exchange">
      <Prompt conversation={context.conversation} id={turn.id} title={title} sent={sent} />
      <div className="chat-author">
        <Logo /><strong>{name}</strong><time dateTime={turn.acceptedAt}>{dateTime(turn.acceptedAt)}</time>
      </div>
      {label !== "completed" && <p className="chat-progress" role="status">
        {workProgressLabel[label]}{turn.queuePosition !== null && " · Position " + turn.queuePosition}
      </p>}
      {turn.state !== "queued" && <Reply turn={turn} conversation={context.conversation} />}
      <WorkTurnControls turn={turn} context={context} />
    </article>
  )
}

function Attention({ work, conversation }: TurnControlContext) {
  const attention = work.attention ?? (work.settlementBlocked ? "settlement" : undefined)
  if (!attention && !work.pendingApprovals) return null
  return (
    <p className="chat-attention" role="status">
      {workAttentionLabel[attention ?? "approval"]}{" "}
      <a href={conversationLink(conversation)} target="_blank" rel="noopener noreferrer">Review in Work ↗</a>
    </p>
  )
}

function Welcome({ name }: { name: string }) {
  return (
    <div className="chat-welcome">
      <Logo />
      <h1>What would you like to build?</h1>
      <p>Ask {name} to explore a problem, write code or check a change. This agent can use tools and incur provider charges.</p>
      <a href="/settings/#providers">Model and provider settings →</a>
    </div>
  )
}

const recent = 4
function ThreadBody({ context, name, sent, remember, browse }: {
  context: TurnControlContext; name: string; sent: Record<string, string>; remember(text: string): void; browse(): void
}) {
  const [count, show] = useState(recent)
  const { turns, activeTurnID } = context.work
  const visible = turns.filter((turn, index) => index < count || activeTurnID === turn.id).reverse()
  const first = turns.at(-1)?.id
  return <>
    {turns.length > visible.length && <Button type="button" variant="outline" size="sm"
      onPress={() => { browse(); show(current => current + recent) }}>Show earlier messages</Button>}
    {visible.map(turn => <Exchange key={turn.id} turn={turn} context={context} name={name}
      sent={sent[turn.id]} title={turn.id === first ? remember : undefined} />)}
  </>
}

function useFollow(conversation: string) {
  const viewport = useRef<HTMLDivElement>(null)
  const feed = useRef<HTMLDivElement>(null)
  const follows = useRef(true)
  const lastTop = useRef(0)
  /**
   * @effect Follow appended messages while the reader remains at the end.
   * @effect-deps conversation
   * @effect-side-effects Disconnect the layout observer when changing conversation.
   * @effect-why-not-loader Browser layout changes as assistant text streams in.
   */
  useEffect(() => {
    const box = viewport.current
    const content = feed.current
    if (!box || !content) return
    const observer = new ResizeObserver(() => {
      if (!follows.current) return
      const overflow = box.scrollHeight - box.clientHeight
      box.scrollTop = content.querySelector(".chat-welcome") || overflow < 70 ? 0 : box.scrollHeight
    })
    observer.observe(content)
    observer.observe(box)
    return () => observer.disconnect()
  }, [conversation])
  function scroll() {
    const box = viewport.current
    if (!box) return
    const atEnd = box.scrollHeight - box.clientHeight - box.scrollTop < 70
    if (atEnd || box.scrollTop < lastTop.current) follows.current = atEnd
    lastTop.current = box.scrollTop
  }
  return { viewport, feed, scroll, follows }
}

function turnContext(snapshot: ReturnType<typeof useWork>["snapshot"], conversation: string, onRefresh: () => number, onResume: () => void) {
  return snapshot && { work: snapshot.work, token: "", conversation, readRevision: snapshot.revision, onRefresh, onResume }
}

function hasMessages(work: TurnControlContext["work"] | undefined) {
  return !!work?.turns.length
}

function canCompose(props: ThreadProps, context: TurnControlContext | null, error: string) {
  return !!props.scope && !error && (props.fresh || !!context)
}

export function ChatThread(props: ThreadProps) {
  const { conversation, name, fresh, locked, scope } = props
  const { snapshot, error, refresh } = useWork("", conversation, !fresh)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const [sent, setSent] = useState<Record<string, string>>({})
  const { viewport, feed, scroll, follows } = useFollow(conversation)
  const work = snapshot?.work
  const context = turnContext(snapshot, conversation, refresh, () => prompt.current?.focus())
  function accepted(turnID: string, text: string) {
    follows.current = true
    if (!hasMessages(work)) props.remember(text)
    setSent(current => ({ ...current, [turnID]: text }))
    props.onAccepted()
    refresh()
    prompt.current?.focus()
  }
  return (
    <div className="chat-thread" inert={locked}>
      <div className="chat-viewport" role="region" aria-label="Messages" ref={viewport} onScroll={scroll}>
        <div className="chat-feed" ref={feed}>
          {context && hasMessages(context.work) ? <ThreadBody context={context} name={name} sent={sent}
            remember={props.remember} browse={() => { follows.current = false }} />
            : <ThreadStart name={name} ready={fresh || !!work} error={error} />}
        </div>
      </div>
      <div className="chat-dock">
        {error && <p className="chat-attention" role="alert">Conversation status unavailable. {error}{" "}
          <Button type="button" size="sm" variant="outline" onPress={refresh}>Reconnect</Button></p>}
        {context && <Attention {...context} />}
        {work?.slackConnected ? <p>Continue this conversation in Slack.</p> : (
          <WorkComposer token="" conversation={conversation} scope={scope} promptRef={prompt} submission={props.submission}
            onSubmissions={props.onSubmissions} onAccepted={accepted} bindingSaving={!canCompose(props, context, error)}
            chat={{ queued: !!work?.activeTurnID, onDirty: props.onDirty }} />
        )}
      </div>
    </div>
  )
}

function ThreadStart({ name, ready, error }: { name: string; ready: boolean; error: string }) {
  if (error) return null
  if (!ready) return <Status role="status">Loading messages…</Status>
  return <Welcome name={name} />
}
